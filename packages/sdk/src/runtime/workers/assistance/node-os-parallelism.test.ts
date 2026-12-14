import { expect, it } from "vitest";
import { VMError } from "../../errors.js";
import { createAvailableParallelism, parseCpusAllowedCount } from "./node-os-parallelism.js";

function makeFiles(entries: Readonly<Record<string, unknown>>) {
  const sources = new Map<string, unknown>(Object.entries(entries));
  const reads: string[] = [];
  return {
    sources,
    reads,
    files: {
      readFileSync(path: string): unknown {
        reads.push(path);
        const value = sources.get(path);
        if (value === undefined) throw Object.assign(new Error(`missing ${path}`), { code: "ENOENT" });
        if (value instanceof Error) throw value;
        return value;
      },
    },
  };
}

it("matches Node 24 function metadata and Symbol.toPrimitive conversion", () => {
  const { files } = makeFiles({ "/proc/self/status": "Name:\tnode\nCpus_allowed:\tf\n" });
  const availableParallelism = createAvailableParallelism(files, () => 4);
  const primitive = Object.getOwnPropertyDescriptor(availableParallelism, Symbol.toPrimitive);
  const convert: unknown = primitive?.value;
  expect([availableParallelism.name, availableParallelism.length]).toEqual(["", 0]);
  expect(typeof convert).toBe("function");
  if (typeof convert !== "function") throw new TypeError("missing Symbol.toPrimitive");
  expect([convert.name, convert.length, primitive?.enumerable, primitive?.writable, primitive?.configurable]).toEqual(["", 0, true, true, true]);
  expect(Number(availableParallelism)).toBe(4);
  expect(Reflect.apply(convert, availableParallelism, ["number"])).toBe(4);
});

it("parses single-word and multi-word Cpus_allowed bitmasks and rejects malformed values", () => {
  expect(parseCpusAllowedCount("Name:\tnode\nPid:\t1\n")).toBeUndefined();
  expect(parseCpusAllowedCount("Cpus_allowed:\t1\n")).toBe(1);
  expect(parseCpusAllowedCount("Cpus_allowed:\t0000000f\n")).toBe(4);
  expect(parseCpusAllowedCount("Cpus_allowed:\t00000025\n")).toBe(3);
  expect(parseCpusAllowedCount("Cpus_allowed:\t00000001,00000005\n")).toBe(3);
  expect(parseCpusAllowedCount("Cpus_allowed:\tffffffff,ffffffff\n")).toBe(64);
  expect(parseCpusAllowedCount("Cpus_allowed:\tFFFFffff,00000000,00000001\n")).toBe(33);
  expect(parseCpusAllowedCount("Cpus_allowed:\t0\n")).toBe(0);
  expect(() => parseCpusAllowedCount("Cpus_allowed:\t\n")).toThrow(TypeError);
  expect(() => parseCpusAllowedCount("Cpus_allowed:\tinvalid\n")).toThrow(TypeError);
  expect(() => parseCpusAllowedCount("Cpus_allowed:\t1,5\n")).toThrow(TypeError);
  expect(() => parseCpusAllowedCount("Cpus_allowed:\tf\nCpus_allowed:\t1\n")).toThrow(TypeError);
});

it("falls back to online CPU count when status is missing or omits Cpus_allowed, and clamps zero to 1", () => {
  let online = 6;
  const missingStatus = makeFiles({});
  expect(createAvailableParallelism(missingStatus.files, () => online)()).toBe(6);

  const withoutField = makeFiles({ "/proc/self/status": "Name:\tnode\nPid:\t1\n" });
  expect(createAvailableParallelism(withoutField.files, () => online)()).toBe(6);

  const zeroMask = makeFiles({ "/proc/self/status": "Cpus_allowed:\t0\n" });
  expect(createAvailableParallelism(zeroMask.files, () => online)()).toBe(1);

  online = 1;
  const singleCpu = makeFiles({ "/proc/self/status": "Cpus_allowed:\t1\n" });
  expect(createAvailableParallelism(singleCpu.files, () => online)()).toBe(1);
  expect(singleCpu.reads).toEqual(["/proc/self/status"]);
});

it("enforces hierarchical cgroup v2 cpu.max quotas across default and custom mountinfo mounts", () => {
  const { files, sources } = makeFiles({
    "/proc/self/status": "Cpus_allowed:\tff\n",
    "/proc/self/cgroup": "1:net_cls:/\n0::/parent/child\n",
    "/sys/fs/cgroup/parent/child/cpu.max": "max 100000\n",
    "/sys/fs/cgroup/parent/cpu.max": "350000 100000\n",
    "/sys/fs/cgroup/cpu.max": "600000 100000\n",
  });
  const availableParallelism = createAvailableParallelism(files, () => 8);
  expect(availableParallelism()).toBe(3);

  // Stricter child overrides looser parent.
  sources.set("/sys/fs/cgroup/parent/child/cpu.max", "200000 100000\n");
  expect(availableParallelism()).toBe(2);

  // Sub-1.0 fractional quota clamps to 1 rather than falling back to unconstrained affinity.
  sources.set("/sys/fs/cgroup/parent/child/cpu.max", "50000 100000\n");
  expect(availableParallelism()).toBe(1);

  // Quota higher than affinity does not exceed affinity.
  sources.set("/proc/self/status", "Cpus_allowed:\t3\n");
  sources.set("/sys/fs/cgroup/parent/child/cpu.max", "500000 100000\n");
  sources.set("/sys/fs/cgroup/parent/cpu.max", "max 100000\n");
  expect(availableParallelism()).toBe(2);

  // Custom cgroup2 mount discovered via /proc/self/mountinfo.
  const custom = makeFiles({
    "/proc/self/status": "Cpus_allowed:\tff\n",
    "/proc/self/cgroup": "0::/workers/job\n",
    "/proc/self/mountinfo": "22 1 0:21 / /tmp/groups rw,nosuid - cgroup2 cgroup rw\n",
    "/tmp/groups/workers/job/cpu.max": "max 100000\n",
    "/tmp/groups/workers/cpu.max": "200000 100000\n",
    "/tmp/groups/cpu.max": "max 100000\n",
  });
  expect(createAvailableParallelism(custom.files, () => 8)()).toBe(2);
});

it("enforces cgroup v1 cpu.cfs_quota_us / cpu.cfs_period_us and ignores unlimited -1", () => {
  const { files, sources } = makeFiles({
    "/proc/self/status": "Cpus_allowed:\tff\n",
    "/proc/self/cgroup": "4:cpu,cpuacct:/kubepods/pod1\n",
    "/sys/fs/cgroup/cpu/kubepods/pod1/cpu.cfs_quota_us": "-1\n",
    "/sys/fs/cgroup/cpu/kubepods/pod1/cpu.cfs_period_us": "100000\n",
    "/sys/fs/cgroup/cpu/kubepods/cpu.cfs_quota_us": "300000\n",
    "/sys/fs/cgroup/cpu/kubepods/cpu.cfs_period_us": "100000\n",
    "/sys/fs/cgroup/cpu/cpu.cfs_quota_us": "-1\n",
    "/sys/fs/cgroup/cpu/cpu.cfs_period_us": "100000\n",
  });
  const availableParallelism = createAvailableParallelism(files, () => 8);
  expect(availableParallelism()).toBe(3);

  sources.set("/sys/fs/cgroup/cpu/kubepods/pod1/cpu.cfs_quota_us", "25000\n");
  expect(availableParallelism()).toBe(1);
});

it("rejects traversal paths in /proc/self/cgroup and propagates transport VMError failures", () => {
  const traversal = makeFiles({
    "/proc/self/status": "Cpus_allowed:\tf\n",
    "/proc/self/cgroup": "0::/../../etc\n",
    "/etc/cpu.max": "100000 100000\n",
  });
  expect(createAvailableParallelism(traversal.files, () => 4)()).toBe(4);
  expect(traversal.reads).not.toContain("/etc/cpu.max");

  const transportError = new VMError("PROTOCOL_ERROR", "broken transport");
  const brokenStatus = makeFiles({ "/proc/self/status": transportError });
  expect(() => createAvailableParallelism(brokenStatus.files, () => 4)()).toThrow(transportError);

  const brokenCgroup = makeFiles({ "/proc/self/status": "Cpus_allowed:\tf\n", "/proc/self/cgroup": transportError });
  expect(() => createAvailableParallelism(brokenCgroup.files, () => 4)()).toThrow(transportError);

  const nonStringPayload = makeFiles({ "/proc/self/status": 12345 });
  expect(() => createAvailableParallelism(nonStringPayload.files, () => 4)()).toThrow(VMError);
});
