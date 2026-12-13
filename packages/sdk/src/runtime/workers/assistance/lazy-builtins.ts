import type { LateFailure } from "../../js-process/late-failure.ts";
import { guardMissingExportsForBuiltin } from "./builtin-guard.ts";

/** One Node built-in entry: either already constructed or lazily materialized on first access. */
export type BuiltinEntry =
  | { readonly kind: "eager"; readonly value: object; readonly guardNow?: boolean }
  | { readonly kind: "lazy"; readonly create: () => object };

export interface LazyBuiltins {
  /** Own enumerable getter properties preserving `Object.hasOwn` / `Object.keys` without eager construction. */
  readonly builtins: Record<string, object>;
  /** Returns the first missing real built-in export read by application code, if any. */
  readonly touched: () => LateFailure | undefined;
}

/**
 * Materializes and installs ADR 0026 missing-export guards on built-ins lazily on first access.
 * Shared memoization in each getter ensures descriptor copies (`Object.getOwnPropertyDescriptors`)
 * always return the exact same singleton instance and run the guard at most once.
 */
export function createLazyBuiltins(
  entries: Readonly<Record<string, BuiltinEntry>>,
  realExports: Readonly<Record<string, readonly string[]>>,
): LazyBuiltins {
  let touched: LateFailure | undefined;
  const onTouched = (failure: LateFailure): void => { touched ??= failure; };
  const builtins: Record<string, object> = {};
  for (const [name, entry] of Object.entries(entries)) {
    if (entry.kind === "eager" && entry.guardNow === true) {
      guardMissingExportsForBuiltin(name, entry.value, realExports, onTouched);
      builtins[name] = entry.value;
      continue;
    }
    let materialized: object | undefined;
    let guarded = false;
    const resolve = (): object => {
      if (materialized === undefined) {
        materialized = entry.kind === "eager" ? entry.value : entry.create();
      }
      if (!guarded) {
        guarded = true;
        guardMissingExportsForBuiltin(name, materialized, realExports, onTouched);
      }
      return materialized;
    };
    Object.defineProperty(builtins, name, {
      configurable: true,
      enumerable: true,
      get(this: object): object {
        const value = resolve();
        Object.defineProperty(this, name, { configurable: true, enumerable: true, writable: true, value });
        return value;
      },
      set(this: object, value: object) {
        materialized = value;
        guarded = true;
        Object.defineProperty(this, name, { configurable: true, enumerable: true, writable: true, value });
      },
    });
  }
  return { builtins, touched: () => touched };
}
