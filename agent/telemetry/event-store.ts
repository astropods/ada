/**
 * Durable copy of the agent's own event stream, in Ada's Postgres.
 *
 * The platform already receives traces (OTLP → collector → Langfuse), and its
 * evaluators read them. This exists for the questions that store cannot
 * answer: arbitrary SQL, joins against Ada's own rows (`kv`, `github_tokens`,
 * Flue's `flue_*`), and retention set here rather than by the platform.
 *
 * OPT-IN, because it is not free. `knowledge-ada-db` already carries a
 * "slowed by CPU limit" alert on this deployment, and a trace firehose is
 * exactly the wrong thing to point at a database under pressure. Unset means
 * nothing is written and nothing is created.
 *
 * It subscribes to `observe()` rather than installing a second OpenTelemetry
 * span processor: that is the hook the cost metric already uses, and the
 * events arrive as structured records with their correlation ids intact rather
 * than as spans to be reassembled.
 *
 * NOTHING HERE MAY SLOW A TURN. `observe()` runs inside the agent's own
 * execution, so every write is buffered and flushed on a timer; a flush that
 * fails is dropped and counted, never retried into a growing queue, and never
 * awaited by the caller.
 */

import { postgresConfigured } from "../store/pg-config.ts";

/** Events carry correlation ids; which ones are set depends on the event. */
export interface AgentEvent {
  type?: string;
  timestamp?: string;
  eventIndex?: number;
  instanceId?: string;
  submissionId?: string;
  conversationId?: string;
  agentName?: string;
  turnId?: string;
  taskId?: string;
  [k: string]: unknown;
}

interface Pool {
  query(text: string, params?: unknown[]): Promise<{ rows: Record<string, unknown>[] }>;
  end(): Promise<void>;
}

/** Whether a deployment asked for this. */
export function eventStoreEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return /^(1|true|yes)$/i.test((env.ADA_TRACE_STORE ?? "").trim()) && postgresConfigured(env);
}

/**
 * Flush cadence and ceilings.
 *
 * `MAX_PENDING` is the backpressure: a turn that emits faster than the
 * database accepts drops the overflow rather than growing the buffer until the
 * process does. Dropping telemetry is survivable; an agent that dies of its
 * own instrumentation is not.
 *
 * `MAX_PAYLOAD_BYTES` bounds one row. Content capture is on, so a turn event
 * carries prompts and replies — stored, but not without a ceiling.
 */
const FLUSH_MS = Number(process.env.ADA_TRACE_STORE_FLUSH_MS ?? 2_000);
const MAX_BATCH = Number(process.env.ADA_TRACE_STORE_BATCH ?? 200);
const MAX_PENDING = Number(process.env.ADA_TRACE_STORE_MAX_PENDING ?? 5_000);
const MAX_PAYLOAD_BYTES = Number(process.env.ADA_TRACE_STORE_MAX_PAYLOAD ?? 64 * 1024);
const RETENTION_DAYS = Number(process.env.ADA_TRACE_STORE_RETENTION_DAYS ?? 30);

interface Row {
  at: string;
  type: string;
  instanceId: string | null;
  submissionId: string | null;
  conversationId: string | null;
  agentName: string | null;
  turnId: string | null;
  payload: string;
}

/** Serialize, bounded. An oversized payload is replaced, never truncated into invalid JSON. */
export function toRow(e: AgentEvent, maxBytes = MAX_PAYLOAD_BYTES): Row {
  let payload = JSON.stringify(e) ?? "{}";
  if (Buffer.byteLength(payload, "utf8") > maxBytes) {
    payload = JSON.stringify({
      type: e.type,
      truncated: true,
      reason: `payload exceeded ${maxBytes} bytes`,
      bytes: Buffer.byteLength(payload, "utf8"),
    });
  }
  return {
    at: typeof e.timestamp === "string" ? e.timestamp : new Date().toISOString(),
    type: String(e.type ?? "unknown"),
    instanceId: e.instanceId ?? null,
    submissionId: e.submissionId ?? null,
    conversationId: e.conversationId ?? null,
    agentName: e.agentName ?? null,
    turnId: e.turnId ?? null,
    payload,
  };
}

export interface EventStore {
  record(event: AgentEvent): void;
  /** Flush now. Exposed so a test does not have to wait on the timer. */
  flush(): Promise<void>;
  dropped(): number;
  close(): Promise<void>;
}

/** A store that does nothing, so callers need no branch of their own. */
export function noopEventStore(): EventStore {
  return { record() {}, async flush() {}, dropped: () => 0, async close() {} };
}

export async function createEventStore(env: NodeJS.ProcessEnv = process.env): Promise<EventStore> {
  const pg = (await import("pg")).default as unknown as {
    Pool: new (cfg: Record<string, unknown>) => Pool;
  };
  const { pgConfig } = await import("../store/pg-config.ts");
  // Its own small pool: a trace flush must never be the reason a turn cannot
  // get a connection to read a GitHub token.
  const pool = new pg.Pool({ ...pgConfig(env), max: Number(env.ADA_TRACE_STORE_POOL_MAX ?? 2) });

  await pool.query(`CREATE TABLE IF NOT EXISTS agent_events (
    id bigserial PRIMARY KEY,
    at timestamptz NOT NULL,
    type text NOT NULL,
    instance_id text,
    submission_id text,
    conversation_id text,
    agent_name text,
    turn_id text,
    payload jsonb NOT NULL
  )`);
  // Conversation-and-time is the query this exists for ("what happened in this
  // thread"); `at` alone carries the retention sweep.
  await pool.query(`CREATE INDEX IF NOT EXISTS agent_events_conversation_at
    ON agent_events (conversation_id, at DESC)`);
  await pool.query(`CREATE INDEX IF NOT EXISTS agent_events_at ON agent_events (at)`);

  let pending: Row[] = [];
  let dropped = 0;
  let flushing: Promise<void> | null = null;

  async function flushOnce(): Promise<void> {
    if (pending.length === 0) return;
    const batch = pending.slice(0, MAX_BATCH);
    pending = pending.slice(batch.length);
    // One multi-row INSERT rather than a statement per event: the point of
    // batching is to spend one round-trip, not to spend them in a loop.
    const values: unknown[] = [];
    const tuples = batch.map((r, i) => {
      const o = i * 8;
      values.push(r.at, r.type, r.instanceId, r.submissionId, r.conversationId, r.agentName, r.turnId, r.payload);
      return `($${o + 1},$${o + 2},$${o + 3},$${o + 4},$${o + 5},$${o + 6},$${o + 7},$${o + 8})`;
    });
    await pool.query(
      `INSERT INTO agent_events
        (at, type, instance_id, submission_id, conversation_id, agent_name, turn_id, payload)
       VALUES ${tuples.join(",")}`,
      values,
    );
  }

  async function flush(): Promise<void> {
    // Serialized: two concurrent flushes would interleave their slices of
    // `pending` and could write the same batch twice.
    flushing ??= (async () => {
      try {
        while (pending.length > 0) await flushOnce();
      } catch (e) {
        // Dropped, not retried. A database that is refusing writes will keep
        // refusing them, and a queue that grows while it does takes the agent
        // down with it.
        dropped += pending.length;
        pending = [];
        console.warn(`[trace-store] flush failed, dropped batch: ${(e as Error).message}`);
      } finally {
        flushing = null;
      }
    })();
    return flushing;
  }

  const timer = setInterval(() => void flush(), FLUSH_MS);
  // Telemetry must not be the reason the process stays alive.
  timer.unref?.();

  // Retention is ours to run: the platform's window does not govern this copy.
  const sweep = setInterval(
    () =>
      void pool
        .query(`DELETE FROM agent_events WHERE at < now() - ($1 || ' days')::interval`, [RETENTION_DAYS])
        .catch((e: Error) => console.warn(`[trace-store] retention sweep failed: ${e.message}`)),
    60 * 60 * 1000,
  );
  sweep.unref?.();

  return {
    record(event) {
      if (pending.length >= MAX_PENDING) {
        dropped++;
        return;
      }
      pending.push(toRow(event));
    },
    flush,
    dropped: () => dropped,
    async close() {
      clearInterval(timer);
      clearInterval(sweep);
      await flush();
      await pool.end();
    },
  };
}
