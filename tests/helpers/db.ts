import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { PGlite } from "@electric-sql/pglite";
import { createRepo, type Repo } from "@/lib/db/repo";
import type { Rpc } from "@/lib/db/rpc";

const MIGRATIONS = [
  "20261128000001_core.sql",
  "20261129000001_parallel_experiments.sql",
  "20261129000002_markets_and_durations.sql",
].map((name) =>
  fileURLToPath(new URL(`../../supabase/migrations/${name}`, import.meta.url)),
);

export interface TestDb {
  pg: PGlite;
  rpc: Rpc;
  repo: Repo;
  /** Sets the database clock (bot.test_now) used by every SQL function. */
  setNow(iso: string): Promise<void>;
  rows<T = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<T[]>;
  close(): Promise<void>;
}

/**
 * A real Postgres (PGlite, in-process WASM) with the production migrations applied
 * unchanged, in order (the scheduler migration is skipped: it needs pg_cron/pg_net). Only the Supabase roles are created up front, because the
 * migration grants/revokes on them.
 */
export async function createTestDb(): Promise<TestDb> {
  const pg = new PGlite();
  await pg.exec("create role anon nologin; create role authenticated nologin; create role service_role nologin;");
  for (const migration of MIGRATIONS) await pg.exec(readFileSync(migration, "utf8"));

  const rpc: Rpc = {
    async call(fn, args) {
      const keys = Object.keys(args);
      const placeholders = keys.map((key, index) => {
        const value = args[key];
        const isJson = typeof value === "object" && value !== null;
        return `${key} => $${index + 1}${isJson ? "::text::jsonb" : ""}`;
      });
      const params = keys.map((key) => {
        const value = args[key];
        return typeof value === "object" && value !== null ? JSON.stringify(value) : value;
      });
      const result = await pg.query<{ result: unknown }>(`select public.${fn}(${placeholders.join(", ")}) as result`, params);
      return result.rows[0]?.result;
    },
  };

  return {
    pg,
    rpc,
    repo: createRepo(rpc),
    async setNow(iso) {
      await pg.exec(`set bot.test_now = '${new Date(iso).toISOString()}'`);
    },
    async rows<T>(sql: string, params: unknown[] = []) {
      return (await pg.query<T>(sql, params)).rows;
    },
    close: () => pg.close(),
  };
}
