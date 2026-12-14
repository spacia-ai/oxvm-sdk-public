import { VMError } from "../../errors.ts";

export type LinuxTextFiles = { readFileSync(path: string, encoding: "utf8"): unknown };

const MAX_LINUX_TEXT_BYTES = 1024 * 1024;
const MAX_CGROUP_DEPTH = 64;
const DEFAULT_CGROUP_MOUNT = "/sys/fs/cgroup";
const DEFAULT_CGROUP_V1_MOUNTS = ["/sys/fs/cgroup/cpu", "/sys/fs/cgroup/cpu,cpuacct", "/sys/fs/cgroup"] as const;
const HEX_NIBBLE_POPCOUNT = [0, 1, 1, 2, 1, 2, 2, 3, 1, 2, 2, 3, 2, 3, 3, 4] as const;

/** Linux answered that the file cannot be read (an errno), as opposed to a transport failure, which must surface. */
function isLinuxErrno(error: unknown): boolean {
  if (error instanceof VMError || !(error instanceof Error) || !("code" in error)) return false;
  return typeof error.code === "string" && /^E[A-Z0-9]+$/u.test(error.code);
}

function readOptionalLinuxText(files: LinuxTextFiles, path: string): string | undefined {
  try {
    const text = files.readFileSync(path, "utf8");
    if (typeof text !== "string" || text.length > MAX_LINUX_TEXT_BYTES) {
      throw new VMError("PROTOCOL_ERROR", "Invalid Linux OS information", { path });
    }
    return text;
  } catch (error) {
    if (isLinuxErrno(error)) return undefined;
    throw error;
  }
}

/** Counts bits set in `/proc/self/status` `Cpus_allowed:` (`bitmap_print_to_pagebuf` 32-bit hex words). */
export function parseCpusAllowedCount(statusText: string): number | undefined {
  const lines = statusText.split("\n").filter(line => line.startsWith("Cpus_allowed:"));
  if (lines.length === 0) return undefined;
  const [line] = lines;
  if (lines.length !== 1 || line === undefined) throw new TypeError("Invalid Linux Cpus_allowed field");
  const raw = line.slice("Cpus_allowed:".length).trim();
  if (!/^[0-9a-fA-F]{1,8}(?:,[0-9a-fA-F]{8})*$/u.test(raw)) throw new TypeError("Invalid Linux Cpus_allowed value");
  let count = 0;
  for (let index = 0; index < raw.length; index++) {
    const code = raw.charCodeAt(index);
    if (code === 44) continue;
    const nibble = code <= 57 ? code - 48 : (code | 32) - 87;
    count += HEX_NIBBLE_POPCOUNT[nibble] ?? 0;
  }
  return count;
}

function parsePositiveSafeInt(token: string | undefined): number | undefined {
  if (token === undefined || !/^\d+$/u.test(token)) return undefined;
  const value = Number(token);
  return Number.isSafeInteger(value) && value > 0 ? value : undefined;
}

function quotaToCpus(quota: number, period: number): number {
  return Math.max(1, Math.floor(quota / period));
}

function parseCgroupV2CpuMax(text: string): number | undefined {
  const firstLine = text.split("\n")[0]?.trim() ?? "";
  const parts = firstLine.split(/\s+/u);
  if (parts.length < 2 || parts[0] === "max") return undefined;
  const quota = parsePositiveSafeInt(parts[0]);
  const period = parsePositiveSafeInt(parts[1]);
  return quota !== undefined && period !== undefined ? quotaToCpus(quota, period) : undefined;
}

function splitCgroupRelativePath(raw: string): readonly string[] | undefined {
  if (!raw.startsWith("/")) return undefined;
  const segments = raw.split("/").filter(segment => segment !== "");
  if (segments.length > MAX_CGROUP_DEPTH) return undefined;
  if (segments.some(segment => segment === "." || segment === "..")) return undefined;
  return segments;
}

function joinCgroupFile(mountPoint: string, segments: readonly string[], depth: number, file: string): string {
  const root = mountPoint === "/" ? "" : mountPoint.replace(/\/+$/u, "");
  if (depth === 0) return `${root}/${file}`;
  return `${root}/${segments.slice(0, depth).join("/")}/${file}`;
}

function unescapeMountField(value: string): string {
  return value.replace(/\\([0-7]{3})/gu, (_, octal: string) => String.fromCharCode(Number.parseInt(octal, 8)));
}

interface CgroupMount {
  readonly mountPoint: string;
  readonly rootSegments: readonly string[];
}

function findCgroupMounts(mountinfo: string, version: "v2" | "v1-cpu"): CgroupMount[] {
  const mounts: CgroupMount[] = [];
  for (const line of mountinfo.split("\n")) {
    const separator = line.indexOf(" - ");
    if (separator === -1) continue;
    const left = line.slice(0, separator).split(" ");
    const right = line.slice(separator + 3).split(" ");
    const rawRoot = left[3];
    const rawPoint = left[4];
    const fsType = right[0];
    const superOptions = right[2] ?? "";
    if (rawRoot === undefined || rawPoint === undefined || fsType === undefined) continue;
    const matches = version === "v2"
      ? fsType === "cgroup2"
      : fsType === "cgroup" && superOptions.split(",").includes("cpu");
    if (!matches) continue;
    const rootSegments = splitCgroupRelativePath(unescapeMountField(rawRoot));
    const mountPoint = unescapeMountField(rawPoint);
    if (rootSegments === undefined || !mountPoint.startsWith("/") || splitCgroupRelativePath(mountPoint) === undefined) continue;
    mounts.push({ mountPoint, rootSegments });
  }
  return mounts;
}

function stripMountRoot(segments: readonly string[], rootSegments: readonly string[]): readonly string[] {
  if (rootSegments.length === 0 || rootSegments.length > segments.length) return segments;
  for (let index = 0; index < rootSegments.length; index++) {
    if (segments[index] !== rootSegments[index]) return segments;
  }
  return segments.slice(rootSegments.length);
}

function walkCgroupV2Quota(files: LinuxTextFiles, mountPoint: string, segments: readonly string[]): { mounted: boolean; quota: number | undefined } {
  const leafPath = joinCgroupFile(mountPoint, segments, segments.length, "cpu.max");
  const leaf = readOptionalLinuxText(files, leafPath);
  if (leaf === undefined) {
    if (segments.length === 0) return { mounted: false, quota: undefined };
    const controllers = readOptionalLinuxText(files, joinCgroupFile(mountPoint, segments, 0, "cgroup.controllers"));
    if (controllers === undefined) return { mounted: false, quota: undefined };
  }
  let best = leaf === undefined ? undefined : parseCgroupV2CpuMax(leaf);
  for (let depth = segments.length - 1; depth >= 0; depth--) {
    const text = readOptionalLinuxText(files, joinCgroupFile(mountPoint, segments, depth, "cpu.max"));
    const limit = text === undefined ? undefined : parseCgroupV2CpuMax(text);
    if (limit !== undefined) best = best === undefined ? limit : Math.min(best, limit);
  }
  return { mounted: true, quota: best };
}

function walkCgroupV1Quota(files: LinuxTextFiles, mountPoint: string, segments: readonly string[]): { mounted: boolean; quota: number | undefined } {
  let mounted = false;
  let best: number | undefined;
  for (let depth = segments.length; depth >= 0; depth--) {
    const quotaText = readOptionalLinuxText(files, joinCgroupFile(mountPoint, segments, depth, "cpu.cfs_quota_us"));
    const periodText = readOptionalLinuxText(files, joinCgroupFile(mountPoint, segments, depth, "cpu.cfs_period_us"));
    if (quotaText === undefined || periodText === undefined) {
      if (!mounted && depth === segments.length) {
        const rootPeriod = readOptionalLinuxText(files, joinCgroupFile(mountPoint, segments, 0, "cpu.cfs_period_us"));
        if (rootPeriod === undefined) return { mounted: false, quota: undefined };
        mounted = true;
      }
      continue;
    }
    mounted = true;
    const quota = parsePositiveSafeInt(quotaText.trim());
    const period = parsePositiveSafeInt(periodText.trim());
    if (quota !== undefined && period !== undefined) {
      const limit = quotaToCpus(quota, period);
      best = best === undefined ? limit : Math.min(best, limit);
    }
  }
  return { mounted, quota: best };
}

function parseCgroupEntries(cgroupText: string): { v2Path: string | undefined; v1CpuPath: string | undefined } {
  let v2Path: string | undefined;
  let v1CpuPath: string | undefined;
  for (const rawLine of cgroupText.split("\n")) {
    const line = rawLine.trimEnd();
    if (line === "") continue;
    const firstColon = line.indexOf(":");
    const secondColon = firstColon === -1 ? -1 : line.indexOf(":", firstColon + 1);
    if (firstColon === -1 || secondColon === -1) continue;
    const hierarchy = line.slice(0, firstColon);
    const controllers = line.slice(firstColon + 1, secondColon);
    const path = line.slice(secondColon + 1);
    if (hierarchy === "0" && controllers === "" && v2Path === undefined) {
      v2Path = path;
    } else if (hierarchy !== "0" && controllers.split(",").includes("cpu") && v1CpuPath === undefined) {
      v1CpuPath = path;
    }
  }
  return { v2Path, v1CpuPath };
}

function readCgroupCpuQuota(files: LinuxTextFiles): number | undefined {
  const cgroupText = readOptionalLinuxText(files, "/proc/self/cgroup");
  if (cgroupText === undefined) return undefined;
  const { v2Path, v1CpuPath } = parseCgroupEntries(cgroupText);
  let mountinfo: string | undefined;
  const readMountInfo = () => {
    if (mountinfo === undefined) mountinfo = readOptionalLinuxText(files, "/proc/self/mountinfo") ?? "";
    return mountinfo;
  };

  if (v2Path !== undefined) {
    const segments = splitCgroupRelativePath(v2Path);
    if (segments !== undefined) {
      const direct = walkCgroupV2Quota(files, DEFAULT_CGROUP_MOUNT, segments);
      if (direct.mounted) return direct.quota;
      for (const mount of findCgroupMounts(readMountInfo(), "v2")) {
        if (mount.mountPoint === DEFAULT_CGROUP_MOUNT && mount.rootSegments.length === 0) continue;
        const result = walkCgroupV2Quota(files, mount.mountPoint, stripMountRoot(segments, mount.rootSegments));
        if (result.mounted) return result.quota;
      }
    }
  }

  if (v1CpuPath !== undefined) {
    const segments = splitCgroupRelativePath(v1CpuPath);
    if (segments !== undefined) {
      for (const mount of findCgroupMounts(readMountInfo(), "v1-cpu")) {
        const result = walkCgroupV1Quota(files, mount.mountPoint, stripMountRoot(segments, mount.rootSegments));
        if (result.mounted) return result.quota;
      }
      for (const mountPoint of DEFAULT_CGROUP_V1_MOUNTS) {
        const result = walkCgroupV1Quota(files, mountPoint, segments);
        if (result.mounted) return result.quota;
      }
    }
  }
  return undefined;
}

/** Linux `libuv` (`uv_available_parallelism`): thread CPU affinity (falling back to online CPUs) bounded by cgroup CPU quotas. */
export function createAvailableParallelism(files: LinuxTextFiles, onlineCpuCount: () => number): () => number {
  const availableParallelism = function (): number {
    const status = readOptionalLinuxText(files, "/proc/self/status");
    const affinity = status === undefined ? undefined : parseCpusAllowedCount(status);
    const base = affinity !== undefined ? affinity : onlineCpuCount();
    if (base <= 1) return 1;
    const quota = readCgroupCpuQuota(files);
    return Math.max(1, quota === undefined ? base : Math.min(base, quota));
  };
  Object.defineProperty(availableParallelism, "name", { value: "" });
  Object.defineProperty(availableParallelism, Symbol.toPrimitive, {
    value: Object.defineProperty(() => availableParallelism(), "name", { value: "" }),
    enumerable: true,
    writable: true,
    configurable: true,
  });
  return availableParallelism;
}
