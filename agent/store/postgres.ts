/**
 * Postgres-backed Store (platform-managed via astropods.yml `knowledge.db`).
 *
 * Reads the injected POSTGRES_* env (provider mode). `pg` is dynamically
 * imported in init() so this module still loads locally without the dep.
 */

import type { Store } from "./store.ts";
import { pgConfig, survivePgErrors } from "./pg-config.ts";

export class PostgresStore implements Store {
  private readonly env: NodeJS.ProcessEnv;
  private pool: {
    on(event: "error", listener: (err: Error) => void): unknown;
    query: (text: string, params?: unknown[]) => Promise<{ rows: Record<string, unknown>[] }>;
  } | null = null;

  constructor(env: NodeJS.ProcessEnv = process.env) {
    this.env = env;
  }

  async init(): Promise<void> {
    const pg = (await import("pg")).default as unknown as {
      Pool: new (cfg: Record<string, unknown>) => NonNullable<PostgresStore["pool"]>;
    };
    // Same settings as Flue's persistence adapter (agent/db.ts), read once in
    // pg-config.ts so a deployment cannot end up with one connected and the
    // other silently on a fallback.
    this.pool = survivePgErrors(new pg.Pool(pgConfig(this.env) as unknown as Record<string, unknown>), "store");
    await this.q(`CREATE TABLE IF NOT EXISTS kv (
      ns text NOT NULL, k text NOT NULL, v jsonb NOT NULL, PRIMARY KEY (ns, k)
    )`);
    await purgeLegacyGitHubCredentials((text) => this.q(text));
  }

  private q(text: string, params?: unknown[]) {
    if (!this.pool) throw new Error("PostgresStore not initialized");
    return this.pool.query(text, params);
  }




  async kvGet(namespace: string, key: string): Promise<unknown | null> {
    const r = await this.q("SELECT v FROM kv WHERE ns=$1 AND k=$2", [namespace, key]);
    return r.rows[0] ? r.rows[0].v : null;
  }

  async kvPut(namespace: string, key: string, value: unknown): Promise<void> {
    await this.q(
      "INSERT INTO kv (ns,k,v) VALUES ($1,$2,$3) ON CONFLICT (ns,k) DO UPDATE SET v=$3",
      [namespace, key, JSON.stringify(value)],
    );
  }

  async kvDelete(namespace: string, key: string): Promise<void> {
    await this.q("DELETE FROM kv WHERE ns=$1 AND k=$2", [namespace, key]);
  }
}

/**
 * Removes what the per-person GitHub connect flow left in plaintext: users'
 * access and refresh tokens, and the old app's client secret.
 */
export async function purgeLegacyGitHubCredentials(q: (text: string) => Promise<unknown>): Promise<void> {
  await q("DROP TABLE IF EXISTS github_tokens");
  await q("DELETE FROM kv WHERE ns = 'github_app'");
}
