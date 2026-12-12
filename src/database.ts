export type SqlValue = string | number | bigint | boolean | null | Uint8Array;
/** Synchronous SQL is the seam shared by Bun SQLite and Durable Object SQLite. */
export interface SqlDatabase {
  exec(sql: string): unknown;
  query<Row = Record<string, unknown>, Params extends SqlValue[] = SqlValue[]>(sql: string): {
    get(...params: Params): Row | null;
    all(...params: Params): Row[];
    run(...params: Params): unknown;
  };
  transaction<T>(fn: () => T): () => T;
  close(): void;
}
