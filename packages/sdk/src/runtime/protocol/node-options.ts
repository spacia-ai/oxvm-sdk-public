import { nodeDataModuleSource } from "./node-data-url.js";

/** The number of execution arguments that fit the launch and fork contracts. */
export const MAX_EXEC_ARGUMENTS = 64;

/**
 * The Node execution options the fast path implements (ADR 0026, 1.11), parsed as pinned Node
 * 24.18.1 parses them (`ParseNodeOptionsEnvVar`, `OptionsParser::Parse`). The engine admits a
 * launch only with these, in their canonical spelling (its native_addon/node_options.rs); any
 * other option, spelling or malformed value runs in Linux, where Node itself accepts or refuses
 * it. Bun launches carry the source-map flags only: Bun's options of the same names differ.
 */
export type DnsResultOrder = "verbatim" | "ipv4first" | "ipv6first";
export type UnhandledRejectionsMode = "strict" | "throw" | "warn" | "none" | "warn-with-error-code";
export type NodeInputType = "commonjs" | "module";

export interface NodeExecutionOptions {
  /** The last of `--enable-source-maps` and `--no-enable-source-maps`. */
  readonly sourceMaps: boolean;
  readonly warnings: boolean;
  readonly deprecation: boolean;
  readonly throwDeprecation: boolean;
  readonly traceDeprecation: boolean;
  readonly traceWarnings: boolean;
  readonly pendingDeprecation: boolean;
  readonly extraInfoOnFatalException: boolean;
  readonly zeroFillBuffers: boolean;
  /** `undefined` leaves the runtime's default intact. */
  readonly networkFamilyAutoselection: boolean | undefined;
  readonly networkFamilyAutoselectionAttemptTimeout: number | undefined;
  readonly dnsResultOrder: DnsResultOrder | undefined;
  readonly unhandledRejections: UnhandledRejectionsMode;
  readonly stackTraceLimit: number | undefined;
  readonly title: string | undefined;
  readonly inputType: NodeInputType | undefined;
  /** Explicit `--experimental-strip-types` (`true`) or `--no-experimental-strip-types` (`false`). */
  readonly stripTypes: boolean | undefined;
  /** `--test-only` CLI flag. */
  readonly testOnly: boolean;
  /** `--test-name-pattern` CLI patterns. */
  readonly testNamePatterns: readonly string[];
  /** `--test-skip-pattern` CLI patterns. */
  readonly testSkipPatterns: readonly string[];
  /** `--test-reporter` CLI value. */
  readonly testReporter: string | undefined;
  /** `--test-concurrency` CLI positive integer. */
  readonly testConcurrency: number | undefined;
  /** `--test-timeout` CLI positive integer (ms). */
  readonly testTimeout: number | undefined;
  /** `--require` (`-r`): CommonJS modules preloaded from the working directory, in order. */
  readonly require: readonly string[];
  /** Command-line ESM preloads, keyed by their exact data URLs. Node awaits these after all requires. */
  readonly import: readonly string[];
  /** `--conditions` (`-C`): user conditions for package exports and imports. */
  readonly conditions: readonly string[];
  /** `--disable-warning`: warning names or codes suppressed from the default printer. */
  readonly disableWarning: readonly string[];
}

export interface NodeExecutionOptionsParse {
  readonly options: NodeExecutionOptions;
  /** Index of the first positional argument after options and any `--` terminator. */
  readonly end: number;
  /** Index where `process.execArgv` stops (before any `--` terminator). */
  readonly execArgvEnd: number;
  /** Inline source supplied via `-e`/`--eval` or `-p`/`--print`, if any. */
  readonly eval: string | undefined;
  /** Whether `-p` or `--print` was passed. */
  readonly print: boolean;
  /** Whether `--test` CLI runner mode was passed. */
  readonly test: boolean;
}

export const DEFAULT_NODE_EXECUTION_OPTIONS: NodeExecutionOptions = Object.freeze({
  sourceMaps: false,
  warnings: true,
  deprecation: true,
  throwDeprecation: false,
  traceDeprecation: false,
  traceWarnings: false,
  pendingDeprecation: false,
  extraInfoOnFatalException: true,
  zeroFillBuffers: false,
  networkFamilyAutoselection: undefined,
  networkFamilyAutoselectionAttemptTimeout: undefined,
  dnsResultOrder: undefined,
  unhandledRejections: "throw",
  stackTraceLimit: undefined,
  title: undefined,
  inputType: undefined,
  stripTypes: undefined,
  testOnly: false,
  testNamePatterns: Object.freeze([]),
  testSkipPatterns: Object.freeze([]),
  testReporter: undefined,
  testConcurrency: undefined,
  testTimeout: undefined,
  require: Object.freeze([]),
  import: Object.freeze([]),
  conditions: Object.freeze([]),
  disableWarning: Object.freeze([]),
});

/** Node's `ParseNodeOptionsEnvVar`: only spaces separate, double quotes group, and a backslash
 * escapes the next character inside quotes. Undefined for a value Node refuses. */
export function nodeOptionsTokens(value: string): string[] | undefined {
  const tokens: string[] = [];
  let quoted = false, current: string | undefined;
  for (let index = 0; index < value.length; index++) {
    let character = value.charAt(index);
    if (character === "\\" && quoted) {
      if (index + 1 === value.length) return undefined;
      character = value.charAt(++index);
    } else if (character === " " && !quoted) {
      if (current !== undefined) tokens.push(current);
      current = undefined;
      continue;
    } else if (character === "\"") {
      quoted = !quoted;
      continue;
    }
    current = (current ?? "") + character;
  }
  if (current !== undefined) tokens.push(current);
  return quoted ? undefined : tokens;
}

const COMMAND_LINE_ENV_FILES = ["--env-file", "--env-file-if-exists"] as const;
const MAX_INT32 = 0x7fff_ffff;

function parseDecimalInt(value: string, min: number, max: number): number | undefined {
  if (!/^[0-9]+$/u.test(value)) return undefined;
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) && parsed >= min && parsed <= max ? parsed : undefined;
}

function isDnsResultOrder(value: string): value is DnsResultOrder {
  return value === "verbatim" || value === "ipv4first" || value === "ipv6first";
}

function isUnhandledRejectionsMode(value: string): value is UnhandledRejectionsMode {
  return value === "strict" || value === "throw" || value === "warn" || value === "none" || value === "warn-with-error-code";
}

function isNodeInputType(value: string): value is NodeInputType {
  return value === "commonjs" || value === "module";
}

/** Matches either `long <next>` (non-empty, not dash-prefixed) or `long=<value>` (non-empty). */
function readLongOption(
  argument: string,
  values: readonly string[],
  nextIndex: number,
  long: string,
  short?: string,
): { readonly matched: false } | { readonly matched: true; readonly value: string | undefined; readonly nextIndex: number } {
  if (argument === long || (short !== undefined && argument === short)) {
    const next = values[nextIndex];
    if (next === undefined || next === "" || next.startsWith("-")) return { matched: true, value: undefined, nextIndex };
    return { matched: true, value: next, nextIndex: nextIndex + 1 };
  }
  if (argument.startsWith(`${long}=`)) {
    const value = argument.slice(long.length + 1);
    return { matched: true, value: value === "" ? undefined : value, nextIndex };
  }
  return { matched: false };
}

/** The options before the first argument that is not one (the script, or the end), applied over
 * `base`, and that argument's index; undefined when an option is not implemented as written. */
export function readNodeExecutionOptions(
  values: readonly string[],
  base: NodeExecutionOptions = DEFAULT_NODE_EXECUTION_OPTIONS,
  runtime: "node" | "bun" = "node",
  source: "command-line" | "node-options" = "command-line",
): NodeExecutionOptionsParse | undefined {
  let {
    sourceMaps, warnings, deprecation, throwDeprecation, traceDeprecation, traceWarnings,
    pendingDeprecation, extraInfoOnFatalException, zeroFillBuffers,
    networkFamilyAutoselection, networkFamilyAutoselectionAttemptTimeout,
    dnsResultOrder, unhandledRejections, stackTraceLimit, title, inputType, stripTypes,
    testOnly, testReporter, testConcurrency, testTimeout,
  } = base;
  const require = [...base.require], imports = [...base.import], conditions = [...base.conditions], disableWarning = [...base.disableWarning];
  const testNamePatterns = [...base.testNamePatterns], testSkipPatterns = [...base.testSkipPatterns];
  let evalCode: string | undefined;
  let print = false;
  let test = false;
  let index = 0;
  let execArgvEnd: number | undefined;
  for (let argument = values[index]; argument !== undefined && argument.length > 1 && argument.startsWith("-"); argument = values[index]) {
    if (runtime === "node" && source === "command-line" && index >= MAX_EXEC_ARGUMENTS) return undefined;
    const optionStart = index;
    index++;
    if (argument === "--") {
      if (runtime === "bun" || source !== "command-line") return undefined;
      execArgvEnd = optionStart;
      break;
    }
    if (argument === "--enable-source-maps" || argument === "--no-enable-source-maps") { sourceMaps = argument === "--enable-source-maps"; continue; }
    if (runtime === "bun") return undefined;
    if (argument === "--warnings" || argument === "--no-warnings") { warnings = argument === "--warnings"; continue; }
    if (argument === "--deprecation" || argument === "--no-deprecation") { deprecation = argument === "--deprecation"; continue; }
    if (argument === "--import" || argument.startsWith("--import=")) {
      const url = argument === "--import" ? values[index++] : argument.slice("--import=".length);
      if (source !== "command-line" || url === undefined || nodeDataModuleSource(url) === undefined) return undefined;
      imports.push(url);
      continue;
    }
    if (argument === "--throw-deprecation" || argument === "--no-throw-deprecation") { throwDeprecation = argument === "--throw-deprecation"; continue; }
    if (argument === "--trace-deprecation" || argument === "--no-trace-deprecation") { traceDeprecation = argument === "--trace-deprecation"; continue; }
    if (argument === "--trace-warnings" || argument === "--no-trace-warnings") { traceWarnings = argument === "--trace-warnings"; continue; }
    if (argument === "--pending-deprecation" || argument === "--no-pending-deprecation") { pendingDeprecation = argument === "--pending-deprecation"; continue; }
    if (argument === "--extra-info-on-fatal-exception" || argument === "--no-extra-info-on-fatal-exception") { extraInfoOnFatalException = argument === "--extra-info-on-fatal-exception"; continue; }
    if (argument === "--zero-fill-buffers" || argument === "--no-zero-fill-buffers") { zeroFillBuffers = argument === "--zero-fill-buffers"; continue; }
    if (argument === "--network-family-autoselection" || argument === "--no-network-family-autoselection") { networkFamilyAutoselection = argument === "--network-family-autoselection"; continue; }
    if (argument === "--experimental-strip-types" || argument === "--no-experimental-strip-types") { stripTypes = argument === "--experimental-strip-types"; continue; }

    if (source === "command-line") {
      const envFile = COMMAND_LINE_ENV_FILES.find(name => argument === name || argument.startsWith(`${name}=`));
      if (envFile !== undefined) {
        const value = argument === envFile ? values[index++] : argument.slice(envFile.length + 1);
        if (value === undefined || value === "" || value.startsWith("-")) return undefined;
        continue;
      }
      if (argument === "-e" || argument === "--eval") {
        const value = values[index];
        if (value === undefined || value.startsWith("-")) return undefined;
        index++;
        evalCode = value;
        continue;
      }
      if (argument.startsWith("--eval=")) {
        evalCode = argument.slice("--eval=".length);
        continue;
      }
      if (argument === "-p" || argument === "--print") {
        print = true;
        const next = values[index];
        if (next !== undefined && !next.startsWith("-")) {
          index++;
          evalCode = next;
        }
        continue;
      }
      if (argument === "--test") { test = true; continue; }
      if (argument === "--test-only") { testOnly = true; continue; }
      const testName = readLongOption(argument, values, index, "--test-name-pattern");
      if (testName.matched) { if (testName.value === undefined) return undefined; index = testName.nextIndex; testNamePatterns.push(testName.value); continue; }
      const testSkip = readLongOption(argument, values, index, "--test-skip-pattern");
      if (testSkip.matched) { if (testSkip.value === undefined) return undefined; index = testSkip.nextIndex; testSkipPatterns.push(testSkip.value); continue; }
      const testRep = readLongOption(argument, values, index, "--test-reporter");
      if (testRep.matched) { if (testRep.value === undefined) return undefined; index = testRep.nextIndex; testReporter = testRep.value; continue; }
      const testConc = readLongOption(argument, values, index, "--test-concurrency");
      if (testConc.matched) {
        if (testConc.value === undefined) return undefined;
        const parsed = parseDecimalInt(testConc.value, 1, MAX_INT32);
        if (parsed === undefined) return undefined;
        index = testConc.nextIndex; testConcurrency = parsed; continue;
      }
      const testTime = readLongOption(argument, values, index, "--test-timeout");
      if (testTime.matched) {
        if (testTime.value === undefined) return undefined;
        const parsed = parseDecimalInt(testTime.value, 1, MAX_INT32);
        if (parsed === undefined) return undefined;
        index = testTime.nextIndex; testTimeout = parsed; continue;
      }
    }

    // V8 flag: `=` form only.
    if (argument.startsWith("--stack-trace-limit=")) {
      const parsed = parseDecimalInt(argument.slice("--stack-trace-limit=".length), 0, MAX_INT32);
      if (parsed === undefined) return undefined;
      stackTraceLimit = parsed;
      continue;
    }

    const req = readLongOption(argument, values, index, "--require", "-r");
    if (req.matched) { if (req.value === undefined) return undefined; index = req.nextIndex; require.push(req.value); continue; }
    const cond = readLongOption(argument, values, index, "--conditions", "-C");
    if (cond.matched) { if (cond.value === undefined) return undefined; index = cond.nextIndex; conditions.push(cond.value); continue; }
    const disWarn = readLongOption(argument, values, index, "--disable-warning");
    if (disWarn.matched) { if (disWarn.value === undefined) return undefined; index = disWarn.nextIndex; disableWarning.push(disWarn.value); continue; }
    const titleOpt = readLongOption(argument, values, index, "--title");
    if (titleOpt.matched) { if (titleOpt.value === undefined) return undefined; index = titleOpt.nextIndex; title = titleOpt.value; continue; }
    const dnsOpt = readLongOption(argument, values, index, "--dns-result-order");
    if (dnsOpt.matched) { if (dnsOpt.value === undefined || !isDnsResultOrder(dnsOpt.value)) return undefined; index = dnsOpt.nextIndex; dnsResultOrder = dnsOpt.value; continue; }
    const rejOpt = readLongOption(argument, values, index, "--unhandled-rejections");
    if (rejOpt.matched) { if (rejOpt.value === undefined || !isUnhandledRejectionsMode(rejOpt.value)) return undefined; index = rejOpt.nextIndex; unhandledRejections = rejOpt.value; continue; }
    const inputOpt = readLongOption(argument, values, index, "--input-type");
    if (inputOpt.matched) { if (inputOpt.value === undefined || !isNodeInputType(inputOpt.value)) return undefined; index = inputOpt.nextIndex; inputType = inputOpt.value; continue; }
    const timeoutOpt = readLongOption(argument, values, index, "--network-family-autoselection-attempt-timeout");
    if (timeoutOpt.matched) {
      if (timeoutOpt.value === undefined) return undefined;
      const parsed = parseDecimalInt(timeoutOpt.value, 1, MAX_INT32);
      if (parsed === undefined) return undefined;
      index = timeoutOpt.nextIndex;
      networkFamilyAutoselectionAttemptTimeout = parsed;
      continue;
    }
    return undefined;
  }
  if (runtime === "node" && source === "command-line" && index > MAX_EXEC_ARGUMENTS) return undefined;
  return {
    options: {
      sourceMaps, warnings, deprecation, throwDeprecation, traceDeprecation, traceWarnings,
      pendingDeprecation, extraInfoOnFatalException, zeroFillBuffers,
      networkFamilyAutoselection, networkFamilyAutoselectionAttemptTimeout,
      dnsResultOrder, unhandledRejections, stackTraceLimit, title, inputType, stripTypes,
      testOnly, testNamePatterns, testSkipPatterns, testReporter, testConcurrency, testTimeout,
      require, import: imports, conditions, disableWarning,
    },
    end: index,
    execArgvEnd: execArgvEnd ?? index,
    eval: evalCode,
    print,
    test,
  };
}
