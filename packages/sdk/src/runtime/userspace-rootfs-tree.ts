import { exactKeys, integer, protocolError, record, string } from "./decode.js";
import { compareWorkspacePaths, decodeFileTimes, sameFileOwnership, sameFileTimes, type FileOwnership, type FileTimes } from "./workspace-record.js";
import type { UserspaceRootfsEntry, UserspaceRootfsManifest } from "./userspace-rootfs.js";

const MAX_FILES = 262_144;
const MODE_MAX = 0o7777;
const MAX_PATH_BYTES = 4096;
const MAX_COMPONENT_BYTES = 255;
const MAX_DEPTH = 64;
const UTF8_ENCODER = new TextEncoder();

function isAsciiString(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    if (value.charCodeAt(i) >= 0x80) return false;
  }
  return true;
}

const OWNERSHIP_KEYS = ["uid", "gid"] as const;
const FILE_KEYS_OT = ["type", "path", "mode", "blob", "ownership", "times"] as const;
const FILE_KEYS_O = ["type", "path", "mode", "blob", "ownership"] as const;
const FILE_KEYS_T = ["type", "path", "mode", "blob", "times"] as const;
const FILE_KEYS = ["type", "path", "mode", "blob"] as const;
const LINK_KEYS_OT = ["type", "path", "mode", "target", "ownership", "times"] as const;
const LINK_KEYS_O = ["type", "path", "mode", "target", "ownership"] as const;
const LINK_KEYS_T = ["type", "path", "mode", "target", "times"] as const;
const LINK_KEYS = ["type", "path", "mode", "target"] as const;
const DIR_KEYS_OT = ["type", "path", "mode", "ownership", "times"] as const;
const DIR_KEYS_O = ["type", "path", "mode", "ownership"] as const;
const DIR_KEYS_T = ["type", "path", "mode", "times"] as const;
const DIR_KEYS = ["type", "path", "mode"] as const;

function entryKeysFor(type: string, owned: boolean, timed: boolean): readonly string[] {
  if (type === "file") {
    if (owned && timed) return FILE_KEYS_OT;
    if (owned) return FILE_KEYS_O;
    if (timed) return FILE_KEYS_T;
    return FILE_KEYS;
  }
  if (type === "symlink" || type === "hardlink") {
    if (owned && timed) return LINK_KEYS_OT;
    if (owned) return LINK_KEYS_O;
    if (timed) return LINK_KEYS_T;
    return LINK_KEYS;
  }
  if (owned && timed) return DIR_KEYS_OT;
  if (owned) return DIR_KEYS_O;
  if (timed) return DIR_KEYS_T;
  return DIR_KEYS;
}

/** Owned schemas (4 and newer) admit hardlinks and use guest UTF-8 path order;
 * schema 6 adds exact inode timestamps. */
export function decodeRootfsEntries(value: unknown, blobs: ReadonlySet<string>, owned: boolean, timed: boolean): UserspaceRootfsEntry[] {
  if (!Array.isArray(value) || value.length > MAX_FILES) throw protocolError("rootfs entries must be a bounded array");
  let previous = "";
  let previousAscii = true;
  let previousBytes: Uint8Array | undefined;
  const files = new Map<string, UserspaceRootfsEntry>();
  return value.map((item, index) => {
    const entry = record(item, `entries[${index}]`);
    const type = string(entry["type"], `entries[${index}].type`);
    if (type !== "file" && type !== "directory" && type !== "symlink" && !(owned && type === "hardlink")) {
      throw protocolError(`entries[${index}].type is unsupported`);
    }
    exactKeys(entry, entryKeysFor(type, owned, timed));
    const metadata: { ownership?: FileOwnership; times?: FileTimes } = {};
    if (owned) {
      const owner = record(entry["ownership"], "rootfs ownership"); exactKeys(owner, OWNERSHIP_KEYS);
      metadata.ownership = { uid: integer(owner["uid"], "rootfs UID", 0, 0xffff_fffe), gid: integer(owner["gid"], "rootfs GID", 0, 0xffff_fffe) };
    }
    if (timed) metadata.times = decodeFileTimes(entry["times"]);
    const path = rootfsPath(entry["path"], `entries[${index}].path`);
    if (owned) {
      const ascii = isAsciiString(path);
      if (previous !== "") {
        if (ascii && previousAscii) {
          if (path <= previous) throw protocolError("rootfs entries must use unique sorted paths");
        } else {
          const prevEncoded = previousBytes ?? UTF8_ENCODER.encode(previous);
          const encoded = UTF8_ENCODER.encode(path);
          if (compareWorkspacePaths(encoded, prevEncoded) <= 0) {
            throw protocolError("rootfs entries must use unique sorted paths");
          }
          previousBytes = encoded;
        }
      } else if (!ascii) {
        previousBytes = UTF8_ENCODER.encode(path);
      }
      if (ascii) previousBytes = undefined;
      previousAscii = ascii;
    } else if (path <= previous) {
      throw protocolError("rootfs entries must use unique sorted paths");
    }
    previous = path;
    const mode = integer(entry["mode"], `entries[${index}].mode`, 0, MODE_MAX);
    if (type === "directory") return { type, path, mode, ...metadata };
    if (type === "file") {
      const blob = string(entry["blob"], `entries[${index}].blob`);
      if (!blobs.has(blob)) throw protocolError(`entries[${index}] references an unknown blob`);
      const file: UserspaceRootfsEntry = { type, path, mode, blob, ...metadata };
      files.set(path, file);
      return file;
    }
    if (type === "hardlink") {
      const target = rootfsPath(entry["target"], `entries[${index}].target`);
      const file = files.get(target);
      if (file?.type !== "file" || mode !== file.mode || !sameFileOwnership(metadata.ownership, file.ownership) || !sameFileTimes(metadata.times, file.times)) {
        throw protocolError("rootfs hardlink must name a preceding regular file with matching metadata");
      }
      return { type, path, mode, target, ...metadata };
    }
    const target = string(entry["target"], `entries[${index}].target`);
    validateSymlink(path, target);
    return { type, path, mode, target, ...metadata };
  });
}

export function decodeRootfsRuntimes(value: unknown, entries: readonly UserspaceRootfsEntry[]): UserspaceRootfsManifest["runtimes"] {
  const runtimes = record(value, "runtimes");
  exactKeys(runtimes, ["supportingFiles"], ["muslLoader", "glibcLoader", "node", "bun"]);
  const files = new Set(entries.filter((entry) => entry.type === "file").map((entry) => entry.path));
  const result: {
    muslLoader?: string;
    glibcLoader?: string;
    node?: string;
    bun?: string;
    supportingFiles: string[];
  } = { supportingFiles: [] };
  for (const name of ["muslLoader", "glibcLoader", "node", "bun"] as const) {
    if (runtimes[name] === undefined) continue;
    const path = rootfsPath(runtimes[name], `runtimes.${name}`);
    if (!files.has(path)) throw protocolError(`runtimes.${name} is not a regular file in the rootfs`);
    result[name] = path;
  }
  if (!Array.isArray(runtimes["supportingFiles"]) || runtimes["supportingFiles"].length > MAX_FILES) {
    throw protocolError("runtimes.supportingFiles must be a bounded array");
  }
  const supportingFiles = runtimes["supportingFiles"].map((value, index) => rootfsPath(value, `runtimes.supportingFiles[${index}]`));
  if (new Set(supportingFiles).size !== supportingFiles.length || supportingFiles.some((path) => !files.has(path))) {
    throw protocolError("runtimes.supportingFiles must name unique regular files in the rootfs");
  }
  result.supportingFiles = supportingFiles;
  return result;
}

function rootfsPath(value: unknown, label: string): string {
  const path = string(value, label);
  const len = path.length;
  if (len === 0 || path.charCodeAt(0) === 47) {
    throw protocolError(`${label} is not a canonical relative path`);
  }
  const ascii = isAsciiString(path);
  if (ascii) {
    if (len > MAX_PATH_BYTES) throw protocolError(`${label} is not a canonical relative path`);
    let start = 0;
    let depth = 0;
    for (let i = 0; i <= len; i += 1) {
      const code = i < len ? path.charCodeAt(i) : 47;
      if (code === 0) throw protocolError(`${label} is not a canonical relative path`);
      if (code === 47) {
        const partLen = i - start;
        depth += 1;
        if (depth > MAX_DEPTH || partLen === 0 || partLen > MAX_COMPONENT_BYTES
          || (partLen === 1 && path.charCodeAt(start) === 46)
          || (partLen === 2 && path.charCodeAt(start) === 46 && path.charCodeAt(start + 1) === 46)) {
          throw protocolError(`${label} is not a canonical relative path`);
        }
        start = i + 1;
      }
    }
    return path;
  }
  if (path.includes("\0") || UTF8_ENCODER.encode(path).byteLength > MAX_PATH_BYTES) {
    throw protocolError(`${label} is not a canonical relative path`);
  }
  const components = path.split("/");
  if (components.length > MAX_DEPTH || components.some((part) => part === "" || part === "." || part === ".."
      || UTF8_ENCODER.encode(part).byteLength > MAX_COMPONENT_BYTES)) {
    throw protocolError(`${label} is not a canonical relative path`);
  }
  return path;
}

function validateSymlink(path: string, target: string): void {
  const ascii = isAsciiString(target);
  if (target.length === 0 || target.includes("\0")
      || (ascii ? target.length > MAX_PATH_BYTES : UTF8_ENCODER.encode(target).byteLength > MAX_PATH_BYTES)) {
    throw protocolError("rootfs symlink target is invalid");
  }
  const stack = target.startsWith("/") ? [] : path.split("/").slice(0, -1);
  for (const part of target.split("/")) {
    if (part === "" || part === ".") continue;
    if (part === "..") {
      if (stack.pop() === undefined) throw protocolError("rootfs symlink escapes the root");
    } else {
      if ((ascii ? part.length > MAX_COMPONENT_BYTES : UTF8_ENCODER.encode(part).byteLength > MAX_COMPONENT_BYTES) || stack.length >= MAX_DEPTH) {
        throw protocolError("rootfs symlink target is invalid");
      }
      stack.push(part);
    }
  }
}
