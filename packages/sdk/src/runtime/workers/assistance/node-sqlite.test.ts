import * as fs from "node:fs";
import * as os from "node:os";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { describe, expect, it, onTestFinished } from "vitest";
import { record } from "../../decode.js";
import { VMError } from "../../errors.ts";
import type { FileDescriptor, LinuxFileStat } from "../../../js-process-types.js";
import { descriptor, LinuxError } from "../../js-process/codec.js";
import { bufferedFs, type BufferedFsHost } from "../../../wasm/kit/buffered-fs.js";
import { createNodeSqlite } from "./node-sqlite.ts";
import { sqliteFileHostFromBufferedFs, type SqliteFileHost, type SqliteStat } from "./sqlite-vfs.ts";

const require = createRequire(import.meta.url);
const sqliteWasmPath = join(dirname(require.resolve("@sqlite.org/sqlite-wasm")), "sqlite3.wasm");
const sqliteModule = new WebAssembly.Module(fs.readFileSync(sqliteWasmPath));

function toStat(st: fs.BigIntStats): SqliteStat {
  return {
    dev: Number(st.dev & 0xffff_ffffn),
    ino: st.ino,
    mode: Number(st.mode),
    nlink: Number(st.nlink),
    uid: Number(st.uid),
    gid: Number(st.gid),
    rdev: Number(st.rdev & 0xffff_ffffn),
    size: st.size,
    blocks: Number(st.blocks),
    atimeMs: Number(st.atimeNs / 1_000_000n),
    mtimeMs: Number(st.mtimeNs / 1_000_000n),
    ctimeMs: Number(st.ctimeNs / 1_000_000n),
  };
}

/** Real host-POSIX adapter over a temp directory so SQLite's `unix` VFS exercises real file I/O. */
function tempFileHost(): { readonly dir: string; readonly host: SqliteFileHost } {
  const dir = fs.mkdtempSync(join(os.tmpdir(), "oxvm-sqlite-test-"));
  onTestFinished(() => { fs.rmSync(dir, { recursive: true, force: true }); });
  const host: SqliteFileHost = {
    getcwd: () => dir,
    open: (path, flags, mode) => fs.openSync(path, flags, mode),
    close: fd => { fs.closeSync(fd); },
    pread: (fd, count, offset) => {
      const buf = new Uint8Array(count);
      const n = fs.readSync(fd, buf, 0, count, Number(offset));
      return buf.subarray(0, n);
    },
    pwrite: (fd, bytes, offset) => fs.writeSync(fd, bytes, 0, bytes.byteLength, Number(offset)),
    ftruncate: (fd, length) => { fs.ftruncateSync(fd, Number(length)); },
    fsync: fd => { fs.fsyncSync(fd); },
    stat: path => toStat(fs.statSync(path, { bigint: true })),
    lstat: path => toStat(fs.lstatSync(path, { bigint: true })),
    fstat: fd => toStat(fs.fstatSync(fd, { bigint: true })),
    unlink: path => { fs.unlinkSync(path); },
    rmdir: path => { fs.rmdirSync(path); },
    mkdir: (path, mode) => { fs.mkdirSync(path, { mode }); },
    chmod: (path, mode) => { fs.chmodSync(path, mode); },
    fchmod: (fd, mode) => { fs.fchmodSync(fd, mode); },
    readlink: path => fs.readlinkSync(path),
    utimes: (path, atimeMs, mtimeMs) => {
      const now = Date.now();
      const a = typeof atimeMs === "number" ? new Date(atimeMs) : new Date(now);
      const m = typeof mtimeMs === "number" ? new Date(mtimeMs) : new Date(now);
      fs.utimesSync(path, a, m);
    },
  };
  return { dir, host };
}

describe("fast-path node:sqlite over sqlite3.wasm", () => {
  it("runs DDL, transactions, positional/named parameters, BigInt, BLOB, iterate, and columns on :memory:", () => {
    const { host } = tempFileHost();
    const sqlite = createNodeSqlite({ module: sqliteModule, host });
    const db = new sqlite.DatabaseSync(":memory:");
    expect(db.isOpen).toBe(true);
    expect(db.isTransaction).toBe(false);
    expect(db.location()).toBeNull();

    db.exec(`
      CREATE TABLE items (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        name TEXT NOT NULL,
        amount INTEGER NOT NULL,
        score REAL,
        payload BLOB
      );
    `);

    const ins = db.prepare("INSERT INTO items (name, amount, score, payload) VALUES (?, :amt, $score, @blob)");
    expect(ins.sourceSQL).toContain("INSERT INTO items");

    db.exec("BEGIN");
    expect(db.isTransaction).toBe(true);
    const r1 = ins.run({ amt: 100, score: 3.5, blob: Uint8Array.of(1, 2, 3, 4) }, "alpha");
    const r2 = ins.run({ ":amt": 200, "$score": null, "@blob": Uint8Array.of(9, 8) }, "beta");
    expect(r1).toEqual({ changes: 1, lastInsertRowid: 1 });
    expect(r2).toEqual({ changes: 1, lastInsertRowid: 2 });
    db.exec("COMMIT");
    expect(db.isTransaction).toBe(false);

    const sel = db.prepare("SELECT id, name, amount, score, payload FROM items ORDER BY id");
    expect(sel.columns().map(c => ({ name: c.name, table: c.table, column: c.column, type: c.type }))).toEqual([
      { name: "id", table: "items", column: "id", type: "INTEGER" },
      { name: "name", table: "items", column: "name", type: "TEXT" },
      { name: "amount", table: "items", column: "amount", type: "INTEGER" },
      { name: "score", table: "items", column: "score", type: "REAL" },
      { name: "payload", table: "items", column: "payload", type: "BLOB" },
    ]);

    const first = record(sel.get(), "first row");
    expect(Object.getPrototypeOf(first)).toBeNull();
    expect(first["name"]).toBe("alpha");
    expect(first["amount"]).toBe(100);
    expect(first["score"]).toBe(3.5);
    expect(first["payload"]).toEqual(Uint8Array.of(1, 2, 3, 4));

    const all = sel.all();
    expect(all).toHaveLength(2);
    expect(Array.from(sel.iterate())).toEqual(all);

    sel.setReturnArrays(true);
    expect(sel.get()).toEqual([1, "alpha", 100, 3.5, Uint8Array.of(1, 2, 3, 4)]);

    sel.setReturnArrays(false);
    sel.setReadBigInts(true);
    const bigRow = record(sel.get(), "big row");
    expect(bigRow["id"]).toBe(1n);
    expect(bigRow["amount"]).toBe(100n);

    // BigInt beyond Number.MAX_SAFE_INTEGER throws ERR_OUT_OF_RANGE when readBigInts is false.
    db.prepare("INSERT INTO items (name, amount) VALUES (?, ?)").run("huge", 9_007_199_254_740_995n);
    sel.setReadBigInts(false);
    expect(() => sel.all()).toThrow(expect.objectContaining({ code: "ERR_OUT_OF_RANGE" }));
    sel.setReadBigInts(true);
    const rowsBig = sel.all();
    expect(record(rowsBig[2], "third row")["amount"]).toBe(9_007_199_254_740_995n);

    db.close();
    expect(db.isOpen).toBe(false);
  });

  it("persists real SQLite database files through the POSIX VFS host and supports readOnly + backup", async () => {
    const { dir, host } = tempFileHost();
    const sqlite = createNodeSqlite({ module: sqliteModule, host });
    const dbPath = join(dir, "app.db");
    const backupPath = join(dir, "app-backup.db");

    const db1 = new sqlite.DatabaseSync(dbPath);
    expect(db1.location()).toBe(dbPath);
    db1.exec("CREATE TABLE kv (k TEXT PRIMARY KEY, v TEXT NOT NULL);");
    const put = db1.prepare("INSERT INTO kv (k, v) VALUES (?, ?)");
    db1.exec("BEGIN");
    for (let i = 0; i < 50; i++) put.run(`key_${String(i)}`, `val_${String(i * 7)}`);
    db1.exec("COMMIT");

    const progressEvents: { totalPages: number; remainingPages: number }[] = [];
    const totalPages = await sqlite.backup(db1, backupPath, {
      rate: 2,
      progress: (info: { totalPages: number; remainingPages: number }) => { progressEvents.push(info); },
    });
    expect(totalPages).toBeGreaterThan(0);
    expect(progressEvents.length).toBeGreaterThan(0);
    expect(progressEvents.at(-1)?.remainingPages).toBe(0);
    db1.close();

    // Reopen original read-only and verify persistence + write refusal.
    const dbRead = new sqlite.DatabaseSync(dbPath, { readOnly: true });
    expect(dbRead.prepare("SELECT count(*) AS n FROM kv").get()).toEqual(Object.assign(Object.create(null), { n: 50 }));
    expect(() => dbRead.exec("INSERT INTO kv VALUES ('x', 'y')")).toThrow(expect.objectContaining({ code: "ERR_SQLITE_ERROR" }));
    dbRead.close();

    // Verify backed-up database contains all 50 rows.
    const dbBack = new sqlite.DatabaseSync(backupPath);
    expect(dbBack.prepare("SELECT v FROM kv WHERE k = ?").get("key_49")).toEqual(Object.assign(Object.create(null), { v: "val_343" }));
    dbBack.close();
  });

  it("supports custom SQL functions, aggregates, authorizer, tag store, and Session changesets", () => {
    const { host } = tempFileHost();
    const sqlite = createNodeSqlite({ module: sqliteModule, host });
    const db = new sqlite.DatabaseSync(":memory:");

    db.function("triple", { deterministic: true }, (n: number) => n * 3);
    expect(db.prepare("SELECT triple(14) AS v").get()).toEqual(Object.assign(Object.create(null), { v: 42 }));

    db.aggregate("sum_sq", {
      start: 0,
      step: (acc: number, x: number) => acc + x * x,
    });
    db.exec("CREATE TABLE nums (id INTEGER PRIMARY KEY, x INTEGER); INSERT INTO nums VALUES (1, 2), (2, 3), (3, 4);");
    expect(db.prepare("SELECT sum_sq(x) AS total FROM nums").get()).toEqual(Object.assign(Object.create(null), { total: 29 }));

    const tag = db.createTagStore(10);
    expect(tag.get`SELECT x FROM nums WHERE id = ${2}`).toEqual(Object.assign(Object.create(null), { x: 3 }));
    expect(tag.size).toBe(1);

    // Authorizer blocks DROP TABLE while allowing SELECT.
    db.setAuthorizer((action: number) =>
      action === sqlite.constants.SQLITE_DROP_TABLE ? sqlite.constants.SQLITE_DENY : sqlite.constants.SQLITE_OK);
    expect(() => db.exec("DROP TABLE nums")).toThrow(expect.objectContaining({ code: "ERR_SQLITE_ERROR" }));
    db.setAuthorizer(null);

    // Session changeset capture and replay into a second database.
    const target = new sqlite.DatabaseSync(":memory:");
    target.exec("CREATE TABLE nums (id INTEGER PRIMARY KEY, x INTEGER); INSERT INTO nums VALUES (1, 2), (2, 3), (3, 4);");
    const session = db.createSession();
    db.exec("INSERT INTO nums VALUES (4, 10); UPDATE nums SET x = 99 WHERE id = 1;");
    const changeset = session.changeset();
    expect(changeset).toBeInstanceOf(Uint8Array);
    expect(changeset.byteLength).toBeGreaterThan(0);
    session.close();

    expect(target.applyChangeset(changeset)).toBe(true);
    expect(target.prepare("SELECT id, x FROM nums ORDER BY id").all()).toEqual([
      Object.assign(Object.create(null), { id: 1, x: 99 }),
      Object.assign(Object.create(null), { id: 2, x: 3 }),
      Object.assign(Object.create(null), { id: 3, x: 4 }),
      Object.assign(Object.create(null), { id: 4, x: 10 }),
    ]);
    target.close();
    db.close();
  });

  it("enforces illegal constructor guards, closed-state errors, and explicit loadExtension refusal", () => {
    const { host } = tempFileHost();
    const sqlite = createNodeSqlite({ module: sqliteModule, host });
    expect(() => new sqlite.StatementSync()).toThrow(expect.objectContaining({ code: "ERR_ILLEGAL_CONSTRUCTOR" }));
    expect(() => new sqlite.Session()).toThrow(expect.objectContaining({ code: "ERR_ILLEGAL_CONSTRUCTOR" }));

    const db = new sqlite.DatabaseSync(":memory:", { open: false });
    expect(db.isOpen).toBe(false);
    expect(() => db.exec("SELECT 1")).toThrow(expect.objectContaining({ code: "ERR_INVALID_STATE" }));
    db.open();
    expect(() => db.loadExtension("/tmp/ext.so")).toThrow(expect.objectContaining({ code: "ERR_INVALID_STATE" }));
    db.enableLoadExtension(true);
    try {
      db.loadExtension("/tmp/ext.so");
      throw new Error("Expected loadExtension to throw");
    } catch (error) {
      expect(error).toBeInstanceOf(VMError);
      if (error instanceof VMError) expect(error.code).toBe("FEATURE_NOT_AVAILABLE");
    }
    db.close();
  });

  it("persists real sqlite3.wasm DELETE-journal transactions cleanly over bufferedFs(exclusive)", () => {
    const dir = fs.mkdtempSync(join(os.tmpdir(), "oxvm-sqlite-buffered-"));
    onTestFinished(() => { fs.rmSync(dir, { recursive: true, force: true }); });
    const toLinuxStat = (st: fs.BigIntStats): LinuxFileStat => ({
      device: st.dev, inode: st.ino, links: st.nlink, mode: Number(st.mode),
      uid: Number(st.uid), gid: Number(st.gid), size: st.size,
      accessedNs: st.atimeNs, modifiedNs: st.mtimeNs, changedNs: st.ctimeNs,
    });
    const toErr = (err: unknown): never => {
      if (typeof err === "object" && err !== null && "errno" in err && typeof err.errno === "number") {
        throw new LinuxError(Math.abs(err.errno));
      }
      throw err;
    };
    const pathOf = (value: string | Uint8Array): string =>
      typeof value === "string" ? value : new TextDecoder().decode(value);
    let batchCount = 0;
    const hostFs: BufferedFsHost = {
      open: (p, flags = 0, mode = 0o600) => { try { return descriptor(fs.openSync(pathOf(p), flags, mode)); } catch (e) { return toErr(e); } },
      close: fd => { try { fs.closeSync(fd); } catch (e) { toErr(e); } },
      seek: () => 0n,
      read: (fd, count) => { const b = new Uint8Array(count); const n = fs.readSync(fd, b, 0, count, null); return b.subarray(0, n); },
      write: (fd, bytes) => fs.writeSync(fd, bytes),
      pread: (fd, count, offset) => {
        try { const b = new Uint8Array(count); const n = fs.readSync(fd, b, 0, count, Number(offset)); return b.subarray(0, n); }
        catch (e) { return toErr(e); }
      },
      pwrite: (fd, bytes, offset) => {
        try { return fs.writeSync(fd, bytes, 0, bytes.byteLength, Number(offset)); }
        catch (e) { return toErr(e); }
      },
      fsync: fd => { try { fs.fsyncSync(fd); } catch (e) { toErr(e); } },
      fdatasync: fd => { try { fs.fdatasyncSync(fd); } catch (e) { toErr(e); } },
      batch: ops => {
        batchCount += 1;
        const results = ops.map((op) => {
          if (op.kind === "pwrite") return { kind: "pwrite" as const, written: fs.writeSync(op.fd, op.bytes, 0, op.bytes.byteLength, Number(op.offset)) };
          if (op.kind === "fdatasync") { fs.fdatasyncSync(op.fd); return { kind: "fdatasync" as const }; }
          if (op.kind === "fsync") { fs.fsyncSync(op.fd); return { kind: "fsync" as const }; }
          if (op.kind === "close") { fs.closeSync(op.fd); return { kind: "close" as const }; }
          throw new Error(`unexpected batch op ${op.kind}`);
        });
        return { results };
      },
      stat: p => { try { return toLinuxStat(fs.statSync(pathOf(p), { bigint: true })); } catch (e) { return toErr(e); } },
      lstat: p => { try { return toLinuxStat(fs.lstatSync(pathOf(p), { bigint: true })); } catch (e) { return toErr(e); } },
      fstat: (fd: FileDescriptor) => { try { return toLinuxStat(fs.fstatSync(fd, { bigint: true })); } catch (e) { return toErr(e); } },
      mkdir: (p, mode) => { try { fs.mkdirSync(pathOf(p), { mode }); } catch (e) { toErr(e); } },
      rename: (a, b) => { try { fs.renameSync(pathOf(a), pathOf(b)); } catch (e) { toErr(e); } },
      unlink: (p, directory) => {
        try { if (directory === true) fs.rmdirSync(pathOf(p)); else fs.unlinkSync(pathOf(p)); }
        catch (e) { toErr(e); }
      },
      readdir: p => fs.readdirSync(pathOf(p)).map(name => ({ name, nameBytes: new TextEncoder().encode(name), type: 8 })),
      chmod: (p, mode) => { try { fs.chmodSync(pathOf(p), mode); } catch (e) { toErr(e); } },
      fchmod: (fd, mode) => { try { fs.fchmodSync(fd, mode); } catch (e) { toErr(e); } },
      truncate: (p, len) => { try { fs.truncateSync(pathOf(p), Number(len)); } catch (e) { toErr(e); } },
      ftruncate: (fd, len) => { try { fs.ftruncateSync(fd, Number(len)); } catch (e) { toErr(e); } },
      readlink: p => { try { return fs.readlinkSync(pathOf(p)); } catch (e) { return toErr(e); } },
      utimes: (p, a, m) => {
        const now = new Date();
        fs.utimesSync(pathOf(p), a instanceof Date ? a : now, m instanceof Date ? m : now);
      },
    };
    const buffered = bufferedFs(hostFs, { root: dir, mode: "exclusive", pageBytes: 65536 });
    const sqliteHost = sqliteFileHostFromBufferedFs(buffered, () => dir);
    const sqlite = createNodeSqlite({ module: sqliteModule, host: sqliteHost });
    const dbPath = join(dir, "obl28.db");
    const db = new sqlite.DatabaseSync(dbPath);
    db.exec("PRAGMA journal_mode=DELETE; PRAGMA synchronous=FULL;");
    db.exec("CREATE TABLE ledger (id INTEGER PRIMARY KEY, bucket INTEGER, amount INTEGER); CREATE INDEX idx_b ON ledger(bucket);");
    const ins = db.prepare("INSERT INTO ledger (id, bucket, amount) VALUES (?, ?, ?)");
    for (let i = 1; i <= 50; i += 1) ins.run(i, i % 5, (i * 104729) % 1000000);
    db.close();
    buffered.flushSync();

    // Verify durable on-disk header & clean reload through an unbuffered host!
    const diskBytes = fs.readFileSync(dbPath);
    expect(diskBytes.subarray(0, 16).toString("utf8")).toBe("SQLite format 3\0");
    expect(batchCount).toBeGreaterThan(0);

    const { host: freshHost } = tempFileHost();
    const reopened = new (createNodeSqlite({
      module: sqliteModule,
      host: { ...freshHost, getcwd: () => dir },
    })).DatabaseSync(dbPath);
    const row = record(reopened.prepare("SELECT COUNT(*) AS c, SUM(amount) AS s FROM ledger").get(), "reopened");
    expect(row["c"]).toBe(50);
    let expectedSum = 0;
    for (let i = 1; i <= 50; i += 1) expectedSum += (i * 104729) % 1000000;
    expect(row["s"]).toBe(expectedSum);
    reopened.close();
  });
});
