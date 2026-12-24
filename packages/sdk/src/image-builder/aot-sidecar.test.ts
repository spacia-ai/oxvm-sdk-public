import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { buildImage } from "./build.js";
import { inspectImageFiles } from "./bundle.js";
import { attachUserspaceAotSidecar } from "./aot-sidecar.js";
import { hash } from "./files.js";
import { generateImageKey } from "./keys.js";

function uleb(value: number): number[] {
  const bytes: number[] = [];
  do {
    bytes.push((value & 0x7f) | (value > 0x7f ? 0x80 : 0));
    value >>>= 7;
  } while (value !== 0);
  return bytes;
}

function text(value: string): number[] {
  const bytes = new TextEncoder().encode(value);
  return [...uleb(bytes.length), ...bytes];
}

function fnv1a64(bytes: readonly number[]): bigint {
  let h = 0xcbf2_9ce4_8422_2325n;
  for (const byte of bytes) h = BigInt.asUintN(64, (h ^ BigInt(byte)) * 0x0000_0100_0000_01b3n);
  return h;
}

function buildArm64PackBytes(sourceSha256: string): Uint8Array<ArrayBuffer> {
  const bytes = [0, 97, 115, 109, 1, 0, 0, 0];
  const section = (id: number, payload: readonly number[]) => bytes.push(id, ...uleb(payload.length), ...payload);
  section(1, [2, 0x60, 0, 0, 0x60, 2, 0x7f, 0x7f, 1, 0x7f]);
  section(2, [
    3,
    ...text("env"), ...text("memory"), 2, 0, 1,
    ...text("env"), ...text("table"), 1, 0x70, 0, 1,
    ...text("env"), ...text("image_base"), 3, 0x7e, 0,
  ]);
  section(3, [1, 1]);
  section(4, [1, 0x70, 1, 1, 1]);
  section(7, [1, ...text("member_table"), 1, 1]);
  section(9, [1, 2, 1, 0x41, 0, 0x0b, 0, 1, 0]);
  section(10, [1, 4, 0, 0x41, 0, 0x0b]);
  const identity = new Uint8Array(48);
  const idView = new DataView(identity.buffer);
  idView.setUint32(0, 2, true);
  for (let i = 0; i < 32; i += 1) {
    identity[4 + i] = Number.parseInt(sourceSha256.slice(i * 2, i * 2 + 2), 16);
  }
  idView.setBigUint64(36, 0x1000n, true);
  idView.setUint16(44, 1, true);
  idView.setUint8(46, 1);
  section(0, [...text("oxidevm.aot-pack"), ...identity]);
  const mappedAbi = new Uint8Array(8);
  const abiView = new DataView(mappedAbi.buffer);
  abiView.setUint32(0, 31, true);
  abiView.setUint32(4, 2_114_704, true);
  section(0, [...text("oxidevm.aarch64.mapped"), ...mappedAbi]);
  return new Uint8Array(bytes);
}

function buildArm64OxaiV4(sourceSha256: string, packSha256: string, packBytes: number): Uint8Array<ArrayBuffer> {
  const sourceOffset = 64;
  const packOffset = sourceOffset + 40;
  const memberOffset = packOffset + 48;
  const spanOffset = memberOffset + 64;
  const dataOffset = spanOffset + 48;
  const sourceAnchorLength = 64;
  const bytes = new Uint8Array(dataOffset + sourceAnchorLength + 4);
  const view = new DataView(bytes.buffer);
  bytes.set([0x4f, 0x58, 0x41, 0x49]);
  view.setUint16(4, 4, true);
  view.setUint16(6, 64, true);
  view.setUint32(8, bytes.byteLength, true);
  view.setUint16(12, 1, true);
  view.setUint16(14, 1, true);
  view.setUint32(16, 1, true);
  view.setUint32(20, 1, true);
  view.setUint32(24, sourceAnchorLength + 4, true);
  view.setUint32(28, sourceOffset, true);
  view.setUint32(32, packOffset, true);
  view.setUint32(36, memberOffset, true);
  view.setUint32(40, spanOffset, true);
  view.setUint32(44, dataOffset, true);
  view.setUint8(48, 1); // userspace
  view.setUint8(49, 0x0f); // flatWindow + smpCoherent + sharedMemory + wasmOptimized
  view.setUint8(50, 1); // aarch64
  for (let i = 0; i < 32; i += 1) {
    bytes[sourceOffset + i] = Number.parseInt(sourceSha256.slice(i * 2, i * 2 + 2), 16);
    bytes[packOffset + i] = Number.parseInt(packSha256.slice(i * 2, i * 2 + 2), 16);
  }
  view.setUint32(sourceOffset + 32, 0, true);
  view.setUint16(sourceOffset + 36, sourceAnchorLength, true);
  view.setUint16(sourceOffset + 38, 1, true);
  bytes.set([0x7f, 0x45, 0x4c, 0x46], dataOffset);
  const nop = [0x1f, 0x20, 0x03, 0xd5];
  bytes.set(nop, dataOffset + sourceAnchorLength);
  view.setUint16(packOffset + 32, 0, true);
  view.setUint32(packOffset + 36, 0, true);
  view.setUint16(packOffset + 40, 1, true);
  view.setUint32(packOffset + 44, packBytes, true);
  view.setUint16(memberOffset, 0, true);
  view.setUint16(memberOffset + 2, 0, true);
  view.setUint16(memberOffset + 4, 0, true);
  view.setUint8(memberOffset + 6, 3);
  view.setUint8(memberOffset + 7, 1);
  view.setUint32(memberOffset + 8, 1, true);
  view.setBigUint64(memberOffset + 12, 0x1000n, true);
  view.setBigUint64(memberOffset + 20, fnv1a64(nop), true);
  view.setUint16(memberOffset + 28, 1, true);
  view.setUint16(memberOffset + 30, 1, true);
  view.setBigUint64(memberOffset + 36, 9n, true);
  view.setBigUint64(spanOffset, 0x1000n, true);
  view.setUint32(spanOffset + 8, sourceAnchorLength, true);
  view.setUint16(spanOffset + 12, 4, true);
  view.setUint32(spanOffset + 16, 1, true);
  view.setUint16(spanOffset + 20, 2, true);
  view.setBigUint64(spanOffset + 24, 0x1004n, true);
  view.setBigUint64(spanOffset + 40, 0x1000n, true);
  return bytes;
}

describe("Userspace multi-ISA AOT sidecar attachment and closure verification", () => {
  it("attaches a signed ARM64 OXAI v4 AOT sidecar, verifies the complete bundle closure, and rejects tampering", async () => {
    const dir = await mkdtemp(join(tmpdir(), "oxidevm-aot-sidecar-test-"));
    try {
      const keyFile = join(dir, "key.pem");
      const { trust } = await generateImageKey(keyFile);
      const rootDir = join(dir, "root");
      await mkdir(join(rootDir, "system/bin"), { recursive: true });
      await mkdir(join(rootDir, "bin"), { recursive: true });
      await writeFile(join(rootDir, "system/bin/linker64"), new Uint8Array([0x7f, 0x45, 0x4c, 0x46, 2, 1, 1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 3, 0, 0xb7, 0]));
      await writeFile(join(rootDir, "bin/true"), new Uint8Array([0x7f, 0x45, 0x4c, 0x46, 2, 1, 1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 3, 0, 0xb7, 0]));

      const built = await buildImage({
        id: "android-aot-test",
        version: "1.0.0",
        mode: "userspace",
        cpuProfile: "android-arm64",
        sourceDateEpoch: 1700000000,
        source: { kind: "directory", path: "root" },
        smokeTest: { command: "/bin/true", expectedExitCode: 0 },
      }, { recipeDir: dir, signingKeyFile: keyFile, outDir: "dist" });

      const sidecarDir = join(dir, "trained-arm64");
      await mkdir(sidecarDir, { recursive: true });
      const sourceSha256 = "11".repeat(32);
      const packBytes = buildArm64PackBytes(sourceSha256);
      const packSha256 = hash(packBytes);
      const indexBytes = buildArm64OxaiV4(sourceSha256, packSha256, packBytes.byteLength);
      await writeFile(join(sidecarDir, `${packSha256}.wasm`), packBytes);
      await writeFile(join(sidecarDir, "index.oxai"), indexBytes);
      await writeFile(
        join(sidecarDir, "packs.tsv"),
        `${packSha256}\t${sourceSha256}\t4096\t1\t0\t${String(packBytes.byteLength)}\t42000\n`,
      );

      const attached = await attachUserspaceAotSidecar({
        bundleDir: built.bundleDir,
        sidecarDir,
        signingKeyFile: keyFile,
        coreRuntimeKey: "aa".repeat(32),
        command: "/bin/true",
      });
      expect(attached.packCount).toBe(1);
      expect(attached.totalPackBytes).toBe(packBytes.byteLength);
      expect(attached.catalog.url).toBe("./aot/catalog.json");

      const inspected = await inspectImageFiles(built.bundleDir, { trust });
      const relatives = new Set(inspected.files.map((entry) => entry.relative));
      expect(relatives.has("aot/catalog.json")).toBe(true);
      expect(relatives.has("aot/index.oxai")).toBe(true);
      expect(relatives.has(`aot/${packSha256}.wasm`)).toBe(true);

      // Tampering with an AOT pack must fail bundle inspection loudly.
      const tampered = packBytes.slice();
      tampered[tampered.byteLength - 1] = (tampered[tampered.byteLength - 1] ?? 0) ^ 0xff;
      await writeFile(join(built.bundleDir, "aot", `${packSha256}.wasm`), tampered);
      await expect(inspectImageFiles(built.bundleDir, { trust })).rejects.toThrow(/integrity mismatch/u);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
