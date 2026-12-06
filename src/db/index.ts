import { mkdirSync, readFileSync } from "node:fs";
import { PGlite, type Transaction } from "@electric-sql/pglite";

export type Db = PGlite;
export type Tx = Transaction;
/** Anything that runs a query: the database or a transaction. */
export type Queryable = Pick<PGlite, "query"> | Pick<Transaction, "query">;

const SCHEMA = readFileSync(new URL("./schema.sql", import.meta.url), "utf8");

/**
 * Opens the database: Postgres 17 in WebAssembly (PGlite), in memory or in a folder. A new database gets
 * the schema; an existing folder is opened as it is.
 */
export async function openDb(dataDir?: string): Promise<Db> {
  if (dataDir) mkdirSync(dataDir, { recursive: true });
  const db = dataDir ? new PGlite(dataDir) : new PGlite();
  await db.waitReady;
  const { rows } = await db.query<{ ok: boolean }>("select to_regclass('public.orgs') is not null as ok");
  if (!rows[0]?.ok) await db.exec(SCHEMA);
  return db;
}

/**
 * Runs `fn` as one organization. Inside, queries run as the `tenant_app` role with `app.org_id` set, so
 * Postgres row-level security hides every other organization's rows. The code filters by org_id too;
 * this is the backstop if a query forgets to.
 */
export async function withTenant<T>(db: Db, orgId: string, fn: (tx: Tx) => Promise<T>): Promise<T> {
  return db.transaction(async (tx) => {
    await tx.exec("set local role tenant_app");
    await tx.query("select set_config('app.org_id', $1, true)", [orgId]);
    return fn(tx);
  });
}

export async function one<T>(q: Queryable, sql: string, params: unknown[] = []): Promise<T | undefined> {
  const { rows } = await q.query<T>(sql, params);
  return rows[0];
}

export async function all<T>(q: Queryable, sql: string, params: unknown[] = []): Promise<T[]> {
  const { rows } = await q.query<T>(sql, params);
  return rows;
}
