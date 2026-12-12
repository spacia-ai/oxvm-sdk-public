import { unavailableNodeApi } from "./node-capability.js";
import { named, validateBoolean, validateFunction, validateNumber, validateString } from "./node-util-validators.ts";
import { createStatementSyncClass, type StatementHandle, type StatementOwner, type StatementSyncInstance } from "./node-sqlite-statement.ts";
import type { SqliteFileHost } from "./sqlite-vfs.ts";
import {
  SQLITE_DBCONFIG_DEFENSIVE,
  SQLITE_DBCONFIG_DQS_DDL,
  SQLITE_DBCONFIG_DQS_DML,
  SQLITE_DETERMINISTIC,
  SQLITE_DIRECTONLY,
  SQLITE_DONE,
  SQLITE_OK,
  SQLITE_OPEN_CREATE,
  SQLITE_OPEN_READONLY,
  SQLITE_OPEN_READWRITE,
  SQLITE_OPEN_URI,
  SQLITE_UTF8,
  SqliteWasmRuntime,
} from "./sqlite-wasm.ts";

function coded<Failure extends Error>(error: Failure, code: string): Failure { return Object.assign(error, { code }); }
/** Node lets no program construct a statement or a session: a database hands them out. */
function illegalConstructor(name: string) {
  return named(function (): never { throw coded(new Error("Illegal constructor"), "ERR_ILLEGAL_CONSTRUCTOR"); }, name);
}

const SQLITE_CONSTANTS = {
  SQLITE_CHANGESET_OMIT: 0, SQLITE_CHANGESET_REPLACE: 1, SQLITE_CHANGESET_ABORT: 2, SQLITE_CHANGESET_DATA: 1, SQLITE_CHANGESET_NOTFOUND: 2,
  SQLITE_CHANGESET_CONFLICT: 3, SQLITE_CHANGESET_CONSTRAINT: 4, SQLITE_CHANGESET_FOREIGN_KEY: 5, SQLITE_OK: 0, SQLITE_DENY: 1, SQLITE_IGNORE: 2,
  SQLITE_CREATE_INDEX: 1, SQLITE_CREATE_TABLE: 2, SQLITE_CREATE_TEMP_INDEX: 3, SQLITE_CREATE_TEMP_TABLE: 4, SQLITE_CREATE_TEMP_TRIGGER: 5,
  SQLITE_CREATE_TEMP_VIEW: 6, SQLITE_CREATE_TRIGGER: 7, SQLITE_CREATE_VIEW: 8, SQLITE_DELETE: 9, SQLITE_DROP_INDEX: 10, SQLITE_DROP_TABLE: 11,
  SQLITE_DROP_TEMP_INDEX: 12, SQLITE_DROP_TEMP_TABLE: 13, SQLITE_DROP_TEMP_TRIGGER: 14, SQLITE_DROP_TEMP_VIEW: 15, SQLITE_DROP_TRIGGER: 16,
  SQLITE_DROP_VIEW: 17, SQLITE_INSERT: 18, SQLITE_PRAGMA: 19, SQLITE_READ: 20, SQLITE_SELECT: 21, SQLITE_TRANSACTION: 22, SQLITE_UPDATE: 23,
  SQLITE_ATTACH: 24, SQLITE_DETACH: 25, SQLITE_ALTER_TABLE: 26, SQLITE_REINDEX: 27, SQLITE_ANALYZE: 28, SQLITE_CREATE_VTABLE: 29,
  SQLITE_DROP_VTABLE: 30, SQLITE_FUNCTION: 31, SQLITE_SAVEPOINT: 32, SQLITE_COPY: 0, SQLITE_RECURSIVE: 33,
};

/** Importing the constructor grants no database capability. SQLite execution
 * remains outside the qualified browser API contract when no Wasm runtime is attached. */
function RefusedDatabaseSync(): never { return unavailableNodeApi("sqlite.DatabaseSync"); }
named(RefusedDatabaseSync, "DatabaseSync");

/** No database can be opened, so there is none to back up; the call is refused like the constructor. */
function refusedBackup(...args: unknown[]): never {
  // Node's own first check, before any database is touched.
  if (typeof args[0] !== "object" || args[0] === null) throw coded(new TypeError("The \"sourceDb\" argument must be an object."), "ERR_INVALID_ARG_TYPE");
  return unavailableNodeApi("sqlite.backup");
}
Object.defineProperty(refusedBackup, "length", { value: 2, configurable: true });
named(refusedBackup, "backup");

/** `node:sqlite` refusal stub when no SQLite Wasm module is provided to the process. */
export const nodeSqlite = {
  DatabaseSync: RefusedDatabaseSync,
  StatementSync: illegalConstructor("StatementSync"),
  Session: illegalConstructor("Session"),
  constants: { ...SQLITE_CONSTANTS },
  backup: refusedBackup,
};

export interface SqliteRuntimePorts {
  readonly module: WebAssembly.Module;
  readonly host: SqliteFileHost;
}

const SESSION_CONSTRUCT = Symbol("oxidevm.sqlite.session.construct");
const DB_HANDLE_ACCESS = Symbol("oxidevm.sqlite.db.access");

interface DatabaseOptions {
  readonly open: boolean;
  readonly readOnly: boolean;
  readonly enableForeignKeyConstraints: boolean;
  readonly enableDoubleQuotedStringLiterals: boolean;
  readonly allowExtension: boolean;
  readonly timeout: number;
  readonly readBigInts: boolean;
  readonly returnArrays: boolean;
  readonly allowBareNamedParameters: boolean;
  readonly allowUnknownNamedParameters: boolean;
  readonly defensive: boolean;
}

function parseLocation(input: unknown): string {
  if (typeof input === "string") return input;
  if (input instanceof URL) {
    if (input.protocol !== "file:") throw coded(new TypeError("The URL must be of scheme file"), "ERR_INVALID_URL_SCHEME");
    return decodeURIComponent(input.pathname);
  }
  if (ArrayBuffer.isView(input)) {
    return new TextDecoder().decode(new Uint8Array(input.buffer, input.byteOffset, input.byteLength));
  }
  throw coded(new TypeError("The \"location\" argument must be of type string, Buffer, or URL."), "ERR_INVALID_ARG_TYPE");
}

function parseDatabaseOptions(value: unknown): DatabaseOptions {
  const defaults: DatabaseOptions = {
    open: true,
    readOnly: false,
    enableForeignKeyConstraints: true,
    enableDoubleQuotedStringLiterals: false,
    allowExtension: false,
    timeout: 0,
    readBigInts: false,
    returnArrays: false,
    allowBareNamedParameters: true,
    allowUnknownNamedParameters: false,
    defensive: true,
  };
  if (value === undefined) return defaults;
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw coded(new TypeError("The \"options\" argument must be an object."), "ERR_INVALID_ARG_TYPE");
  }
  const readBool = (key: string, fallback: boolean): boolean => {
    const raw: unknown = Reflect.get(value, key);
    if (raw === undefined) return fallback;
    validateBoolean(raw, `options.${key}`);
    return raw;
  };
  let timeout = 0;
  const rawTimeout: unknown = Reflect.get(value, "timeout");
  if (rawTimeout !== undefined) {
    validateNumber(rawTimeout, "options.timeout");
    if (!Number.isInteger(rawTimeout) || rawTimeout < 0 || rawTimeout > 0x7fff_ffff) {
      throw coded(new RangeError("options.timeout must be an integer between 0 and 2147483647"), "ERR_OUT_OF_RANGE");
    }
    timeout = rawTimeout;
  }
  return {
    open: readBool("open", true),
    readOnly: readBool("readOnly", false),
    enableForeignKeyConstraints: readBool("enableForeignKeyConstraints", true),
    enableDoubleQuotedStringLiterals: readBool("enableDoubleQuotedStringLiterals", false),
    allowExtension: readBool("allowExtension", false),
    timeout,
    readBigInts: readBool("readBigInts", false),
    returnArrays: readBool("returnArrays", false),
    allowBareNamedParameters: readBool("allowBareNamedParameters", true),
    allowUnknownNamedParameters: readBool("allowUnknownNamedParameters", false),
    defensive: readBool("defensive", true),
  };
}

function parseFunctionFlags(options: unknown): { readonly flags: number; readonly varargs: boolean; readonly useBigIntArguments: boolean } {
  if (options === undefined) return { flags: SQLITE_UTF8, varargs: false, useBigIntArguments: false };
  if (typeof options !== "object" || options === null) {
    throw coded(new TypeError("The \"options\" argument must be an object."), "ERR_INVALID_ARG_TYPE");
  }
  let flags = SQLITE_UTF8;
  const deterministic: unknown = Reflect.get(options, "deterministic");
  if (deterministic !== undefined) { validateBoolean(deterministic, "options.deterministic"); if (deterministic) flags |= SQLITE_DETERMINISTIC; }
  const directOnly: unknown = Reflect.get(options, "directOnly");
  if (directOnly !== undefined) { validateBoolean(directOnly, "options.directOnly"); if (directOnly) flags |= SQLITE_DIRECTONLY; }
  const varargs: unknown = Reflect.get(options, "varargs");
  if (varargs !== undefined) validateBoolean(varargs, "options.varargs");
  const useBigIntArguments: unknown = Reflect.get(options, "useBigIntArguments");
  if (useBigIntArguments !== undefined) validateBoolean(useBigIntArguments, "options.useBigIntArguments");
  return { flags, varargs: varargs === true, useBigIntArguments: useBigIntArguments === true };
}

export interface SqliteSessionInstance {
  changeset(): Uint8Array;
  patchset(): Uint8Array;
  close(): void;
  [Symbol.dispose](): void;
}

export interface SqliteTagStoreInstance {
  readonly size: number;
  clear(): void;
  get(strings: TemplateStringsArray, ...values: unknown[]): unknown;
  all(strings: TemplateStringsArray, ...values: unknown[]): unknown[];
  run(strings: TemplateStringsArray, ...values: unknown[]): ReturnType<StatementSyncInstance["run"]>;
  iterate(strings: TemplateStringsArray, ...values: unknown[]): IterableIterator<unknown>;
}

export interface SqliteDatabaseSyncInstance {
  readonly isOpen: boolean;
  readonly isTransaction: boolean;
  open(): void;
  close(): void;
  [Symbol.dispose](): void;
  location(dbName?: unknown): string | null;
  exec(sql: unknown): void;
  prepare(sql: unknown): StatementSyncInstance;
  enableDefensive(active: unknown): void;
  enableLoadExtension(allow: unknown): void;
  loadExtension(path: unknown): never;
  createTagStore(maxSize?: unknown): SqliteTagStoreInstance;
  function(name: unknown, optionsOrFn: unknown, maybeFn?: unknown): void;
  aggregate(name: unknown, options: unknown): void;
  setAuthorizer(callback: unknown): void;
  createSession(options?: unknown): SqliteSessionInstance;
  applyChangeset(changeset: unknown, options?: unknown): boolean;
}

export interface NodeSqliteModule {
  readonly DatabaseSync: new (location: unknown, options?: unknown) => SqliteDatabaseSyncInstance;
  readonly StatementSync: new (...args: unknown[]) => StatementSyncInstance;
  readonly Session: new (...args: unknown[]) => SqliteSessionInstance;
  readonly constants: typeof SQLITE_CONSTANTS;
  backup(sourceDb: unknown, path: unknown, options?: unknown): Promise<number>;
}

/**
 * Full fast-path `node:sqlite` implementation backed by `@sqlite.org/sqlite-wasm` (`Apache-2.0`)
 * over the VM's real Linux VFS (`SqliteFileHost`). Lazily instantiates `sqlite3.wasm` on the first
 * database open so processes that never use SQLite pay zero instantiation overhead.
 */
export function createNodeSqlite(ports: SqliteRuntimePorts): NodeSqliteModule {
  let runtimeCache: SqliteWasmRuntime | undefined;
  const getRuntime = (): SqliteWasmRuntime => (runtimeCache ??= new SqliteWasmRuntime(ports.module, ports.host));
  const statements = createStatementSyncClass();
  const StatementSync = statements.StatementSync;

  interface SessionConstructPayload {
    readonly token: typeof SESSION_CONSTRUCT;
    readonly runtime: SqliteWasmRuntime;
    readonly db: DatabaseSync;
    readonly ptr: number;
  }
  const isSessionPayload = (value: unknown): value is SessionConstructPayload =>
    typeof value === "object" && value !== null && Reflect.get(value, "token") === SESSION_CONSTRUCT;

  class Session implements SqliteSessionInstance {
    readonly #runtime: SqliteWasmRuntime;
    readonly #db: DatabaseSync;
    #ptr: number;

    constructor(...args: unknown[]) {
      const payload = args[0];
      if (!isSessionPayload(payload)) {
        throw coded(new Error("Illegal constructor"), "ERR_ILLEGAL_CONSTRUCTOR");
      }
      this.#runtime = payload.runtime;
      this.#db = payload.db;
      this.#ptr = payload.ptr;
    }

    #requireOpen(): number {
      if (this.#ptr === 0 || !this.#db.isOpen) throw coded(new Error("session is not open"), "ERR_INVALID_STATE");
      return this.#ptr;
    }

    #exportSet(kind: "changeset" | "patchset"): Uint8Array {
      const session = this.#requireOpen();
      const rt = this.#runtime;
      const outLenPtr = rt.alloc(4);
      const outBufPtr = rt.alloc(4);
      try {
        rt.setI32(outLenPtr, 0);
        rt.setU32(outBufPtr, 0);
        const rc = kind === "changeset"
          ? rt.api.sqlite3session_changeset(session, outLenPtr, outBufPtr)
          : rt.api.sqlite3session_patchset(session, outLenPtr, outBufPtr);
        if (rc !== SQLITE_OK) throw rt.errorFromCode(rc);
        const len = rt.getI32(outLenPtr);
        const dataPtr = rt.getU32(outBufPtr);
        try {
          return rt.readBytes(dataPtr, len);
        } finally {
          rt.free(dataPtr);
        }
      } finally {
        rt.free(outLenPtr);
        rt.free(outBufPtr);
      }
    }

    changeset(): Uint8Array { return this.#exportSet("changeset"); }
    patchset(): Uint8Array { return this.#exportSet("patchset"); }

    close(): void {
      if (this.#ptr === 0) return;
      const ptr = this.#ptr;
      this.#ptr = 0;
      this.#runtime.api.sqlite3session_delete(ptr);
    }

    [Symbol.dispose](): void { this.close(); }
  }
  Object.defineProperty(Session, "length", { value: 0, configurable: true });
  named(Session, "Session");

  class SQLTagStore {
    readonly #db: DatabaseSync;
    readonly #capacity: number;
    readonly #cache = new Map<string, StatementSyncInstance>();

    constructor(db: DatabaseSync, capacity: number) {
      this.#db = db;
      this.#capacity = capacity;
    }

    get size(): number { return this.#cache.size; }
    clear(): void { this.#cache.clear(); }

    #prepareTemplate(strings: TemplateStringsArray): StatementSyncInstance {
      if (!Array.isArray(strings)) {
        throw coded(new TypeError("Tagged template literal expected"), "ERR_INVALID_ARG_TYPE");
      }
      const sql = strings.join("?");
      const cached = this.#cache.get(sql);
      if (cached !== undefined) {
        this.#cache.delete(sql);
        this.#cache.set(sql, cached);
        return cached;
      }
      const stmt = this.#db.prepare(sql);
      if (this.#capacity > 0) {
        if (this.#cache.size >= this.#capacity) {
          const oldest = this.#cache.keys().next().value;
          if (oldest !== undefined) this.#cache.delete(oldest);
        }
        this.#cache.set(sql, stmt);
      }
      return stmt;
    }

    get(strings: TemplateStringsArray, ...values: unknown[]): unknown { return this.#prepareTemplate(strings).get(...values); }
    all(strings: TemplateStringsArray, ...values: unknown[]): unknown[] { return this.#prepareTemplate(strings).all(...values); }
    run(strings: TemplateStringsArray, ...values: unknown[]) { return this.#prepareTemplate(strings).run(...values); }
    iterate(strings: TemplateStringsArray, ...values: unknown[]) { return this.#prepareTemplate(strings).iterate(...values); }
  }

  class DatabaseSync {
    readonly #location: string;
    readonly #options: DatabaseOptions;
    readonly #statements = new Set<StatementHandle>();
    readonly #sessions = new Set<Session>();
    readonly #callbackSlots = new Set<number>();
    #authorizerSlot = 0;
    #allowExtension: boolean;
    #db = 0;

    constructor(location: unknown, options?: unknown) {
      this.#location = parseLocation(location);
      this.#options = parseDatabaseOptions(options);
      this.#allowExtension = this.#options.allowExtension;
      if (this.#options.open) this.open();
    }

    get isOpen(): boolean { return this.#db !== 0; }
    get isTransaction(): boolean {
      if (this.#db === 0) return false;
      return getRuntime().api.sqlite3_get_autocommit(this.#db) === 0;
    }

    #requireOpen(): number {
      if (this.#db === 0) throw coded(new Error("database is not open"), "ERR_INVALID_STATE");
      return this.#db;
    }

    [DB_HANDLE_ACCESS](): { readonly runtime: SqliteWasmRuntime; readonly handle: number } {
      return { runtime: getRuntime(), handle: this.#requireOpen() };
    }

    open(): void {
      if (this.#db !== 0) throw coded(new Error("database is already open"), "ERR_INVALID_STATE");
      const rt = getRuntime();
      const flags = (this.#options.readOnly ? SQLITE_OPEN_READONLY : (SQLITE_OPEN_READWRITE | SQLITE_OPEN_CREATE)) | SQLITE_OPEN_URI;
      const name = rt.allocCString(this.#location);
      const ppDb = rt.alloc(4);
      try {
        rt.setU32(ppDb, 0);
        const rc = rt.api.sqlite3_open_v2(name.ptr, ppDb, flags, 0);
        const handle = rt.getU32(ppDb);
        if (rc !== SQLITE_OK) {
          const error = handle !== 0 ? rt.errorFromDb(handle, rc) : rt.errorFromCode(rc);
          if (handle !== 0) rt.api.sqlite3_close_v2(handle);
          throw error;
        }
        this.#db = handle;
      } finally {
        rt.free(name.ptr);
        rt.free(ppDb);
      }

      if (this.#options.timeout > 0) rt.api.sqlite3_busy_timeout(this.#db, this.#options.timeout);
      rt.api.sqlite3__wasm_db_config_ip(this.#db, SQLITE_DBCONFIG_DEFENSIVE, this.#options.defensive ? 1 : 0, 0);
      const dqs = this.#options.enableDoubleQuotedStringLiterals ? 1 : 0;
      rt.api.sqlite3__wasm_db_config_ip(this.#db, SQLITE_DBCONFIG_DQS_DDL, dqs, 0);
      rt.api.sqlite3__wasm_db_config_ip(this.#db, SQLITE_DBCONFIG_DQS_DML, dqs, 0);
      if (this.#options.enableForeignKeyConstraints) this.exec("PRAGMA foreign_keys = ON;");
    }

    close(): void {
      const handle = this.#requireOpen();
      const rt = getRuntime();
      for (const session of [...this.#sessions]) session.close();
      this.#sessions.clear();
      for (const stmt of [...this.#statements]) stmt.finalize();
      this.#statements.clear();
      if (this.#authorizerSlot !== 0) {
        rt.api.sqlite3_set_authorizer(handle, 0, 0);
        rt.releaseCallback(this.#authorizerSlot);
        this.#authorizerSlot = 0;
      }
      const rc = rt.api.sqlite3_close_v2(handle);
      this.#db = 0;
      for (const slot of this.#callbackSlots) rt.releaseCallback(slot);
      this.#callbackSlots.clear();
      if (rc !== SQLITE_OK) throw rt.errorFromCode(rc);
    }

    [Symbol.dispose](): void {
      if (this.#db !== 0) this.close();
    }

    location(dbName: unknown = "main"): string | null {
      const handle = this.#requireOpen();
      validateString(dbName, "dbName");
      const rt = getRuntime();
      const name = rt.allocCString(dbName);
      try {
        const result = rt.readCString(rt.api.sqlite3_db_filename(handle, name.ptr));
        return result === null || result === "" ? null : result;
      } finally {
        rt.free(name.ptr);
      }
    }

    exec(sql: unknown): void {
      const handle = this.#requireOpen();
      validateString(sql, "sql");
      const rt = getRuntime();
      const encoded = rt.allocCString(sql);
      const errOut = rt.alloc(4);
      try {
        rt.setU32(errOut, 0);
        const rc = rt.api.sqlite3_exec(handle, encoded.ptr, 0, 0, errOut);
        const errPtr = rt.getU32(errOut);
        if (errPtr !== 0) rt.free(errPtr);
        if (rc !== SQLITE_OK) throw rt.errorFromDb(handle, rc);
      } finally {
        rt.free(encoded.ptr);
        rt.free(errOut);
      }
    }

    prepare(sql: unknown): StatementSyncInstance {
      const handle = this.#requireOpen();
      validateString(sql, "sql");
      const rt = getRuntime();
      const encoded = rt.allocCString(sql);
      const ppStmt = rt.alloc(4);
      try {
        rt.setU32(ppStmt, 0);
        const rc = rt.api.sqlite3_prepare_v2(handle, encoded.ptr, encoded.byteLength + 1, ppStmt, 0);
        if (rc !== SQLITE_OK) throw rt.errorFromDb(handle, rc);
        const stmtPtr = rt.getU32(ppStmt);
        if (stmtPtr === 0) throw rt.errorFromCode(1, "SQL statement is empty");
        const owner: StatementOwner = {
          runtime: rt,
          dbHandle: handle,
          isOpen: true,
          throwIfClosed: () => { this.#requireOpen(); },
          trackStatement: stmt => { this.#statements.add(stmt); },
          untrackStatement: stmt => { this.#statements.delete(stmt); },
        };
        Object.defineProperty(owner, "isOpen", { get: () => this.#db !== 0 });
        return statements.create(owner, stmtPtr, {
          readBigInts: this.#options.readBigInts,
          returnArrays: this.#options.returnArrays,
          allowBareNamedParameters: this.#options.allowBareNamedParameters,
          allowUnknownNamedParameters: this.#options.allowUnknownNamedParameters,
        });
      } finally {
        rt.free(encoded.ptr);
        rt.free(ppStmt);
      }
    }

    enableDefensive(active: unknown): void {
      const handle = this.#requireOpen();
      validateBoolean(active, "active");
      const rc = getRuntime().api.sqlite3__wasm_db_config_ip(handle, SQLITE_DBCONFIG_DEFENSIVE, active ? 1 : 0, 0);
      if (rc !== SQLITE_OK) throw getRuntime().errorFromDb(handle, rc);
    }

    enableLoadExtension(allow: unknown): void {
      this.#requireOpen();
      validateBoolean(allow, "allow");
      this.#allowExtension = allow;
    }

    loadExtension(path: unknown): never {
      this.#requireOpen();
      validateString(path, "path");
      if (!this.#allowExtension) {
        throw coded(new Error("Cannot load SQLite extensions when allowExtension is not enabled"), "ERR_INVALID_STATE");
      }
      return unavailableNodeApi("sqlite.DatabaseSync.loadExtension");
    }

    createTagStore(maxSize: unknown = 1000): SQLTagStore {
      this.#requireOpen();
      validateNumber(maxSize, "maxSize");
      if (!Number.isInteger(maxSize) || maxSize < 0) {
        throw coded(new RangeError("maxSize must be a non-negative integer"), "ERR_OUT_OF_RANGE");
      }
      return new SQLTagStore(this, maxSize);
    }

    function(name: unknown, optionsOrFn: unknown, maybeFn?: unknown): void {
      const handle = this.#requireOpen();
      validateString(name, "name");
      const hasOptions = maybeFn !== undefined;
      const fn = hasOptions ? maybeFn : optionsOrFn;
      const options = hasOptions ? optionsOrFn : undefined;
      validateFunction(fn, "function");
      const { flags, varargs, useBigIntArguments } = parseFunctionFlags(options);
      const rt = getRuntime();
      const nArg = varargs ? -1 : fn.length;
      const slot = rt.registerCallback(3, false, (ctx: number, argc: number, argv: number) => {
        try {
          const args = new Array<unknown>(argc);
          for (let i = 0; i < argc; i++) {
            const valPtr = rt.getU32(argv + i * 4);
            args[i] = rt.readSqlValue(valPtr, useBigIntArguments);
          }
          const result: unknown = Reflect.apply(fn, undefined, args);
          rt.setSqlResult(ctx, result);
        } catch (error) {
          rt.setSqlError(ctx, error);
        }
      });
      this.#callbackSlots.add(slot);
      const encodedName = rt.allocCString(name);
      try {
        const rc = rt.api.sqlite3_create_function_v2(handle, encodedName.ptr, nArg, flags, 0, slot, 0, 0, 0);
        if (rc !== SQLITE_OK) {
          this.#callbackSlots.delete(slot);
          rt.releaseCallback(slot);
          throw rt.errorFromDb(handle, rc);
        }
      } finally {
        rt.free(encodedName.ptr);
      }
    }

    aggregate(name: unknown, options: unknown): void {
      const handle = this.#requireOpen();
      validateString(name, "name");
      if (typeof options !== "object" || options === null) {
        throw coded(new TypeError("The \"options\" argument must be an object."), "ERR_INVALID_ARG_TYPE");
      }
      const stepFn: unknown = Reflect.get(options, "step");
      validateFunction(stepFn, "options.step");
      const startOpt: unknown = Reflect.get(options, "start");
      const resultFn: unknown = Reflect.get(options, "result");
      const inverseFn: unknown = Reflect.get(options, "inverse");
      if (resultFn !== undefined) validateFunction(resultFn, "options.result");
      if (inverseFn !== undefined) validateFunction(inverseFn, "options.inverse");
      const { flags, varargs, useBigIntArguments } = parseFunctionFlags(options);
      const rt = getRuntime();
      const states = new Map<number, { value: unknown }>();
      let nextStateId = 1;

      const getState = (ctx: number, create: boolean): { readonly id: number; readonly box: { value: unknown } } | undefined => {
        const aggPtr = rt.api.sqlite3_aggregate_context(ctx, create ? 4 : 0);
        if (aggPtr === 0) return undefined;
        let id = rt.getI32(aggPtr);
        if (id === 0) {
          if (!create) return undefined;
          id = nextStateId++;
          rt.setI32(aggPtr, id);
          const initial: unknown = typeof startOpt === "function" ? Reflect.apply(startOpt, undefined, []) : startOpt;
          const box = { value: initial };
          states.set(id, box);
          return { id, box };
        }
        const box = states.get(id);
        return box === undefined ? undefined : { id, box };
      };

      const readArgs = (argc: number, argv: number): unknown[] => {
        const args = new Array<unknown>(argc);
        for (let i = 0; i < argc; i++) args[i] = rt.readSqlValue(rt.getU32(argv + i * 4), useBigIntArguments);
        return args;
      };

      const stepSlot = rt.registerCallback(3, false, (ctx: number, argc: number, argv: number) => {
        try {
          const state = getState(ctx, true);
          if (state === undefined) return;
          state.box.value = Reflect.apply(stepFn, undefined, [state.box.value, ...readArgs(argc, argv)]);
        } catch (error) { rt.setSqlError(ctx, error); }
      });
      const finalSlot = rt.registerCallback(1, false, (ctx: number) => {
        try {
          const state = getState(ctx, false);
          let out: unknown = state === undefined
            ? (typeof startOpt === "function" ? Reflect.apply(startOpt, undefined, []) : startOpt)
            : state.box.value;
          if (state !== undefined) states.delete(state.id);
          if (typeof resultFn === "function") out = Reflect.apply(resultFn, undefined, [out]);
          rt.setSqlResult(ctx, out);
        } catch (error) { rt.setSqlError(ctx, error); }
      });
      const slots = [stepSlot, finalSlot];
      const nArg = varargs ? -1 : Math.max(0, stepFn.length - 1);
      const encodedName = rt.allocCString(name);
      try {
        let rc: number;
        if (typeof inverseFn === "function") {
          const valueSlot = rt.registerCallback(1, false, (ctx: number) => {
            try {
              const state = getState(ctx, false);
              let out: unknown = state === undefined
                ? (typeof startOpt === "function" ? Reflect.apply(startOpt, undefined, []) : startOpt)
                : state.box.value;
              if (typeof resultFn === "function") out = Reflect.apply(resultFn, undefined, [out]);
              rt.setSqlResult(ctx, out);
            } catch (error) { rt.setSqlError(ctx, error); }
          });
          const inverseSlot = rt.registerCallback(3, false, (ctx: number, argc: number, argv: number) => {
            try {
              const state = getState(ctx, true);
              if (state === undefined) return;
              state.box.value = Reflect.apply(inverseFn, undefined, [state.box.value, ...readArgs(argc, argv)]);
            } catch (error) { rt.setSqlError(ctx, error); }
          });
          slots.push(valueSlot, inverseSlot);
          rc = rt.api.sqlite3_create_window_function(handle, encodedName.ptr, nArg, flags, 0, stepSlot, finalSlot, valueSlot, inverseSlot, 0);
        } else {
          rc = rt.api.sqlite3_create_function_v2(handle, encodedName.ptr, nArg, flags, 0, 0, stepSlot, finalSlot, 0);
        }
        if (rc !== SQLITE_OK) {
          for (const s of slots) rt.releaseCallback(s);
          throw rt.errorFromDb(handle, rc);
        }
        for (const s of slots) this.#callbackSlots.add(s);
      } finally {
        rt.free(encodedName.ptr);
      }
    }

    setAuthorizer(callback: unknown): void {
      const handle = this.#requireOpen();
      const rt = getRuntime();
      if (callback === null) {
        rt.api.sqlite3_set_authorizer(handle, 0, 0);
        if (this.#authorizerSlot !== 0) {
          rt.releaseCallback(this.#authorizerSlot);
          this.#authorizerSlot = 0;
        }
        return;
      }
      validateFunction(callback, "callback");
      const slot = rt.registerCallback(6, true, (_user: number, action: number, arg1: number, arg2: number, arg3: number, arg4: number): number => {
        const res: unknown = Reflect.apply(callback, undefined, [
          action,
          rt.readCString(arg1),
          rt.readCString(arg2),
          rt.readCString(arg3),
          rt.readCString(arg4),
        ]);
        if (res === SQLITE_CONSTANTS.SQLITE_OK || res === SQLITE_CONSTANTS.SQLITE_DENY || res === SQLITE_CONSTANTS.SQLITE_IGNORE) {
          return res;
        }
        return SQLITE_CONSTANTS.SQLITE_DENY;
      });
      const rc = rt.api.sqlite3_set_authorizer(handle, slot, 0);
      if (rc !== SQLITE_OK) {
        rt.releaseCallback(slot);
        throw rt.errorFromDb(handle, rc);
      }
      if (this.#authorizerSlot !== 0) rt.releaseCallback(this.#authorizerSlot);
      this.#authorizerSlot = slot;
    }

    createSession(options?: unknown): Session {
      const handle = this.#requireOpen();
      let dbName = "main";
      let table: string | null = null;
      if (options !== undefined) {
        if (typeof options !== "object" || options === null) {
          throw coded(new TypeError("The \"options\" argument must be an object."), "ERR_INVALID_ARG_TYPE");
        }
        const rawDb: unknown = Reflect.get(options, "db");
        if (rawDb !== undefined) { validateString(rawDb, "options.db"); dbName = rawDb; }
        const rawTable: unknown = Reflect.get(options, "table");
        if (rawTable !== undefined) { validateString(rawTable, "options.table"); table = rawTable; }
      }
      const rt = getRuntime();
      const encodedDb = rt.allocCString(dbName);
      const ppSession = rt.alloc(4);
      try {
        rt.setU32(ppSession, 0);
        const rc = rt.api.sqlite3session_create(handle, encodedDb.ptr, ppSession);
        if (rc !== SQLITE_OK) throw rt.errorFromCode(rc);
        const sessionPtr = rt.getU32(ppSession);
        const encodedTable = table === null ? null : rt.allocCString(table);
        try {
          const attachRc = rt.api.sqlite3session_attach(sessionPtr, encodedTable === null ? 0 : encodedTable.ptr);
          if (attachRc !== SQLITE_OK) {
            rt.api.sqlite3session_delete(sessionPtr);
            throw rt.errorFromCode(attachRc);
          }
        } finally {
          if (encodedTable !== null) rt.free(encodedTable.ptr);
        }
        const session = new Session({ token: SESSION_CONSTRUCT, runtime: rt, db: this, ptr: sessionPtr });
        this.#sessions.add(session);
        return session;
      } finally {
        rt.free(encodedDb.ptr);
        rt.free(ppSession);
      }
    }

    applyChangeset(changeset: unknown, options?: unknown): boolean {
      const handle = this.#requireOpen();
      if (!(changeset instanceof Uint8Array)) {
        throw coded(new TypeError("The \"changeset\" argument must be an instance of Uint8Array."), "ERR_INVALID_ARG_TYPE");
      }
      let filterFn: unknown;
      let conflictFn: unknown;
      if (options !== undefined) {
        if (typeof options !== "object" || options === null) {
          throw coded(new TypeError("The \"options\" argument must be an object."), "ERR_INVALID_ARG_TYPE");
        }
        filterFn = Reflect.get(options, "filter");
        conflictFn = Reflect.get(options, "onConflict");
        if (filterFn !== undefined) validateFunction(filterFn, "options.filter");
        if (conflictFn !== undefined) validateFunction(conflictFn, "options.onConflict");
      }
      const rt = getRuntime();
      const bufPtr = rt.allocBytes(changeset);
      const filterSlot = typeof filterFn === "function"
        ? rt.registerCallback(2, true, (_ctx: number, tablePtr: number): number => {
            const keep: unknown = Reflect.apply(filterFn, undefined, [rt.readCString(tablePtr) ?? ""]);
            return keep !== false && keep !== 0 && keep !== "" && keep !== null && keep !== undefined && !Number.isNaN(keep) ? 1 : 0;
          })
        : 0;
      const conflictSlot = rt.registerCallback(3, true, (_ctx: number, conflictType: number): number => {
        if (typeof conflictFn !== "function") return SQLITE_CONSTANTS.SQLITE_CHANGESET_ABORT;
        const result: unknown = Reflect.apply(conflictFn, undefined, [conflictType]);
        return typeof result === "number" ? result : SQLITE_CONSTANTS.SQLITE_CHANGESET_ABORT;
      });
      try {
        const rc = rt.api.sqlite3changeset_apply(handle, changeset.byteLength, bufPtr, filterSlot, conflictSlot, 0);
        if (rc === SQLITE_OK) return true;
        if (rc === 4 /* SQLITE_ABORT */) return false;
        throw rt.errorFromDb(handle, rc);
      } finally {
        rt.free(bufPtr);
        if (filterSlot !== 0) rt.releaseCallback(filterSlot);
        rt.releaseCallback(conflictSlot);
      }
    }
  }
  Object.defineProperty(DatabaseSync, "length", { value: 1, configurable: true });
  named(DatabaseSync, "DatabaseSync");

  async function backup(sourceDb: unknown, path: unknown, options?: unknown): Promise<number> {
    if (typeof sourceDb !== "object" || sourceDb === null || !(sourceDb instanceof DatabaseSync)) {
      throw coded(new TypeError("The \"sourceDb\" argument must be an object."), "ERR_INVALID_ARG_TYPE");
    }
    const targetPath = parseLocation(path);
    let sourceName = "main";
    let targetName = "main";
    let rate = 100;
    let progressFn: ((info: { readonly totalPages: number; readonly remainingPages: number }) => void) | undefined;
    if (options !== undefined) {
      if (typeof options !== "object" || options === null) {
        throw coded(new TypeError("The \"options\" argument must be an object."), "ERR_INVALID_ARG_TYPE");
      }
      const rawSource: unknown = Reflect.get(options, "source");
      if (rawSource !== undefined) { validateString(rawSource, "options.source"); sourceName = rawSource; }
      const rawTarget: unknown = Reflect.get(options, "target");
      if (rawTarget !== undefined) { validateString(rawTarget, "options.target"); targetName = rawTarget; }
      const rawRate: unknown = Reflect.get(options, "rate");
      if (rawRate !== undefined) {
        validateNumber(rawRate, "options.rate");
        if (!Number.isInteger(rawRate) || rawRate < 1) throw coded(new RangeError("options.rate must be a positive integer"), "ERR_OUT_OF_RANGE");
        rate = rawRate;
      }
      const rawProgress: unknown = Reflect.get(options, "progress");
      if (rawProgress !== undefined) {
        validateFunction(rawProgress, "options.progress");
        progressFn = info => { Reflect.apply(rawProgress, undefined, [info]); };
      }
    }
    const { runtime: rt, handle: srcHandle } = sourceDb[DB_HANDLE_ACCESS]();
    const destDb = new DatabaseSync(targetPath);
    try {
      const { handle: destHandle } = destDb[DB_HANDLE_ACCESS]();
      const destNameC = rt.allocCString(targetName);
      const srcNameC = rt.allocCString(sourceName);
      let backupPtr = 0;
      try {
        backupPtr = rt.api.sqlite3_backup_init(destHandle, destNameC.ptr, srcHandle, srcNameC.ptr);
        if (backupPtr === 0) throw rt.errorFromDb(destHandle);
        let totalPages = 0;
        for (;;) {
          const rc = rt.api.sqlite3_backup_step(backupPtr, rate);
          totalPages = rt.api.sqlite3_backup_pagecount(backupPtr);
          const remainingPages = rt.api.sqlite3_backup_remaining(backupPtr);
          progressFn?.({ totalPages, remainingPages });
          if (rc === SQLITE_DONE) return totalPages;
          if (rc !== SQLITE_OK) throw rt.errorFromDb(destHandle, rc);
          await Promise.resolve();
        }
      } finally {
        if (backupPtr !== 0) rt.api.sqlite3_backup_finish(backupPtr);
        rt.free(destNameC.ptr);
        rt.free(srcNameC.ptr);
      }
    } finally {
      if (destDb.isOpen) destDb.close();
    }
  }
  Object.defineProperty(backup, "length", { value: 2, configurable: true });
  named(backup, "backup");

  return {
    DatabaseSync,
    StatementSync,
    Session,
    constants: { ...SQLITE_CONSTANTS },
    backup,
  };
}
