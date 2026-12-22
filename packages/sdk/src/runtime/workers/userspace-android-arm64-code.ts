import { equalBytes } from "../equal-bytes.js";
import { VMError } from "../errors.js";
import type { JitCodeBudget, JitCodeUnit } from "./control/jit-code-budget.js";

export interface CompiledArm64Member {
  readonly exports: WebAssembly.Exports;
  readonly instance: WebAssembly.Instance;
  readonly unit: JitCodeUnit;
}

interface CachedMember {
  readonly bytes: Uint8Array;
  readonly member: CompiledArm64Member;
}

/** Reuses exact Wasm within one engine instance. Rust still validates each new binding. */
export class Arm64CodeReuse {
  readonly #entries = new Map<number, CachedMember>();
  readonly #units = new Map<JitCodeUnit, number>();
  readonly #meter: JitCodeBudget;
  readonly #limit: number;
  #bytes = 0;

  constructor(meter: JitCodeBudget, limit: number) {
    this.#meter = meter;
    this.#limit = limit;
  }

  find(bytes: Uint8Array): CompiledArm64Member | undefined {
    if (this.#entries.size === 0) return undefined;
    const key = fingerprint(bytes);
    const entry = this.#entries.get(key);
    if (entry === undefined || !equalBytes(bytes, entry.bytes)) return;
    this.#entries.delete(key);
    this.#entries.set(key, entry);
    return entry.member;
  }

  remember(bytes: Uint8Array, member: CompiledArm64Member): void {
    if (bytes.byteLength + member.unit.estimatedBytes > this.#limit) return;
    const key = fingerprint(bytes);
    this.#drop(key);
    this.#entries.set(key, { bytes, member });
    const references = this.#units.get(member.unit) ?? 0;
    this.#units.set(member.unit, references + 1);
    this.#bytes += bytes.byteLength + (references === 0 ? member.unit.estimatedBytes : 0);
    this.#meter.addMember(member.unit);
    while (this.#bytes > this.#limit && this.#dropOldest()) { /* Keep the newest entries. */ }
  }

  trimFor(incoming: number): void {
    while (this.#meter.overEvictionTarget(incoming) && this.#dropOldest()) { /* Release cached code first. */ }
  }

  /** Bounds cached reuse bytes to at most `targetBytes` under elevated compile/GC pressure. */
  trimTo(targetBytes: number): void {
    const cap = Math.max(0, targetBytes);
    while (this.#bytes > cap && this.#dropOldest()) { /* Shed oldest cached units first. */ }
  }

  clear(): void {
    for (const key of this.#entries.keys()) this.#drop(key);
  }

  #dropOldest(): boolean {
    const key = this.#entries.keys().next().value;
    if (key === undefined) return false;
    this.#drop(key);
    return true;
  }

  #drop(key: number): void {
    const entry = this.#entries.get(key);
    if (entry === undefined) return;
    const { unit } = entry.member;
    const references = this.#units.get(unit);
    if (references === undefined) throw new VMError("VM_FAULT", "ARM64 reusable code accounting is corrupt");
    this.#entries.delete(key);
    this.#bytes -= entry.bytes.byteLength;
    if (references === 1) {
      this.#units.delete(unit);
      this.#bytes -= unit.estimatedBytes;
    } else {
      this.#units.set(unit, references - 1);
    }
    this.#meter.releaseMember(unit);
  }
}

function fingerprint(bytes: Uint8Array): number {
  const length = bytes.byteLength;
  let hash = 0x811c9dc5 ^ length;
  if (length <= 64) {
    for (let offset = 0; offset < length; offset += 1) {
      hash = Math.imul(hash ^ (bytes[offset] ?? 0), 0x01000193);
    }
  } else {
    const view = new DataView(bytes.buffer, bytes.byteOffset, length);
    const step = Math.max(4, ((length - 4) >>> 4) & ~3);
    for (let offset = 0; offset + 4 <= length; offset += step) {
      hash = Math.imul(hash ^ view.getUint32(offset, true), 0x01000193);
    }
    hash = Math.imul(hash ^ view.getUint32(length - 4, true), 0x01000193);
  }
  hash ^= hash >>> 16;
  hash = Math.imul(hash, 0x85ebca6b);
  hash ^= hash >>> 13;
  return hash >>> 0;
}
