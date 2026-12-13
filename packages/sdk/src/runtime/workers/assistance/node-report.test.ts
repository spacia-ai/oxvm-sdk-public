import { expect, it } from "vitest";
import { createNodeReport } from "./node-report.js";
import { createNodeOs, nodeSystem } from "./node-os.ts";
it("reports loaded Linux libraries for addon selection and refuses unsupported report data", () => {
  const report = createNodeReport({ readFileSync: () => "7f0000-7f1000 r-xp 00000000 00:01 1 /lib/ld-musl-x86_64.so.1\n7f2000-7f3000 rw-p 00000000 00:00 0 [heap]\n" }, "24.18.1");
  expect(report.getReport()).toMatchObject({ header: { nodejsVersion: "v24.18.1", arch: "x64", platform: "linux" }, sharedObjects: ["/lib/ld-musl-x86_64.so.1"] });
  expect(() => report.writeReport()).toThrow(/unavailable/u);
  expect(() => Reflect.get(report.getReport(), "javascriptHeap")).toThrow(/unavailable/u);
});
it("reports the Android Node target consistently in OS queries and mapped objects", () => {
  const files = { readFileSync: () => "1000-2000 r-xp 00000000 00:01 11 /system/bin/linker64\n" };
  const system = nodeSystem("android-arm64");
  const os = createNodeOs(files, {}, undefined, undefined, system);
  expect([os.platform(), os.arch(), os.machine()]).toEqual(["android", "arm64", "aarch64"]);
  expect(createNodeReport(files, "24.22.3", system).getReport()).toMatchObject({
    header: { platform: "android", arch: "arm64" }, sharedObjects: ["/system/bin/linker64"],
  });
});
