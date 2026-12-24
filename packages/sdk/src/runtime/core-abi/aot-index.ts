import { fault } from "./cursor.ts";

const HEADER_LENGTH = 64;
const SOURCE_LENGTH = 40;
const PACK_LENGTH = 48;
const MEMBER_LENGTH = 64;
const SPAN_LENGTH = 48;
const MAX_INDEX_BYTES = 128 * 1024 * 1024;
const MAX_SOURCES = 4_096;
const MAX_PACKS = 256;
const MAX_MEMBERS = MAX_PACKS * 256;
const MAX_SPANS = MAX_MEMBERS * 128;
const U64_MAX = 0xffff_ffff_ffff_ffffn;
const NO_TARGET = U64_MAX - 1n;
const SOURCE_ANCHOR_LENGTH = 64;

export type AotIndexPhase = "command" | "ready" | "first-request" | "warm-request" | "rebuild";
export type AotIndexExecutionMode = "system" | "userspace";
export type AotIndexIsa = "x86_64" | "aarch64";

export interface AotIndexSpan {
  readonly imageOffset: bigint;
  readonly fileOffset: bigint;
  readonly bytes: Uint8Array<ArrayBuffer>;
  readonly blockIndex: number;
  readonly semantic: number;
  readonly instructionForm: number;
  readonly edgeKind: number;
  readonly target: bigint;
  readonly continuation: bigint;
}

export interface AotIndexMember {
  readonly sourceIndex: number;
  readonly packIndex: number;
  readonly packMemberIndex: number;
  readonly codeAttributes: number;
  readonly capabilityRevision: 0 | 1;
  readonly entryOffset: bigint;
  readonly fingerprint: bigint;
  readonly instructionCount: number;
  readonly profileModuleId: bigint;
  readonly spans: readonly AotIndexSpan[];
}

export interface AotIndexPack {
  readonly sha256: string;
  readonly sourceIndex: number;
  readonly phase: AotIndexPhase;
  readonly memberStart: number;
  readonly memberCount: number;
  readonly byteLength: number;
}

export const FLAG_MEM64_ARENA = 0x10;

export interface DecodedAotIndex {
  readonly executionMode: AotIndexExecutionMode;
  readonly isa: AotIndexIsa;
  readonly flatWindowMode: boolean;
  readonly smpCoherent: boolean;
  readonly sharedMemory: boolean;
  readonly wasmOptimized: boolean;
  readonly mem64Arena: boolean;
  readonly sources: readonly string[];
  readonly packs: readonly AotIndexPack[];
  readonly members: readonly AotIndexMember[];
}

export interface DecodeAotIndexOptions {
  /**
   * When `false`, validates every span record, ordering constraint, non-overlap check, and member
   * fingerprint directly over the binary buffer without materializing `AotIndexSpan` objects.
   * Individual members can still be decoded on demand via `decodeAotMemberSpans`.
   */
  readonly includeSpans?: boolean;
}

interface RawMember extends Omit<AotIndexMember, "spans"> {
  readonly spanStart: number;
  readonly spanCount: number;
}

export function decodeAotIndex(bytes: Uint8Array, options?: DecodeAotIndexOptions): DecodedAotIndex {
  if (bytes.byteLength < HEADER_LENGTH || bytes.byteLength > MAX_INDEX_BYTES) throw invalid("length");
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (text(bytes.subarray(0, 4)) !== "OXAI") throw invalid("magic");
  const version = view.getUint16(4, true);
  if (![1, 2, 3, 4].includes(version) || view.getUint16(6, true) !== HEADER_LENGTH) throw invalid("version");
  if (view.getUint32(8, true) !== bytes.byteLength) throw invalid("length");
  let executionMode: AotIndexExecutionMode = "system";
  let isa: AotIndexIsa = "x86_64";
  let flatWindowMode = false;
  let smpCoherent = false;
  let sharedMemory = false;
  let wasmOptimized = false;
  let mem64Arena = false;
  if (version === 3) {
    const modeByte = view.getUint8(48);
    if (modeByte === 0) executionMode = "system";
    else if (modeByte === 1) executionMode = "userspace";
    else throw invalid("execution mode");
    const flags = view.getUint8(49);
    if ((flags & ~0x07) !== 0) throw invalid("execution flags");
    flatWindowMode = (flags & 0x01) !== 0;
    smpCoherent = (flags & 0x02) !== 0;
    sharedMemory = (flags & 0x04) !== 0;
    if (bytes.subarray(50, 64).some((byte) => byte !== 0)) throw invalid("reserved header");
  } else if (version === 4) {
    const modeByte = view.getUint8(48);
    if (modeByte === 0) executionMode = "system";
    else if (modeByte === 1) executionMode = "userspace";
    else throw invalid("execution mode");
    const flags = view.getUint8(49);
    if ((flags & ~0x1f) !== 0) throw invalid("execution flags");
    flatWindowMode = (flags & 0x01) !== 0;
    smpCoherent = (flags & 0x02) !== 0;
    sharedMemory = (flags & 0x04) !== 0;
    wasmOptimized = (flags & 0x08) !== 0;
    mem64Arena = (flags & FLAG_MEM64_ARENA) !== 0;
    const isaByte = view.getUint8(50);
    if (isaByte === 0) isa = "x86_64";
    else if (isaByte === 1) isa = "aarch64";
    else throw invalid("ISA");
    if (bytes.subarray(51, 64).some((byte) => byte !== 0)) throw invalid("reserved header");
  } else if (bytes.subarray(48, 64).some((byte) => byte !== 0)) {
    throw invalid("reserved header");
  }
  const sourceCount = view.getUint16(12, true);
  const packCount = view.getUint16(14, true);
  const memberCount = view.getUint32(16, true);
  const spanCount = view.getUint32(20, true);
  const byteCount = view.getUint32(24, true);
  if (
    sourceCount < 1 || sourceCount > MAX_SOURCES
    || packCount < 1 || packCount > MAX_PACKS
    || memberCount < 1 || memberCount > MAX_MEMBERS
    || spanCount < 1 || spanCount > MAX_SPANS
  ) throw invalid("table bounds");
  const sourcesOffset = view.getUint32(28, true);
  const packsOffset = view.getUint32(32, true);
  const membersOffset = view.getUint32(36, true);
  const spansOffset = view.getUint32(40, true);
  const dataOffset = view.getUint32(44, true);
  const expectedPacks = checkedEnd(HEADER_LENGTH, sourceCount, SOURCE_LENGTH);
  const expectedMembers = checkedEnd(expectedPacks, packCount, PACK_LENGTH);
  const expectedSpans = checkedEnd(expectedMembers, memberCount, MEMBER_LENGTH);
  const expectedData = checkedEnd(expectedSpans, spanCount, SPAN_LENGTH);
  if (
    sourcesOffset !== HEADER_LENGTH || packsOffset !== expectedPacks
    || membersOffset !== expectedMembers || spansOffset !== expectedSpans
    || dataOffset !== expectedData || dataOffset + byteCount !== bytes.byteLength
  ) throw invalid("table layout");

  const includeSpans = options?.includeSpans ?? true;
  const minimumDataStart = sourceCount * SOURCE_ANCHOR_LENGTH;
  const sources = decodeSources(
    bytes,
    view,
    sourcesOffset,
    sourceCount,
    dataOffset,
    byteCount,
  );
  const packs = decodePacks(bytes, view, packsOffset, packCount, sources.length, memberCount);
  const rawMembers = decodeMembers(bytes, view, membersOffset, memberCount, sources.length, packs.length, spanCount, isa);
  const expectedPackMembers = new Uint16Array(packs.length);

  let members: AotIndexMember[];
  if (includeSpans) {
    const dataCopy = bytes.slice(dataOffset, dataOffset + byteCount);
    const spans = decodeSpans(view, spansOffset, spanCount, dataCopy, byteCount, minimumDataStart, isa);
    members = rawMembers.map((member, index) => {
      const pack = packs[member.packIndex];
      if (
        pack === undefined || member.sourceIndex !== pack.sourceIndex
        || index < pack.memberStart || index >= pack.memberStart + pack.memberCount
        || member.packMemberIndex !== expectedPackMembers[member.packIndex]
      ) throw invalid("member-to-pack identity");
      expectedPackMembers[member.packIndex] = (expectedPackMembers[member.packIndex] ?? 0) + 1;
      const memberSpans = spans.slice(member.spanStart, member.spanStart + member.spanCount);
      validateMemberSpans(member, memberSpans);
      const { spanStart: _spanStart, spanCount: _spanCount, ...identity } = member;
      void _spanStart;
      void _spanCount;
      return { ...identity, spans: memberSpans };
    });
  } else {
    validateAllSpanRecordsInPlace(view, spansOffset, spanCount, byteCount, minimumDataStart, isa);
    members = rawMembers.map((member, index) => {
      const pack = packs[member.packIndex];
      if (
        pack === undefined || member.sourceIndex !== pack.sourceIndex
        || index < pack.memberStart || index >= pack.memberStart + pack.memberCount
        || member.packMemberIndex !== expectedPackMembers[member.packIndex]
      ) throw invalid("member-to-pack identity");
      expectedPackMembers[member.packIndex] = (expectedPackMembers[member.packIndex] ?? 0) + 1;
      validateMemberSpansInPlace(bytes, view, spansOffset, dataOffset, member);
      const { spanStart: _spanStart, spanCount: _spanCount, ...identity } = member;
      void _spanStart;
      void _spanCount;
      return { ...identity, spans: [] };
    });
  }
  if (packs.some((pack, index) => expectedPackMembers[index] !== pack.memberCount)) {
    throw invalid("pack member coverage");
  }
  return { executionMode, isa, flatWindowMode, smpCoherent, sharedMemory, wasmOptimized, mem64Arena, sources, packs, members };
}

/**
 * Decodes the spans of a single validated member from a raw `OXAI` index buffer without
 * materializing the entire span table.
 */
export function decodeAotMemberSpans(bytes: Uint8Array, memberIndex: number): readonly AotIndexSpan[] {
  if (bytes.byteLength < HEADER_LENGTH || !Number.isInteger(memberIndex) || memberIndex < 0) {
    throw invalid("member span lookup");
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const memberCount = view.getUint32(16, true);
  const spanCount = view.getUint32(20, true);
  const byteCount = view.getUint32(24, true);
  const membersOffset = view.getUint32(36, true);
  const spansOffset = view.getUint32(40, true);
  const dataOffset = view.getUint32(44, true);
  if (memberIndex >= memberCount || dataOffset + byteCount !== bytes.byteLength) {
    throw invalid("member span lookup");
  }
  const memberStart = membersOffset + memberIndex * MEMBER_LENGTH;
  const count = view.getUint16(memberStart + 30, true);
  const firstSpan = view.getUint32(memberStart + 32, true);
  if (firstSpan + count > spanCount) throw invalid("member span bounds");
  const out = new Array<AotIndexSpan>(count);
  for (let i = 0; i < count; i += 1) {
    const start = spansOffset + (firstSpan + i) * SPAN_LENGTH;
    const dataStart = view.getUint32(start + 8, true);
    const byteLength = view.getUint16(start + 12, true);
    if (byteLength < 1 || byteLength > 15 || dataStart + byteLength > byteCount) {
      throw invalid("span record");
    }
    out[i] = {
      imageOffset: view.getBigUint64(start, true),
      fileOffset: view.getBigUint64(start + 40, true),
      bytes: bytes.slice(dataOffset + dataStart, dataOffset + dataStart + byteLength),
      blockIndex: view.getUint16(start + 14, true),
      semantic: view.getUint32(start + 16, true),
      instructionForm: view.getUint16(start + 20, true),
      edgeKind: view.getUint8(start + 22),
      target: view.getBigUint64(start + 24, true),
      continuation: view.getBigUint64(start + 32, true),
    };
  }
  return out;
}

function decodeSources(
  bytes: Uint8Array,
  view: DataView,
  offset: number,
  count: number,
  dataOffset: number,
  dataLength: number,
): string[] {
  const sources: string[] = [];
  for (let index = 0; index < count; index += 1) {
    const start = offset + index * SOURCE_LENGTH;
    const digest = hex(bytes.subarray(start, start + 32));
    const previous = sources.at(-1);
    if (previous !== undefined && digest <= previous) throw invalid("source ordering");
    const anchorOffset = view.getUint32(start + 32, true);
    const anchorLength = view.getUint16(start + 36, true);
    if (
      anchorOffset !== index * SOURCE_ANCHOR_LENGTH
      || anchorLength !== SOURCE_ANCHOR_LENGTH
      || view.getUint16(start + 38, true) !== 1
      || anchorOffset + anchorLength > dataLength
      || text(bytes.subarray(dataOffset + anchorOffset, dataOffset + anchorOffset + 4)) !== "\x7fELF"
    ) throw invalid("source anchor");
    sources.push(digest);
  }
  return sources;
}

function decodePacks(
  bytes: Uint8Array,
  view: DataView,
  offset: number,
  count: number,
  sourceCount: number,
  totalMembers: number,
): AotIndexPack[] {
  const packs: AotIndexPack[] = [];
  let aggregateBytes = 0;
  for (let index = 0; index < count; index += 1) {
    const start = offset + index * PACK_LENGTH;
    const sha256 = hex(bytes.subarray(start, start + 32));
    const previous = packs.at(-1);
    if (previous !== undefined && sha256 <= previous.sha256) throw invalid("pack ordering");
    const sourceIndex = view.getUint16(start + 32, true);
    const phase = phaseAt(view.getUint8(start + 34));
    const memberStart = view.getUint32(start + 36, true);
    const memberCount = view.getUint16(start + 40, true);
    const byteLength = view.getUint32(start + 44, true);
    if (
      sourceIndex >= sourceCount || view.getUint8(start + 35) !== 0
      || view.getUint16(start + 42, true) !== 0 || memberCount < 1
      || memberStart + memberCount > totalMembers || byteLength < 1
      || byteLength > 4 * 1024 * 1024
    ) throw invalid("pack record");
    aggregateBytes += byteLength;
    if (aggregateBytes > MAX_INDEX_BYTES) throw invalid("pack byte bound");
    packs.push({ sha256, sourceIndex, phase, memberStart, memberCount, byteLength });
  }
  return packs;
}

function decodeMembers(
  bytes: Uint8Array,
  view: DataView,
  offset: number,
  count: number,
  sourceCount: number,
  packCount: number,
  totalSpans: number,
  isa: AotIndexIsa,
): RawMember[] {
  const members: RawMember[] = [];
  let previous: readonly [number, bigint] | undefined;
  for (let index = 0; index < count; index += 1) {
    const start = offset + index * MEMBER_LENGTH;
    const sourceIndex = view.getUint16(start, true);
    const packIndex = view.getUint16(start + 2, true);
    const packMemberIndex = view.getUint16(start + 4, true);
    const entryOffset = view.getBigUint64(start + 12, true);
    if (isa === "aarch64" && (entryOffset & 3n) !== 0n) {
      throw invalid("ARM64 entry alignment");
    }
    const capabilityRevision = view.getUint8(start + 7);
    if (capabilityRevision > 1 || view.getUint16(4, true) === 1 && capabilityRevision !== 0) {
      throw invalid("capability revision");
    }
    const instructionCount = view.getUint16(start + 28, true);
    const spanCount = view.getUint16(start + 30, true);
    const spanStart = view.getUint32(start + 32, true);
    if (
      sourceIndex >= sourceCount || packIndex >= packCount
      || view.getUint8(start + 6) !== 3
      || instructionCount < 1 || instructionCount > 128
      || spanCount !== instructionCount || spanStart + spanCount > totalSpans
      || bytes.subarray(start + 44, start + MEMBER_LENGTH).some((byte) => byte !== 0)
      || previous !== undefined && (sourceIndex < previous[0]
        || sourceIndex === previous[0] && entryOffset <= previous[1])
    ) throw invalid("member record");
    members.push({
      sourceIndex,
      packIndex,
      packMemberIndex,
      codeAttributes: view.getUint32(start + 8, true),
      capabilityRevision: capabilityRevision === 1 ? 1 : 0,
      entryOffset,
      fingerprint: view.getBigUint64(start + 20, true),
      instructionCount,
      spanStart,
      spanCount,
      profileModuleId: view.getBigUint64(start + 36, true),
    });
    previous = [sourceIndex, entryOffset];
  }
  return members;
}

function decodeSpans(
  view: DataView,
  offset: number,
  count: number,
  dataCopy: Uint8Array<ArrayBuffer>,
  dataLength: number,
  minimumDataStart: number,
  isa: AotIndexIsa,
): AotIndexSpan[] {
  const out = new Array<AotIndexSpan>(count);
  for (let index = 0; index < count; index += 1) {
    const start = offset + index * SPAN_LENGTH;
    const imageOffset = view.getBigUint64(start, true);
    const dataStart = view.getUint32(start + 8, true);
    const byteLength = view.getUint16(start + 12, true);
    const edgeKind = view.getUint8(start + 22);
    const target = view.getBigUint64(start + 24, true);
    const continuation = view.getBigUint64(start + 32, true);
    if (
      dataStart < minimumDataStart || byteLength < 1 || byteLength > 15
      || dataStart + byteLength > dataLength
      || (isa === "aarch64" && (byteLength !== 4 || (imageOffset & 3n) !== 0n))
      || view.getUint8(start + 23) !== 0 || !validEdge(edgeKind, target, continuation)
    ) throw invalid("span record");
    out[index] = {
      imageOffset,
      fileOffset: view.getBigUint64(start + 40, true),
      bytes: dataCopy.subarray(dataStart, dataStart + byteLength),
      blockIndex: view.getUint16(start + 14, true),
      semantic: view.getUint32(start + 16, true),
      instructionForm: view.getUint16(start + 20, true),
      edgeKind,
      target,
      continuation,
    };
  }
  return out;
}

function validateMemberSpans(member: RawMember, spans: readonly AotIndexSpan[]): void {
  if (spans[0]?.imageOffset !== member.entryOffset) throw invalid("member entry span");
  let previousBlock = 0;
  let previousEnd = 0n;
  let monotonic = true;
  let hash = 0xcbf2_9ce4_8422_2325n;
  let hashedBytes = 0;
  for (let index = 0; index < spans.length; index += 1) {
    const span = spans[index];
    if (span === undefined) throw invalid("member span");
    if (index === 0 ? span.blockIndex !== 0 : span.blockIndex < previousBlock) throw invalid("span block ordering");
    previousBlock = span.blockIndex;
    const end = span.imageOffset + BigInt(span.bytes.byteLength);
    if (end > U64_MAX) throw invalid("span address overflow");
    if (index > 0 && span.imageOffset < previousEnd) monotonic = false;
    previousEnd = end;
    if (hashedBytes < 32) {
      const limit = Math.min(span.bytes.byteLength, 32 - hashedBytes);
      for (let i = 0; i < limit; i += 1) {
        const byte = span.bytes[i] ?? 0;
        hash = BigInt.asUintN(64, (hash ^ BigInt(byte)) * 0x0000_0100_0000_01b3n);
      }
      hashedBytes += limit;
    }
  }
  if (!monotonic) {
    const ranges = spans.map((span) => ({
      start: span.imageOffset,
      end: span.imageOffset + BigInt(span.bytes.byteLength),
    }));
    ranges.sort((left, right) => (left.start < right.start ? -1 : left.start > right.start ? 1 : 0));
    for (let index = 1; index < ranges.length; index += 1) {
      const previous = ranges[index - 1];
      const current = ranges[index];
      if (previous !== undefined && current !== undefined && previous.end > current.start) {
        throw invalid("overlapping spans");
      }
    }
  }
  if (hash !== member.fingerprint) throw invalid("entry fingerprint");
}

function validateAllSpanRecordsInPlace(
  view: DataView,
  offset: number,
  count: number,
  dataLength: number,
  minimumDataStart: number,
  isa: AotIndexIsa,
): void {
  for (let index = 0; index < count; index += 1) {
    const start = offset + index * SPAN_LENGTH;
    const imageOffset = view.getBigUint64(start, true);
    const dataStart = view.getUint32(start + 8, true);
    const byteLength = view.getUint16(start + 12, true);
    const edgeKind = view.getUint8(start + 22);
    const target = view.getBigUint64(start + 24, true);
    const continuation = view.getBigUint64(start + 32, true);
    if (
      dataStart < minimumDataStart || byteLength < 1 || byteLength > 15
      || dataStart + byteLength > dataLength
      || (isa === "aarch64" && (byteLength !== 4 || (imageOffset & 3n) !== 0n))
      || view.getUint8(start + 23) !== 0 || !validEdge(edgeKind, target, continuation)
    ) throw invalid("span record");
  }
}

function validateMemberSpansInPlace(
  bytes: Uint8Array,
  view: DataView,
  spansOffset: number,
  dataOffset: number,
  member: RawMember,
): void {
  if (member.spanCount === 0) throw invalid("member entry span");
  const firstStart = spansOffset + member.spanStart * SPAN_LENGTH;
  if (view.getBigUint64(firstStart, true) !== member.entryOffset) throw invalid("member entry span");
  let previousBlock = 0;
  let previousEnd = 0n;
  let monotonic = true;
  let hash = 0xcbf2_9ce4_8422_2325n;
  let hashedBytes = 0;
  for (let index = 0; index < member.spanCount; index += 1) {
    const start = spansOffset + (member.spanStart + index) * SPAN_LENGTH;
    const imageOffset = view.getBigUint64(start, true);
    const dataStart = view.getUint32(start + 8, true);
    const byteLength = view.getUint16(start + 12, true);
    const blockIndex = view.getUint16(start + 14, true);
    if (index === 0 ? blockIndex !== 0 : blockIndex < previousBlock) throw invalid("span block ordering");
    previousBlock = blockIndex;
    const end = imageOffset + BigInt(byteLength);
    if (end > U64_MAX) throw invalid("span address overflow");
    if (index > 0 && imageOffset < previousEnd) monotonic = false;
    previousEnd = end;
    if (hashedBytes < 32) {
      const limit = Math.min(byteLength, 32 - hashedBytes);
      const base = dataOffset + dataStart;
      for (let i = 0; i < limit; i += 1) {
        const byte = bytes[base + i] ?? 0;
        hash = BigInt.asUintN(64, (hash ^ BigInt(byte)) * 0x0000_0100_0000_01b3n);
      }
      hashedBytes += limit;
    }
  }
  if (!monotonic) {
    const ranges = new Array<{ readonly start: bigint; readonly end: bigint }>(member.spanCount);
    for (let index = 0; index < member.spanCount; index += 1) {
      const start = spansOffset + (member.spanStart + index) * SPAN_LENGTH;
      const imageOffset = view.getBigUint64(start, true);
      const byteLength = view.getUint16(start + 12, true);
      ranges[index] = { start: imageOffset, end: imageOffset + BigInt(byteLength) };
    }
    ranges.sort((left, right) => (left.start < right.start ? -1 : left.start > right.start ? 1 : 0));
    for (let index = 1; index < ranges.length; index += 1) {
      const previous = ranges[index - 1];
      const current = ranges[index];
      if (previous !== undefined && current !== undefined && previous.end > current.start) {
        throw invalid("overlapping spans");
      }
    }
  }
  if (hash !== member.fingerprint) throw invalid("entry fingerprint");
}

function validEdge(kind: number, target: bigint, continuation: bigint): boolean {
  if ((kind === 0 || kind === 1) && continuation === 0n) return true;
  if (kind === 2 || kind === 4) return true;
  if (kind === 3) return continuation === NO_TARGET || continuation <= U64_MAX;
  return (kind === 5 || kind === 6) && target === 0n && continuation === 0n;
}

function phaseAt(value: number): AotIndexPhase {
  const phase = ["command", "ready", "first-request", "warm-request", "rebuild"] as const;
  const decoded = phase[value];
  if (decoded === undefined) throw invalid("pack phase");
  return decoded;
}

function checkedEnd(start: number, count: number, length: number): number {
  const end = start + count * length;
  if (!Number.isSafeInteger(end) || end > MAX_INDEX_BYTES) throw invalid("table overflow");
  return end;
}

function hex(bytes: Uint8Array): string {
  return [...bytes].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

function text(bytes: Uint8Array): string {
  return String.fromCharCode(...bytes);
}

function invalid(field: string): ReturnType<typeof fault> {
  return fault(`AOT index has invalid ${field}`);
}
