import { createSqliteImports, type SqliteFileHost } from "./sqlite-vfs.ts";

export const SQLITE_OK = 0;
export const SQLITE_ERROR = 1;
export const SQLITE_ROW = 100;
export const SQLITE_DONE = 101;

export const SQLITE_INTEGER = 1;
export const SQLITE_FLOAT = 2;
export const SQLITE_TEXT = 3;
export const SQLITE_BLOB = 4;
export const SQLITE_NULL = 5;

export const SQLITE_OPEN_READONLY = 0x0000_0001;
export const SQLITE_OPEN_READWRITE = 0x0000_0002;
export const SQLITE_OPEN_CREATE = 0x0000_0004;
export const SQLITE_OPEN_URI = 0x0000_0040;

export const SQLITE_UTF8 = 1;
export const SQLITE_DETERMINISTIC = 0x0000_0800;
export const SQLITE_DIRECTONLY = 0x0008_0000;
export const SQLITE_TRANSIENT = -1;

export const SQLITE_DBCONFIG_DEFENSIVE = 1010;
export const SQLITE_DBCONFIG_DQS_DML = 1013;
export const SQLITE_DBCONFIG_DQS_DDL = 1014;

export interface SqliteWasmExports {
  readonly __wasm_call_ctors: () => void;
  readonly __indirect_function_table: WebAssembly.Table;
  readonly sqlite3_initialize: () => number;
  readonly sqlite3_malloc: (bytes: number) => number;
  readonly sqlite3_free: (ptr: number) => void;
  readonly sqlite3_open_v2: (filenamePtr: number, ppDb: number, flags: number, vfsPtr: number) => number;
  readonly sqlite3_close_v2: (db: number) => number;
  readonly sqlite3_exec: (db: number, sqlPtr: number, cb: number, arg: number, errMsgOut: number) => number;
  readonly sqlite3_prepare_v2: (db: number, sqlPtr: number, nByte: number, ppStmt: number, pzTail: number) => number;
  readonly sqlite3_step: (stmt: number) => number;
  readonly sqlite3_reset: (stmt: number) => number;
  readonly sqlite3_finalize: (stmt: number) => number;
  readonly sqlite3_clear_bindings: (stmt: number) => number;
  readonly sqlite3_sql: (stmt: number) => number;
  readonly sqlite3_expanded_sql: (stmt: number) => number;
  readonly sqlite3_changes64: (db: number) => bigint;
  readonly sqlite3_last_insert_rowid: (db: number) => bigint;
  readonly sqlite3_get_autocommit: (db: number) => number;
  readonly sqlite3_busy_timeout: (db: number, ms: number) => number;
  readonly sqlite3_db_filename: (db: number, dbNamePtr: number) => number;
  readonly sqlite3__wasm_db_config_ip: (db: number, op: number, arg: number, outPtr: number) => number;
  readonly sqlite3_errcode: (db: number) => number;
  readonly sqlite3_extended_errcode: (db: number) => number;
  readonly sqlite3_errmsg: (db: number) => number;
  readonly sqlite3_errstr: (code: number) => number;
  readonly sqlite3_bind_parameter_count: (stmt: number) => number;
  readonly sqlite3_bind_parameter_name: (stmt: number, index: number) => number;
  readonly sqlite3_bind_parameter_index: (stmt: number, namePtr: number) => number;
  readonly sqlite3_bind_null: (stmt: number, index: number) => number;
  readonly sqlite3_bind_int: (stmt: number, index: number, value: number) => number;
  readonly sqlite3_bind_int64: (stmt: number, index: number, value: bigint) => number;
  readonly sqlite3_bind_double: (stmt: number, index: number, value: number) => number;
  readonly sqlite3_bind_text: (stmt: number, index: number, ptr: number, len: number, destructor: number) => number;
  readonly sqlite3_bind_blob: (stmt: number, index: number, ptr: number, len: number, destructor: number) => number;
  readonly sqlite3_column_count: (stmt: number) => number;
  readonly sqlite3_column_type: (stmt: number, index: number) => number;
  readonly sqlite3_column_name: (stmt: number, index: number) => number;
  readonly sqlite3_column_database_name: (stmt: number, index: number) => number;
  readonly sqlite3_column_table_name: (stmt: number, index: number) => number;
  readonly sqlite3_column_origin_name: (stmt: number, index: number) => number;
  readonly sqlite3_column_decltype: (stmt: number, index: number) => number;
  readonly sqlite3_column_int64: (stmt: number, index: number) => bigint;
  readonly sqlite3_column_double: (stmt: number, index: number) => number;
  readonly sqlite3_column_text: (stmt: number, index: number) => number;
  readonly sqlite3_column_blob: (stmt: number, index: number) => number;
  readonly sqlite3_column_bytes: (stmt: number, index: number) => number;
  readonly sqlite3_value_type: (val: number) => number;
  readonly sqlite3_value_int64: (val: number) => bigint;
  readonly sqlite3_value_double: (val: number) => number;
  readonly sqlite3_value_text: (val: number) => number;
  readonly sqlite3_value_blob: (val: number) => number;
  readonly sqlite3_value_bytes: (val: number) => number;
  readonly sqlite3_result_null: (ctx: number) => void;
  readonly sqlite3_result_int: (ctx: number, value: number) => void;
  readonly sqlite3_result_int64: (ctx: number, value: bigint) => void;
  readonly sqlite3_result_double: (ctx: number, value: number) => void;
  readonly sqlite3_result_text: (ctx: number, ptr: number, len: number, destructor: number) => void;
  readonly sqlite3_result_blob: (ctx: number, ptr: number, len: number, destructor: number) => void;
  readonly sqlite3_result_error: (ctx: number, ptr: number, len: number) => void;
  readonly sqlite3_aggregate_context: (ctx: number, nBytes: number) => number;
  readonly sqlite3_create_function_v2: (
    db: number, namePtr: number, nArg: number, eTextRep: number, pApp: number,
    xFunc: number, xStep: number, xFinal: number, xDestroy: number,
  ) => number;
  readonly sqlite3_create_window_function: (
    db: number, namePtr: number, nArg: number, eTextRep: number, pApp: number,
    xStep: number, xFinal: number, xValue: number, xInverse: number, xDestroy: number,
  ) => number;
  readonly sqlite3_set_authorizer: (db: number, xAuth: number, pUserData: number) => number;
  readonly sqlite3_backup_init: (destDb: number, destNamePtr: number, srcDb: number, srcNamePtr: number) => number;
  readonly sqlite3_backup_step: (backup: number, pages: number) => number;
  readonly sqlite3_backup_finish: (backup: number) => number;
  readonly sqlite3_backup_remaining: (backup: number) => number;
  readonly sqlite3_backup_pagecount: (backup: number) => number;
  readonly sqlite3session_create: (db: number, dbNamePtr: number, ppSession: number) => number;
  readonly sqlite3session_delete: (session: number) => void;
  readonly sqlite3session_attach: (session: number, tablePtr: number) => number;
  readonly sqlite3session_changeset: (session: number, pnChangeset: number, ppChangeset: number) => number;
  readonly sqlite3session_patchset: (session: number, pnPatchset: number, ppPatchset: number) => number;
  readonly sqlite3changeset_apply: (
    db: number, nChangeset: number, pChangeset: number,
    xFilter: number, xConflict: number, pCtx: number,
  ) => number;
}

function wasmVoid(exports: WebAssembly.Exports, name: string): (...args: readonly (number | bigint)[]) => void {
  const fn = exports[name];
  if (typeof fn !== "function") throw new TypeError(`Missing sqlite3.wasm export: ${name}`);
  return (...args) => { Reflect.apply(fn, undefined, args); };
}

function wasmNum(exports: WebAssembly.Exports, name: string): (...args: readonly (number | bigint)[]) => number {
  const fn = exports[name];
  if (typeof fn !== "function") throw new TypeError(`Missing sqlite3.wasm export: ${name}`);
  return (...args) => {
    const out: unknown = Reflect.apply(fn, undefined, args);
    if (typeof out !== "number") throw new TypeError(`Invalid sqlite3.wasm numeric return from ${name}`);
    return out;
  };
}

function wasmI64(exports: WebAssembly.Exports, name: string): (...args: readonly (number | bigint)[]) => bigint {
  const fn = exports[name];
  if (typeof fn !== "function") throw new TypeError(`Missing sqlite3.wasm export: ${name}`);
  return (...args) => {
    const out: unknown = Reflect.apply(fn, undefined, args);
    if (typeof out !== "bigint") throw new TypeError(`Invalid sqlite3.wasm bigint return from ${name}`);
    return out;
  };
}

function bindExports(exports: WebAssembly.Exports): SqliteWasmExports {
  const table = exports["__indirect_function_table"];
  if (!(table instanceof WebAssembly.Table)) throw new TypeError("Missing sqlite3.wasm indirect function table");
  return {
    __wasm_call_ctors: wasmVoid(exports, "__wasm_call_ctors"),
    __indirect_function_table: table,
    sqlite3_initialize: wasmNum(exports, "sqlite3_initialize"),
    sqlite3_malloc: wasmNum(exports, "sqlite3_malloc"),
    sqlite3_free: wasmVoid(exports, "sqlite3_free"),
    sqlite3_open_v2: wasmNum(exports, "sqlite3_open_v2"),
    sqlite3_close_v2: wasmNum(exports, "sqlite3_close_v2"),
    sqlite3_exec: wasmNum(exports, "sqlite3_exec"),
    sqlite3_prepare_v2: wasmNum(exports, "sqlite3_prepare_v2"),
    sqlite3_step: wasmNum(exports, "sqlite3_step"),
    sqlite3_reset: wasmNum(exports, "sqlite3_reset"),
    sqlite3_finalize: wasmNum(exports, "sqlite3_finalize"),
    sqlite3_clear_bindings: wasmNum(exports, "sqlite3_clear_bindings"),
    sqlite3_sql: wasmNum(exports, "sqlite3_sql"),
    sqlite3_expanded_sql: wasmNum(exports, "sqlite3_expanded_sql"),
    sqlite3_changes64: wasmI64(exports, "sqlite3_changes64"),
    sqlite3_last_insert_rowid: wasmI64(exports, "sqlite3_last_insert_rowid"),
    sqlite3_get_autocommit: wasmNum(exports, "sqlite3_get_autocommit"),
    sqlite3_busy_timeout: wasmNum(exports, "sqlite3_busy_timeout"),
    sqlite3_db_filename: wasmNum(exports, "sqlite3_db_filename"),
    sqlite3__wasm_db_config_ip: wasmNum(exports, "sqlite3__wasm_db_config_ip"),
    sqlite3_errcode: wasmNum(exports, "sqlite3_errcode"),
    sqlite3_extended_errcode: wasmNum(exports, "sqlite3_extended_errcode"),
    sqlite3_errmsg: wasmNum(exports, "sqlite3_errmsg"),
    sqlite3_errstr: wasmNum(exports, "sqlite3_errstr"),
    sqlite3_bind_parameter_count: wasmNum(exports, "sqlite3_bind_parameter_count"),
    sqlite3_bind_parameter_name: wasmNum(exports, "sqlite3_bind_parameter_name"),
    sqlite3_bind_parameter_index: wasmNum(exports, "sqlite3_bind_parameter_index"),
    sqlite3_bind_null: wasmNum(exports, "sqlite3_bind_null"),
    sqlite3_bind_int: wasmNum(exports, "sqlite3_bind_int"),
    sqlite3_bind_int64: wasmNum(exports, "sqlite3_bind_int64"),
    sqlite3_bind_double: wasmNum(exports, "sqlite3_bind_double"),
    sqlite3_bind_text: wasmNum(exports, "sqlite3_bind_text"),
    sqlite3_bind_blob: wasmNum(exports, "sqlite3_bind_blob"),
    sqlite3_column_count: wasmNum(exports, "sqlite3_column_count"),
    sqlite3_column_type: wasmNum(exports, "sqlite3_column_type"),
    sqlite3_column_name: wasmNum(exports, "sqlite3_column_name"),
    sqlite3_column_database_name: wasmNum(exports, "sqlite3_column_database_name"),
    sqlite3_column_table_name: wasmNum(exports, "sqlite3_column_table_name"),
    sqlite3_column_origin_name: wasmNum(exports, "sqlite3_column_origin_name"),
    sqlite3_column_decltype: wasmNum(exports, "sqlite3_column_decltype"),
    sqlite3_column_int64: wasmI64(exports, "sqlite3_column_int64"),
    sqlite3_column_double: wasmNum(exports, "sqlite3_column_double"),
    sqlite3_column_text: wasmNum(exports, "sqlite3_column_text"),
    sqlite3_column_blob: wasmNum(exports, "sqlite3_column_blob"),
    sqlite3_column_bytes: wasmNum(exports, "sqlite3_column_bytes"),
    sqlite3_value_type: wasmNum(exports, "sqlite3_value_type"),
    sqlite3_value_int64: wasmI64(exports, "sqlite3_value_int64"),
    sqlite3_value_double: wasmNum(exports, "sqlite3_value_double"),
    sqlite3_value_text: wasmNum(exports, "sqlite3_value_text"),
    sqlite3_value_blob: wasmNum(exports, "sqlite3_value_blob"),
    sqlite3_value_bytes: wasmNum(exports, "sqlite3_value_bytes"),
    sqlite3_result_null: wasmVoid(exports, "sqlite3_result_null"),
    sqlite3_result_int: wasmVoid(exports, "sqlite3_result_int"),
    sqlite3_result_int64: wasmVoid(exports, "sqlite3_result_int64"),
    sqlite3_result_double: wasmVoid(exports, "sqlite3_result_double"),
    sqlite3_result_text: wasmVoid(exports, "sqlite3_result_text"),
    sqlite3_result_blob: wasmVoid(exports, "sqlite3_result_blob"),
    sqlite3_result_error: wasmVoid(exports, "sqlite3_result_error"),
    sqlite3_aggregate_context: wasmNum(exports, "sqlite3_aggregate_context"),
    sqlite3_create_function_v2: wasmNum(exports, "sqlite3_create_function_v2"),
    sqlite3_create_window_function: wasmNum(exports, "sqlite3_create_window_function"),
    sqlite3_set_authorizer: wasmNum(exports, "sqlite3_set_authorizer"),
    sqlite3_backup_init: wasmNum(exports, "sqlite3_backup_init"),
    sqlite3_backup_step: wasmNum(exports, "sqlite3_backup_step"),
    sqlite3_backup_finish: wasmNum(exports, "sqlite3_backup_finish"),
    sqlite3_backup_remaining: wasmNum(exports, "sqlite3_backup_remaining"),
    sqlite3_backup_pagecount: wasmNum(exports, "sqlite3_backup_pagecount"),
    sqlite3session_create: wasmNum(exports, "sqlite3session_create"),
    sqlite3session_delete: wasmVoid(exports, "sqlite3session_delete"),
    sqlite3session_attach: wasmNum(exports, "sqlite3session_attach"),
    sqlite3session_changeset: wasmNum(exports, "sqlite3session_changeset"),
    sqlite3session_patchset: wasmNum(exports, "sqlite3session_patchset"),
    sqlite3changeset_apply: wasmNum(exports, "sqlite3changeset_apply"),
  };
}

/** Builds a minimal 1-function Wasm wrapper importing a JS callback so it can enter `__indirect_function_table`. */
function wrapJsAsWasmFunc(paramCount: number, hasI32Return: boolean, fn: WebAssembly.ImportValue): WebAssembly.ExportValue {
  const i32 = 0x7f;
  const params = new Array<number>(paramCount).fill(i32);
  const results = hasI32Return ? [i32] : [];
  const typeSection = [1, 0x60, params.length, ...params, results.length, ...results];
  const importSection = [1, 1, 0x65, 1, 0x66, 0x00, 0x00]; // import "e"."f" func type 0
  const exportSection = [1, 1, 0x66, 0x00, 0x00]; // export "f" func 0
  const bytes = Uint8Array.from([
    0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00,
    1, typeSection.length, ...typeSection,
    2, importSection.length, ...importSection,
    7, exportSection.length, ...exportSection,
  ]);
  const instance = new WebAssembly.Instance(new WebAssembly.Module(bytes), { e: { f: fn } });
  const exported = instance.exports["f"];
  if (typeof exported !== "function") throw new TypeError("Failed to construct Wasm callback wrapper");
  return exported;
}

export interface SqliteError extends Error {
  readonly code: "ERR_SQLITE_ERROR";
  readonly errcode: number;
  readonly errstr: string;
}

/** Synchronous, zero-glue C-API wrapper over `@sqlite.org/sqlite-wasm`'s `sqlite3.wasm`. */
export class SqliteWasmRuntime {
  readonly api: SqliteWasmExports;
  readonly #memory: WebAssembly.Memory;
  readonly #closeVfs: () => void;
  readonly #encoder = new TextEncoder();
  readonly #decoder = new TextDecoder();
  readonly #freeTableSlots: number[] = [];

  constructor(module: WebAssembly.Module, host: SqliteFileHost) {
    const vfs = createSqliteImports(host);
    this.#memory = vfs.memory;
    this.#closeVfs = () => { vfs.closeAll(); };
    const instance = new WebAssembly.Instance(module, vfs.imports);
    this.api = bindExports(instance.exports);
    this.api.__wasm_call_ctors();
    const rc = this.api.sqlite3_initialize();
    if (rc !== SQLITE_OK) throw this.errorFromCode(rc, "sqlite3_initialize failed");
  }

  u8(): Uint8Array { return new Uint8Array(this.#memory.buffer); }
  view(): DataView { return new DataView(this.#memory.buffer); }

  alloc(bytes: number): number {
    const size = Math.max(1, bytes);
    const ptr = this.api.sqlite3_malloc(size);
    if (ptr === 0) throw new RangeError("SQLite out of memory");
    return ptr;
  }

  free(ptr: number): void {
    if (ptr !== 0) this.api.sqlite3_free(ptr);
  }

  allocCString(value: string): { readonly ptr: number; readonly byteLength: number } {
    const encoded = this.#encoder.encode(value);
    const ptr = this.alloc(encoded.byteLength + 1);
    const mem = this.u8();
    if (encoded.byteLength !== 0) mem.set(encoded, ptr);
    mem[ptr + encoded.byteLength] = 0;
    return { ptr, byteLength: encoded.byteLength };
  }

  allocBytes(bytes: Uint8Array): number {
    const ptr = this.alloc(bytes.byteLength);
    if (bytes.byteLength !== 0) this.u8().set(bytes, ptr);
    return ptr;
  }

  readCString(ptr: number): string | null {
    if (ptr === 0) return null;
    const mem = this.u8();
    let end = ptr;
    while (end < mem.length && mem[end] !== 0) end++;
    return this.#decoder.decode(mem.subarray(ptr, end));
  }

  readUtf8(ptr: number, len: number): string {
    if (ptr === 0 || len === 0) return "";
    return this.#decoder.decode(this.u8().subarray(ptr, ptr + len));
  }

  readBytes(ptr: number, len: number): Uint8Array {
    if (ptr === 0 || len === 0) return new Uint8Array(0);
    return this.u8().slice(ptr, ptr + len);
  }

  getU32(ptr: number): number { return this.view().getUint32(ptr, true); }
  setU32(ptr: number, value: number): void { this.view().setUint32(ptr, value >>> 0, true); }
  getI32(ptr: number): number { return this.view().getInt32(ptr, true); }
  setI32(ptr: number, value: number): void { this.view().setInt32(ptr, value | 0, true); }

  registerCallback(paramCount: number, hasI32Return: boolean, fn: WebAssembly.ImportValue): number {
    const wrapped = wrapJsAsWasmFunc(paramCount, hasI32Return, fn);
    const table = this.api.__indirect_function_table;
    const reused = this.#freeTableSlots.pop();
    if (reused !== undefined) {
      table.set(reused, wrapped);
      return reused;
    }
    const index = table.length;
    table.grow(1);
    table.set(index, wrapped);
    return index;
  }

  releaseCallback(slot: number): void {
    if (slot <= 0) return;
    this.api.__indirect_function_table.set(slot, null);
    this.#freeTableSlots.push(slot);
  }

  errorFromDb(db: number, fallbackCode = SQLITE_ERROR): SqliteError {
    const errcode = db !== 0 ? this.api.sqlite3_extended_errcode(db) : fallbackCode;
    const errstr = this.readCString(this.api.sqlite3_errstr(errcode)) ?? "SQLite error";
    const message = (db !== 0 ? this.readCString(this.api.sqlite3_errmsg(db)) : null) ?? errstr;
    return Object.assign(new Error(message), { code: "ERR_SQLITE_ERROR" as const, errcode, errstr });
  }

  errorFromCode(code: number, message?: string): SqliteError {
    const errstr = this.readCString(this.api.sqlite3_errstr(code)) ?? "SQLite error";
    return Object.assign(new Error(message ?? errstr), { code: "ERR_SQLITE_ERROR" as const, errcode: code, errstr });
  }

  readSqlValue(valPtr: number, useBigInt: boolean): unknown {
    const kind = this.api.sqlite3_value_type(valPtr);
    switch (kind) {
      case SQLITE_NULL: return null;
      case SQLITE_INTEGER: {
        const value = this.api.sqlite3_value_int64(valPtr);
        if (useBigInt) return value;
        if (value < BigInt(Number.MIN_SAFE_INTEGER) || value > BigInt(Number.MAX_SAFE_INTEGER)) {
          throw Object.assign(
            new RangeError(`Value is too large to be represented as a JavaScript number: ${String(value)}`),
            { code: "ERR_OUT_OF_RANGE" },
          );
        }
        return Number(value);
      }
      case SQLITE_FLOAT: return this.api.sqlite3_value_double(valPtr);
      case SQLITE_TEXT: {
        const len = this.api.sqlite3_value_bytes(valPtr);
        return this.readUtf8(this.api.sqlite3_value_text(valPtr), len);
      }
      case SQLITE_BLOB: {
        const len = this.api.sqlite3_value_bytes(valPtr);
        return this.readBytes(this.api.sqlite3_value_blob(valPtr), len);
      }
      default: return null;
    }
  }

  setSqlResult(ctxPtr: number, value: unknown): void {
    if (value === null || value === undefined) {
      this.api.sqlite3_result_null(ctxPtr);
      return;
    }
    if (typeof value === "number") {
      if (Number.isInteger(value) && value >= -0x8000_0000 && value <= 0x7fff_ffff) {
        this.api.sqlite3_result_int(ctxPtr, value);
      } else {
        this.api.sqlite3_result_double(ctxPtr, value);
      }
      return;
    }
    if (typeof value === "bigint") {
      if (value < -0x8000_0000_0000_0000n || value > 0x7fff_ffff_ffff_ffffn) {
        throw Object.assign(new RangeError("BigInt value is out of 64-bit signed integer range"), { code: "ERR_OUT_OF_RANGE" });
      }
      this.api.sqlite3_result_int64(ctxPtr, value);
      return;
    }
    if (typeof value === "string") {
      const encoded = this.allocCString(value);
      try {
        this.api.sqlite3_result_text(ctxPtr, encoded.ptr, encoded.byteLength, SQLITE_TRANSIENT);
      } finally {
        this.free(encoded.ptr);
      }
      return;
    }
    if (ArrayBuffer.isView(value)) {
      const bytes = new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
      const ptr = this.allocBytes(bytes);
      try {
        this.api.sqlite3_result_blob(ctxPtr, ptr, bytes.byteLength, SQLITE_TRANSIENT);
      } finally {
        this.free(ptr);
      }
      return;
    }
    throw Object.assign(new TypeError("Returned value cannot be converted to a SQLite value"), { code: "ERR_INVALID_ARG_TYPE" });
  }

  setSqlError(ctxPtr: number, error: unknown): void {
    const message = error instanceof Error ? error.message : String(error);
    const encoded = this.allocCString(message);
    try {
      this.api.sqlite3_result_error(ctxPtr, encoded.ptr, encoded.byteLength);
    } finally {
      this.free(encoded.ptr);
    }
  }

  dispose(): void {
    this.#closeVfs();
  }
}
