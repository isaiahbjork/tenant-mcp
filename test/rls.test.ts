import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { all, openDb, withTenant, type Db } from "../src/db/index.ts";
import { seed } from "../src/db/seed.ts";
import { TODAY } from "./helpers.ts";

/**
 * The second lock. These queries deliberately leave out the org_id filter every real query has, to show
 * what row-level security does when code forgets it.
 */
let db: Db;
beforeAll(async () => {
  db = await openDb();
  await seed(db, { today: TODAY });
});
afterAll(() => db?.close());

describe("row-level security as one organization", () => {
  it("returns only that organization's rows from an unfiltered query", async () => {
    for (const table of ["jobs", "customers", "invoices", "memberships"]) {
      const rows = await withTenant(db, "kestrel", (tx) =>
        all<{ org_id: string }>(tx, `select distinct org_id from ${table}`),
      );
      expect(rows).toEqual([{ org_id: "kestrel" }]);
    }
  });

  it("sees only its own organization row, and only its members' names", async () => {
    const orgs = await withTenant(db, "alder", (tx) => all<{ id: string }>(tx, "select id from orgs"));
    expect(orgs).toEqual([{ id: "alder" }]);
    const users = await withTenant(db, "pine", (tx) =>
      all<{ name: string }>(tx, "select name from users order by name"),
    );
    expect(users).toEqual([{ name: "Ana Lima" }, { name: "Chris Novak" }]);
  });

  it("can't read emails or password hashes at all", async () => {
    await expect(withTenant(db, "alder", (tx) => tx.query("select email from users"))).rejects.toThrow(
      /permission denied/,
    );
    await expect(withTenant(db, "alder", (tx) => tx.query("select * from auth_sessions"))).rejects.toThrow(
      /permission denied/,
    );
  });

  it("can't insert a job into another organization, or point one at another organization's customer", async () => {
    await expect(
      withTenant(db, "kestrel", (tx) =>
        tx.query(
          `insert into jobs (org_id, number, customer_id, title, status, scheduled_for, created_by)
           select 'alder', 'ALD-9999', id, 'x', 'scheduled', '2026-12-08', 'u_maya' from customers limit 1`,
        ),
      ),
    ).rejects.toThrow(/row-level security/);
    const alderCustomer = (
      await all<{ id: string }>(db, "select id from customers where org_id = 'alder' limit 1")
    )[0]!.id;
    await expect(
      withTenant(db, "kestrel", (tx) =>
        tx.query(
          `insert into jobs (org_id, number, customer_id, title, status, scheduled_for, created_by)
           values ('kestrel', 'KES-9999', $1, 'x', 'scheduled', '2026-12-08', 'u_dana')`,
          [alderCustomer],
        ),
      ),
    ).rejects.toThrow(/foreign key/);
  });

  it("sees nothing when no organization is set", async () => {
    const rows = await db.transaction(async (tx) => {
      await tx.exec("set local role tenant_app");
      return all(tx, "select 1 from jobs");
    });
    expect(rows).toEqual([]);
  });

  it("can append its own audit rows, and can't read the log or write another organization's", async () => {
    const row = (org: string) =>
      `insert into audit_events (org_id, user_id, tool, args, outcome, rows_returned, ms)
       values ('${org}', 'u_dana', 'create_job', '{}', 'ok', 1, 0)`;
    await withTenant(db, "kestrel", (tx) => tx.query(row("kestrel")));
    await expect(withTenant(db, "kestrel", (tx) => tx.query(row("alder")))).rejects.toThrow(
      /row-level security/,
    );
    await expect(withTenant(db, "kestrel", (tx) => tx.query("select * from audit_events"))).rejects.toThrow(
      /permission denied/,
    );
    await expect(withTenant(db, "kestrel", (tx) => tx.query("delete from audit_events"))).rejects.toThrow(
      /permission denied/,
    );
  });

  it("can't update or delete anything", async () => {
    await expect(withTenant(db, "alder", (tx) => tx.query("update jobs set title = 'x'"))).rejects.toThrow(
      /permission denied/,
    );
    await expect(withTenant(db, "alder", (tx) => tx.query("delete from invoices"))).rejects.toThrow(
      /permission denied/,
    );
  });
});
