import type { NodeExecutionOptions } from "../../protocol/node-options.js";
import type { createLocalModuleLoader, LocalModuleFiles } from "./module-loader.js";
import type { ProcessScheduler } from "./process-scheduler.js";

export type NodeEntry =
  | { readonly kind: "file"; readonly path: string }
  | { readonly kind: "eval"; readonly code: string; readonly print?: boolean; readonly filename?: string }
  | { readonly kind: "test"; readonly patterns: readonly string[] };
type EntryLoader = Pick<ReturnType<typeof createLocalModuleLoader>, "preload" | "require" | "importPreloads" | "importMain" | "evaluateScript" | "evaluateModule">;

/** Node runs every require before the first import. With --import, its ESM loader also starts a CommonJS main. */
export function runNodeEntry(entry: NodeEntry, options: NodeExecutionOptions, loader: EntryLoader,
  files: Pick<LocalModuleFiles, "read">, scheduler: Pick<ProcessScheduler, "run">, install: (name: string, value: unknown) => void,
  printResult?: (value: unknown) => void, runTest?: (patterns: readonly string[]) => Promise<void>): Promise<unknown> | undefined {
  const requirePreloads = () => { if (options.require.length !== 0) loader.preload(options.require); };
  const evalCommonJs = (source: Extract<NodeEntry, { readonly kind: "eval" }>) => {
    const result = loader.evaluateScript(source.code, install, source.filename);
    if (source.print === true) printResult?.(result);
  };
  if (entry.kind === "test") {
    return (async () => {
      scheduler.run(requirePreloads);
      if (options.import.length !== 0) await loader.importPreloads(options.import);
      await runTest?.(entry.patterns);
    })();
  }
  if (options.import.length !== 0) {
    scheduler.run(requirePreloads);
    return (async () => {
      await loader.importPreloads(options.import);
      if (entry.kind === "file") await loader.importMain(entry.path);
      else if (options.inputType === "module") await loader.evaluateModule(entry.code);
      else scheduler.run(() => { evalCommonJs(entry); });
    })();
  }
  if (entry.kind === "eval") {
    if (options.inputType === "module") {
      scheduler.run(requirePreloads);
      return loader.evaluateModule(entry.code);
    }
    scheduler.run(() => { requirePreloads(); evalCommonJs(entry); });
  } else if (files.read(entry.path).format === "module") {
    scheduler.run(requirePreloads);
    return loader.importMain(entry.path);
  } else scheduler.run(() => { requirePreloads(); loader.require(entry.path); });
  return undefined;
}
