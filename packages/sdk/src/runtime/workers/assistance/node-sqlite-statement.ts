import {
  SQLITE_BLOB,
  SQLITE_DONE,
  SQLITE_FLOAT,
  SQLITE_INTEGER,
  SQLITE_NULL,
  SQLITE_OK,
  SQLITE_ROW,
  SQLITE_TEXT,
  SQLITE_TRANSIENT,
  type SqliteWasmRuntime,
} from "./sqlite-wasm.ts";
import { named, validateBoolean } from "./node-util-validators.ts";

const INTERNAL_CONSTRUCT = Symbol("oxidevm.sqlite.statement.construct");

interface StatementConstructPayload {
  readonly token: typeof INTERNAL_CONSTRUCT;
  readonly owner: StatementOwner;
  readonly stmtPtr: number;
  readonly defaults: StatementDefaults;
}

function isConstructPayload(value: unknown): value is StatementConstructPayload {
  return typeof value === "object" && value !== null && Reflect.get(value, "token") === INTERNAL_CONSTRUCT;
}

function withoutPrototype<T extends object>(value: T): T {
  Object.setPrototypeOf(value, null);
  return value;
}

export interface StatementOwner {
  readonly runtime: SqliteWasmRuntime;
  readonly dbHandle: number;
  readonly isOpen: boolean;
  readonly throwIfClosed: () => void;
  readonly trackStatement: (stmt: StatementHandle) => void;
  readonly untrackStatement: (stmt: StatementHandle) => void;
}

export interface StatementHandle {
  finalize(): void;
}

export interface StatementDefaults {
  readonly readBigInts: boolean;
  readonly returnArrays: boolean;
  readonly allowBareNamedParameters: boolean;
  readonly allowUnknownNamedParameters: boolean;
}

export interface StatementColumnMetadata {
  readonly column: string | null;
  readonly database: string | null;
  readonly name: string;
  readonly table: string | null;
  readonly type: string | null;
}

export interface StatementRunResult {
  readonly changes: number | bigint;
  readonly lastInsertRowid: number | bigint;
}

function coded<E extends Error>(error: E, code: string): E {
  return Object.assign(error, { code });
}

function isNamedParameterObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !ArrayBuffer.isView(value);
}

function toSafeIntOrBigInt(value: bigint, readBigInts: boolean): number | bigint {
  if (readBigInts) return value;
  if (value < BigInt(Number.MIN_SAFE_INTEGER) || value > BigInt(Number.MAX_SAFE_INTEGER)) {
    throw coded(
      new RangeError(`Value is too large to be represented as a JavaScript number: ${String(value)}`),
      "ERR_OUT_OF_RANGE",
    );
  }
  return Number(value);
}

export interface StatementSyncInstance {
  readonly sourceSQL: string;
  readonly expandedSQL: string;
  run(...params: unknown[]): StatementRunResult;
  get(...params: unknown[]): unknown;
  all(...params: unknown[]): unknown[];
  iterate(...params: unknown[]): IterableIterator<unknown>;
  columns(): StatementColumnMetadata[];
  setAllowBareNamedParameters(enabled: unknown): void;
  setAllowUnknownNamedParameters(enabled: unknown): void;
  setReadBigInts(enabled: unknown): void;
  setReturnArrays(enabled: unknown): void;
}

export type StatementSyncConstructor = new (...args: unknown[]) => StatementSyncInstance;

/** Creates the `StatementSync` class with Node's illegal-constructor guard and internal factory. */
export function createStatementSyncClass(): {
  readonly StatementSync: StatementSyncConstructor;
  create(owner: StatementOwner, stmtPtr: number, defaults: StatementDefaults): StatementSyncInstance;
} {
  class StatementSync implements StatementSyncInstance, StatementHandle {
    readonly #owner: StatementOwner;
    #stmt: number;
    #readBigInts: boolean;
    #returnArrays: boolean;
    #allowBareNamedParameters: boolean;
    #allowUnknownNamedParameters: boolean;

    constructor(...args: unknown[]) {
      const payload = args[0];
      if (!isConstructPayload(payload)) {
        throw coded(new Error("Illegal constructor"), "ERR_ILLEGAL_CONSTRUCTOR");
      }
      this.#owner = payload.owner;
      this.#stmt = payload.stmtPtr;
      this.#readBigInts = payload.defaults.readBigInts;
      this.#returnArrays = payload.defaults.returnArrays;
      this.#allowBareNamedParameters = payload.defaults.allowBareNamedParameters;
      this.#allowUnknownNamedParameters = payload.defaults.allowUnknownNamedParameters;
      payload.owner.trackStatement(this);
    }

    finalize(): void {
      if (this.#stmt === 0) return;
      const ptr = this.#stmt;
      this.#stmt = 0;
      this.#owner.untrackStatement(this);
      this.#owner.runtime.api.sqlite3_finalize(ptr);
    }

    #requireStmt(): number {
      this.#owner.throwIfClosed();
      if (this.#stmt === 0) throw coded(new Error("statement has been finalized"), "ERR_INVALID_STATE");
      return this.#stmt;
    }

    get sourceSQL(): string {
      const stmt = this.#requireStmt();
      return this.#owner.runtime.readCString(this.#owner.runtime.api.sqlite3_sql(stmt)) ?? "";
    }

    get expandedSQL(): string {
      const stmt = this.#requireStmt();
      const rt = this.#owner.runtime;
      const ptr = rt.api.sqlite3_expanded_sql(stmt);
      if (ptr === 0) return this.sourceSQL;
      try {
        return rt.readCString(ptr) ?? "";
      } finally {
        rt.free(ptr);
      }
    }

    setAllowBareNamedParameters(enabled: unknown): void {
      validateBoolean(enabled, "enabled");
      this.#allowBareNamedParameters = enabled;
    }

    setAllowUnknownNamedParameters(enabled: unknown): void {
      validateBoolean(enabled, "enabled");
      this.#allowUnknownNamedParameters = enabled;
    }

    setReadBigInts(enabled: unknown): void {
      validateBoolean(enabled, "enabled");
      this.#readBigInts = enabled;
    }

    setReturnArrays(enabled: unknown): void {
      validateBoolean(enabled, "enabled");
      this.#returnArrays = enabled;
    }

    columns(): StatementColumnMetadata[] {
      const stmt = this.#requireStmt();
      const rt = this.#owner.runtime;
      const count = rt.api.sqlite3_column_count(stmt);
      const out: StatementColumnMetadata[] = [];
      for (let i = 0; i < count; i++) {
        out.push(withoutPrototype<StatementColumnMetadata>({
          column: rt.readCString(rt.api.sqlite3_column_origin_name(stmt, i)),
          database: rt.readCString(rt.api.sqlite3_column_database_name(stmt, i)),
          name: rt.readCString(rt.api.sqlite3_column_name(stmt, i)) ?? "",
          table: rt.readCString(rt.api.sqlite3_column_table_name(stmt, i)),
          type: rt.readCString(rt.api.sqlite3_column_decltype(stmt, i)),
        }));
      }
      return out;
    }

    #bindValue(stmt: number, index: number, value: unknown): void {
      const rt = this.#owner.runtime;
      let rc: number;
      if (value === null) {
        rc = rt.api.sqlite3_bind_null(stmt, index);
      } else if (typeof value === "number") {
        if (Number.isInteger(value) && value >= -0x8000_0000 && value <= 0x7fff_ffff && !Object.is(value, -0)) {
          rc = rt.api.sqlite3_bind_int(stmt, index, value);
        } else if (Number.isSafeInteger(value) && !Object.is(value, -0)) {
          rc = rt.api.sqlite3_bind_int64(stmt, index, BigInt(value));
        } else {
          rc = rt.api.sqlite3_bind_double(stmt, index, value);
        }
      } else if (typeof value === "bigint") {
        if (value < -0x8000_0000_0000_0000n || value > 0x7fff_ffff_ffff_ffffn) {
          throw coded(new RangeError("BigInt value is out of 64-bit signed integer range"), "ERR_OUT_OF_RANGE");
        }
        rc = rt.api.sqlite3_bind_int64(stmt, index, value);
      } else if (typeof value === "string") {
        const encoded = rt.allocCString(value);
        try {
          rc = rt.api.sqlite3_bind_text(stmt, index, encoded.ptr, encoded.byteLength, SQLITE_TRANSIENT);
        } finally {
          rt.free(encoded.ptr);
        }
      } else if (ArrayBuffer.isView(value)) {
        const bytes = new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
        const ptr = rt.allocBytes(bytes);
        try {
          rc = rt.api.sqlite3_bind_blob(stmt, index, ptr, bytes.byteLength, SQLITE_TRANSIENT);
        } finally {
          rt.free(ptr);
        }
      } else {
        throw coded(
          new TypeError(`Provided value cannot be bound to SQLite parameter ${String(index)}.`),
          "ERR_INVALID_ARG_TYPE",
        );
      }
      if (rc !== SQLITE_OK) throw rt.errorFromDb(this.#owner.dbHandle, rc);
    }

    #bindParams(stmt: number, params: readonly unknown[]): void {
      const rt = this.#owner.runtime;
      rt.api.sqlite3_reset(stmt);
      rt.api.sqlite3_clear_bindings(stmt);
      if (params.length === 0) return;

      const paramCount = rt.api.sqlite3_bind_parameter_count(stmt);
      const anonIndices: number[] = [];
      const exactNamed = new Map<string, number>();
      const bareNamed = new Map<string, number[]>();

      for (let i = 1; i <= paramCount; i++) {
        const rawName = rt.readCString(rt.api.sqlite3_bind_parameter_name(stmt, i));
        if (rawName === null || /^\?\d+$/u.test(rawName)) {
          anonIndices.push(i);
        } else {
          exactNamed.set(rawName, i);
          const bare = rawName.slice(1);
          const existing = bareNamed.get(bare);
          if (existing === undefined) bareNamed.set(bare, [i]);
          else existing.push(i);
        }
      }

      let positionalStart = 0;
      const first = params[0];
      if (isNamedParameterObject(first)) {
        positionalStart = 1;
        for (const key of Object.keys(first)) {
          const val: unknown = Reflect.get(first, key);
          const exactIdx = exactNamed.get(key);
          if (exactIdx !== undefined) {
            this.#bindValue(stmt, exactIdx, val);
            continue;
          }
          if (this.#allowBareNamedParameters) {
            const bareMatches = bareNamed.get(key);
            if (bareMatches !== undefined) {
              if (bareMatches.length > 1) {
                throw coded(
                  new Error(`Cannot create bare named parameter '${key}' because of conflicting names.`),
                  "ERR_INVALID_STATE",
                );
              }
              const target = bareMatches[0];
              if (target !== undefined) this.#bindValue(stmt, target, val);
              continue;
            }
          }
          if (!this.#allowUnknownNamedParameters) {
            throw coded(new Error(`Unknown named parameter '${key}'`), "ERR_INVALID_STATE");
          }
        }
      }

      let anonCursor = 0;
      for (let i = positionalStart; i < params.length; i++) {
        const target = anonIndices[anonCursor++];
        if (target === undefined) break;
        this.#bindValue(stmt, target, params[i]);
      }
    }

    #readColumn(stmt: number, index: number): unknown {
      const rt = this.#owner.runtime;
      const kind = rt.api.sqlite3_column_type(stmt, index);
      switch (kind) {
        case SQLITE_NULL: return null;
        case SQLITE_INTEGER:
          return toSafeIntOrBigInt(rt.api.sqlite3_column_int64(stmt, index), this.#readBigInts);
        case SQLITE_FLOAT:
          return rt.api.sqlite3_column_double(stmt, index);
        case SQLITE_TEXT: {
          const len = rt.api.sqlite3_column_bytes(stmt, index);
          return rt.readUtf8(rt.api.sqlite3_column_text(stmt, index), len);
        }
        case SQLITE_BLOB: {
          const len = rt.api.sqlite3_column_bytes(stmt, index);
          return rt.readBytes(rt.api.sqlite3_column_blob(stmt, index), len);
        }
        default: return null;
      }
    }

    #readRow(stmt: number): unknown {
      const rt = this.#owner.runtime;
      const count = rt.api.sqlite3_column_count(stmt);
      if (this.#returnArrays) {
        const row = new Array<unknown>(count);
        for (let i = 0; i < count; i++) row[i] = this.#readColumn(stmt, i);
        return row;
      }
      const row = withoutPrototype<Record<string, unknown>>({});
      for (let i = 0; i < count; i++) {
        const name = rt.readCString(rt.api.sqlite3_column_name(stmt, i)) ?? "";
        row[name] = this.#readColumn(stmt, i);
      }
      return row;
    }

    run(...params: unknown[]): StatementRunResult {
      const stmt = this.#requireStmt();
      const rt = this.#owner.runtime;
      this.#bindParams(stmt, params);
      try {
        let rc = rt.api.sqlite3_step(stmt);
        while (rc === SQLITE_ROW) rc = rt.api.sqlite3_step(stmt);
        if (rc !== SQLITE_DONE) throw rt.errorFromDb(this.#owner.dbHandle, rc);
        return {
          changes: toSafeIntOrBigInt(rt.api.sqlite3_changes64(this.#owner.dbHandle), this.#readBigInts),
          lastInsertRowid: toSafeIntOrBigInt(rt.api.sqlite3_last_insert_rowid(this.#owner.dbHandle), this.#readBigInts),
        };
      } finally {
        rt.api.sqlite3_reset(stmt);
      }
    }

    get(...params: unknown[]): unknown {
      const stmt = this.#requireStmt();
      const rt = this.#owner.runtime;
      this.#bindParams(stmt, params);
      try {
        const rc = rt.api.sqlite3_step(stmt);
        if (rc === SQLITE_ROW) return this.#readRow(stmt);
        if (rc === SQLITE_DONE) return undefined;
        throw rt.errorFromDb(this.#owner.dbHandle, rc);
      } finally {
        rt.api.sqlite3_reset(stmt);
      }
    }

    all(...params: unknown[]): unknown[] {
      const stmt = this.#requireStmt();
      const rt = this.#owner.runtime;
      this.#bindParams(stmt, params);
      const rows: unknown[] = [];
      try {
        for (;;) {
          const rc = rt.api.sqlite3_step(stmt);
          if (rc === SQLITE_ROW) {
            rows.push(this.#readRow(stmt));
          } else if (rc === SQLITE_DONE) {
            return rows;
          } else {
            throw rt.errorFromDb(this.#owner.dbHandle, rc);
          }
        }
      } finally {
        rt.api.sqlite3_reset(stmt);
      }
    }

    iterate(...params: unknown[]): IterableIterator<unknown> {
      const stmt = this.#requireStmt();
      const rt = this.#owner.runtime;
      this.#bindParams(stmt, params);
      const isStillOpen = (): boolean => this.#owner.isOpen && this.#stmt !== 0;
      const readRow = (): unknown => this.#readRow(stmt);
      const dbHandle = this.#owner.dbHandle;
      function* generator(): IterableIterator<unknown> {
        try {
          for (;;) {
            if (!isStillOpen()) break;
            const rc = rt.api.sqlite3_step(stmt);
            if (rc === SQLITE_ROW) {
              yield readRow();
            } else if (rc === SQLITE_DONE) {
              return;
            } else {
              throw rt.errorFromDb(dbHandle, rc);
            }
          }
        } finally {
          if (isStillOpen()) rt.api.sqlite3_reset(stmt);
        }
      }
      return generator();
    }
  }

  Object.defineProperty(StatementSync, "length", { value: 0, configurable: true });
  named(StatementSync, "StatementSync");
  return {
    StatementSync,
    create: (owner, stmtPtr, defaults) => new StatementSync({ token: INTERNAL_CONSTRUCT, owner, stmtPtr, defaults }),
  };
}
