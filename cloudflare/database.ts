import type { SqlDatabase, SqlValue } from '../src/database';

/** Preserve synchronous transactions; do not translate them to asynchronous D1 batches. */
export class DurableDatabase implements SqlDatabase {
  constructor(private storage: DurableObjectStorage) {}
  private execSql(sql: string, params: SqlValue[] = []) {
    try {
      return this.storage.sql.exec(sql, ...params.map(value => typeof value === 'boolean' ? Number(value) : typeof value === 'bigint' ? Number(value) : value));
    } catch (error) {
      const wrapped = new Error(error instanceof Error ? error.message : 'Database failure');
      wrapped.name = 'SQLiteError'; throw wrapped;
    }
  }
  exec(sql: string) { this.execSql(sql).toArray(); }
  query<Row = Record<string, unknown>, Params extends SqlValue[] = SqlValue[]>(sql: string) {
    return {
      get: (...params: Params): Row | null => (this.execSql(sql, params).toArray()[0] as Row | undefined) ?? null,
      all: (...params: Params): Row[] => this.execSql(sql, params).toArray() as Row[],
      run: (...params: Params) => { this.execSql(sql, params).toArray(); },
    };
  }
  transaction<T>(fn: () => T): () => T { return () => this.storage.transactionSync(fn); }
  close() { /* The Durable Object runtime owns the database lifecycle. */ }
}
