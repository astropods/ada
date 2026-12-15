/**
 * Persistent store abstraction: a kv for per-conversation state (repository
 * bindings, workspaces, the watch-link secret). GitHub credentials live in the
 * GitHub App SDK's own encrypted store, not here.
 */

export interface Store {
  init(): Promise<void>;
  kvGet(namespace: string, key: string): Promise<unknown | null>;
  kvPut(namespace: string, key: string, value: unknown): Promise<void>;
  kvDelete(namespace: string, key: string): Promise<void>;
}

/** Non-durable fallback — used locally when no Postgres env is injected. */
export class InMemoryStore implements Store {
  private readonly kv = new Map<string, unknown>();
  async init(): Promise<void> {}
  async kvGet(namespace: string, key: string): Promise<unknown | null> {
    return this.kv.get(`${namespace}:${key}`) ?? null;
  }
  async kvPut(namespace: string, key: string, value: unknown): Promise<void> {
    this.kv.set(`${namespace}:${key}`, value);
  }
  async kvDelete(namespace: string, key: string): Promise<void> {
    this.kv.delete(`${namespace}:${key}`);
  }
}
