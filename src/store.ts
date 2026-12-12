import { Database } from 'bun:sqlite';
import { chmodSync, existsSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import type { SqlDatabase, SqlValue } from './database';
import { Store as PortableStore } from './store-core';
export * from './store-core';

class BunDatabase implements SqlDatabase {
  constructor(private native: Database) {}
  exec(sql: string) { this.native.exec(sql); }
  query<Row = Record<string, unknown>, Params extends SqlValue[] = SqlValue[]>(sql: string) {
    const statement = this.native.query<Row, SqlValue[]>(sql);
    return {
      get: (...params: Params) => statement.get(...params),
      all: (...params: Params) => statement.all(...params),
      run: (...params: Params) => statement.run(...params),
    };
  }
  transaction<T>(fn: () => T) { return this.native.transaction(fn); }
  close() { this.native.close(); }
}
/** Local adapter. Existing Bun callers keep their path-based constructor. */
export class Store extends PortableStore {
  constructor(path: string) {
    if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    const db = new Database(path, { create: true, strict: true });
    db.exec('PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA foreign_keys=ON; PRAGMA busy_timeout=5000;');
    super(new BunDatabase(db));
    db.exec('PRAGMA user_version=3');
    if (path !== ':memory:') for (const file of [path, path + '-wal', path + '-shm']) if (existsSync(file)) chmodSync(file, 0o600);
  }
}
