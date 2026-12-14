import { parse } from "@babel/parser";
import * as t from "@babel/types";
import { traverseModule, printModule } from "./module-syntax.ts";
import { applyNextMemoryException, mayApplyNextMemoryException } from "./next-memory.ts";
import type { LocalModuleFiles } from "./module-files.ts";
import { lowerAsyncSuper } from "./async-super.js";
import type { AssistanceCompiler } from "./compiler.ts";

const DEFAULT_IMPORT_NAME = "__oxidevm_importLocal";

export interface ScriptLoweringResult {
  readonly importName: string;
  readonly memoryException: boolean;
  readonly requiresAsyncLowering: boolean;
  readonly bypassed: boolean;
  readonly code: string;
  readonly map: string | undefined;
}

/** Single-pass Rust/Wasm script lowering when the compiler provides `lowerScript` and no pinned
 * Next.js memory exception applies; otherwise delegates to the legacy Babel path. */
export function lowerScriptWithCompiler(
  compiler: AssistanceCompiler,
  source: string,
  filename: string,
  files?: LocalModuleFiles,
  lowerEvaluated?: (code: string) => string | undefined,
  forceParse = false,
): ScriptLoweringResult {
  if (compiler.lowerScript === undefined || mayApplyNextMemoryException(filename)) {
    return lowerScriptImports(source, filename, files, lowerEvaluated, forceParse);
  }
  const canBypass = !forceParse
    && !source.includes(DEFAULT_IMPORT_NAME)
    && !/\b(?:import|super|async)\b/u.test(source)
    && (lowerEvaluated === undefined || !/\beval\b/u.test(source));
  if (canBypass) {
    return { importName: DEFAULT_IMPORT_NAME, memoryException: false, requiresAsyncLowering: false, bypassed: true, code: source, map: undefined };
  }
  const hasEval = lowerEvaluated !== undefined && /\beval\b/u.test(source);
  const scan = compiler.lowerScript(source, filename, {
    format: "commonjs",
    rewriteImport: true,
    lowerAsync: false,
    collectEvalLiterals: hasEval,
  });
  let spliced = source;
  let evalChanged = false;
  if (lowerEvaluated !== undefined && scan.evalLiterals.length !== 0) {
    const edits: { readonly start: number; readonly end: number; readonly text: string }[] = [];
    for (const literal of scan.evalLiterals) {
      const lowered = lowerEvaluated(literal.value);
      if (lowered !== undefined) {
        edits.push({ start: literal.start, end: literal.end, text: JSON.stringify(lowered) });
      }
    }
    if (edits.length !== 0) {
      evalChanged = true;
      for (const edit of edits.sort((left, right) => right.start - left.start)) {
        spliced = spliced.slice(0, edit.start) + edit.text + spliced.slice(edit.end);
      }
    }
  }
  if (!scan.rewritten && !scan.requiresAsyncLowering) {
    return { importName: scan.importName, memoryException: false, requiresAsyncLowering: false, bypassed: false, code: spliced, map: undefined };
  }
  if (evalChanged) {
    const reparsed = compiler.lowerScript(spliced, filename, {
      format: "commonjs",
      rewriteImport: true,
      lowerAsync: false,
    });
    return { importName: reparsed.importName, memoryException: false, requiresAsyncLowering: reparsed.requiresAsyncLowering, bypassed: false, code: reparsed.code, map: reparsed.map };
  }
  if (!scan.rewritten) {
    return { importName: scan.importName, memoryException: false, requiresAsyncLowering: scan.requiresAsyncLowering, bypassed: false, code: source, map: undefined };
  }
  return { importName: scan.importName, memoryException: false, requiresAsyncLowering: scan.requiresAsyncLowering, bypassed: false, code: scan.code, map: scan.map };
}

/** CommonJS import() must never invoke the browser's native module loader. */
/** `lowerEvaluated` receives the literal source of each direct `eval` call and returns its replacement, or undefined to
 * keep it: the source such a call runs never crosses the loader on its own. */
export function lowerScriptImports(source: string, filename: string, files?: LocalModuleFiles, lowerEvaluated?: (code: string) => string | undefined, forceParse = false) {
  // JS keywords (`import`, `super`, `async`) cannot use unicode escapes in valid syntax; skip
  // Babel parsing and AST traversal whenever none of the rewrite triggers can occur.
  const canBypass = !forceParse
    && !mayApplyNextMemoryException(filename)
    && !source.includes(DEFAULT_IMPORT_NAME)
    && !/\b(?:import|super|async)\b/u.test(source)
    && (lowerEvaluated === undefined || !/\beval\b/u.test(source));
  if (canBypass) {
    return { importName: DEFAULT_IMPORT_NAME, memoryException: false, requiresAsyncLowering: false, bypassed: true, code: source, map: undefined };
  }
  const tree = parse(source, { sourceType: "script", sourceFilename: filename, allowReturnOutsideFunction: true });
  const memoryException = applyNextMemoryException(tree, source, filename, files);
  const asyncSuper = lowerAsyncSuper(tree);
  let importName = "", requiresAsyncLowering = false;
  const edits = { rewritten: false };
  const evaluated: { readonly start: number; readonly end: number; readonly text: string }[] = [];
  traverseModule(tree, {
    Program(path) { importName = path.scope.generateUidIdentifier("importLocal").name; },
    Function(path) { if (path.node.async === true) requiresAsyncLowering = true; },
    CallExpression(path) {
      const literal = path.node.arguments[0];
      if (lowerEvaluated !== undefined && path.node.arguments.length === 1 && t.isStringLiteral(literal) && t.isIdentifier(path.node.callee, { name: "eval" }) && path.scope.getBinding("eval") === undefined) {
        const lowered = lowerEvaluated(literal.value);
        if (lowered !== undefined && typeof literal.start === "number" && typeof literal.end === "number") {
          evaluated.push({ start: literal.start, end: literal.end, text: JSON.stringify(lowered) });
          path.node.arguments[0] = t.stringLiteral(lowered);
        }
      }
      if (t.isImport(path.node.callee)) {
        path.node.callee = t.identifier(importName);
        edits.rewritten = true;
      }
    },
    ImportExpression(path) {
      path.replaceWith(t.callExpression(t.identifier(importName), [path.node.source, ...(path.node.options == null ? [] : [path.node.options])]));
      edits.rewritten = true;
    },
  });
  if (edits.rewritten || memoryException || asyncSuper) return { importName, memoryException, requiresAsyncLowering, bypassed: false, ...printModule(tree, source, filename) };
  // Only evaluated literals changed: they are replaced in place, each on its own line, so every other byte and every
  // line number of the script stays. Reprinting it would send it through the compiler, which renames bindings the
  // evaluated source reaches by name (webpack's `exports` parameter).
  let code = source;
  for (const edit of evaluated.sort((left, right) => right.start - left.start)) code = code.slice(0, edit.start) + edit.text + code.slice(edit.end);
  return { importName, memoryException, requiresAsyncLowering, bypassed: false, code, map: undefined };
}
