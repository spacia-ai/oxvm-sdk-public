import { protocol } from "../../js-process/codec.js";
import { decodeForkExecArgv, MAX_EXEC_ARGUMENTS } from "../../protocol/assistance-fork.js";
import { readNodeExecutionOptions } from "../../protocol/node-options.js";

export type NativeLaunchArguments =
  | { readonly kind: "file"; readonly entry: string; readonly execArgv: readonly string[]; readonly args: readonly string[] }
  | { readonly kind: "eval"; readonly code: string; readonly print: boolean; readonly execArgv: readonly string[]; readonly args: readonly string[] }
  | { readonly kind: "test"; readonly execArgv: readonly string[]; readonly args: readonly string[] };

/** Rust admits a launch only with the execution options the runtime implements, before the
 * original project entry or inline eval source (ADR 0026, 1.11); Bun launches carry source-map flags only. */
export function nativeArguments(argv: readonly string[], runtime: "node" | "bun" = "node"): NativeLaunchArguments {
  const options = argv.slice(1);
  const read = readNodeExecutionOptions(options, undefined, runtime);
  if (read === undefined) protocol("Unqualified native launch argument");
  if (read.eval !== undefined || read.print) {
    if (runtime !== "node" || read.test || read.eval === undefined || (read.print && read.options.inputType === "module")) {
      protocol("Unqualified native launch argument");
    }
    const execArgv = options.slice(0, read.execArgvEnd);
    if (execArgv.length > MAX_EXEC_ARGUMENTS) protocol("Unqualified native launch argument");
    return { kind: "eval", code: read.eval, print: read.print, execArgv, args: argv.slice(1 + read.end) };
  }
  if (read.options.inputType !== undefined) protocol("Unqualified native launch argument");
  if (read.test) {
    if (runtime !== "node") protocol("Unqualified native launch argument");
    const execArgv = options.slice(0, read.execArgvEnd);
    if (execArgv.length > MAX_EXEC_ARGUMENTS) protocol("Unqualified native launch argument");
    return { kind: "test", execArgv, args: argv.slice(1 + read.end) };
  }
  const index = 1 + read.end, entry = argv[index];
  if (entry === undefined || entry === "" || entry.startsWith("-")) protocol("Unqualified native launch argument");
  return { kind: "file", entry, execArgv: decodeForkExecArgv(options.slice(0, read.execArgvEnd)), args: argv.slice(index + 1) };
}
