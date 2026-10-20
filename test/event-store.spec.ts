import { test, expect } from "@playwright/test";
import {
  eventStoreEnabled,
  noopEventStore,
  toRow,
  type AgentEvent,
} from "../agent/telemetry/event-store.ts";

/**
 * The durable copy of the event stream.
 *
 * The parts worth asserting are the ones that protect the agent from its own
 * instrumentation: it is off unless asked for, a row is bounded, and nothing
 * here can block or outlive a turn. The INSERT itself is Postgres's job.
 */

const env = (o: Record<string, string>) => o as unknown as NodeJS.ProcessEnv;

test("off unless a deployment asks, and never without a database", () => {
  // `knowledge-ada-db` already carries a CPU-limit alert on this deployment,
  // so a trace firehose has to be a decision, not a default.
  expect(eventStoreEnabled(env({}))).toBe(false);
  expect(eventStoreEnabled(env({ ADA_TRACE_STORE: "1" })), "no POSTGRES_HOST").toBe(false);
  expect(eventStoreEnabled(env({ ADA_TRACE_STORE: "1", POSTGRES_HOST: "db" }))).toBe(true);
  expect(eventStoreEnabled(env({ ADA_TRACE_STORE: "true", POSTGRES_HOST: "db" }))).toBe(true);
  expect(eventStoreEnabled(env({ ADA_TRACE_STORE: "0", POSTGRES_HOST: "db" }))).toBe(false);
});

test("a row keeps the correlation ids the queries are built on", () => {
  const row = toRow({
    type: "turn",
    timestamp: "2026-10-20T10:00:00.000Z",
    instanceId: "sess_1",
    submissionId: "sub_1",
    conversationId: "conv_1",
    agentName: "ada",
    turnId: "turn_1",
  });
  expect(row).toMatchObject({
    at: "2026-10-20T10:00:00.000Z",
    type: "turn",
    instanceId: "sess_1",
    conversationId: "conv_1",
    turnId: "turn_1",
  });
  expect(JSON.parse(row.payload).type, "the whole event is kept too").toBe("turn");
});

test("a missing timestamp or type does not produce an unusable row", () => {
  // `type` is NOT NULL and `at` is a timestamptz — an event missing either
  // would otherwise fail the insert and take its whole batch with it.
  const row = toRow({} as AgentEvent);
  expect(row.type).toBe("unknown");
  expect(Number.isNaN(Date.parse(row.at))).toBe(false);
  expect(row.instanceId).toBeNull();
});

test("an oversized payload is replaced, not truncated into invalid JSON", () => {
  // Content capture is on, so a turn event carries prompts and replies.
  // Slicing the string would store something `jsonb` rejects.
  const row = toRow({ type: "turn", big: "x".repeat(5_000) }, 1_000);
  const parsed = JSON.parse(row.payload) as { truncated?: boolean; type?: string; bytes?: number };
  expect(parsed.truncated).toBe(true);
  expect(parsed.type, "the event is still identifiable").toBe("turn");
  expect(parsed.bytes).toBeGreaterThan(1_000);
  expect(row.type, "and the row's own columns survive").toBe("turn");
});

test("a payload under the ceiling is stored whole", () => {
  const row = toRow({ type: "turn", prompt: "fix the retry policy" });
  expect(JSON.parse(row.payload).prompt).toBe("fix the retry policy");
});

test("the disabled store satisfies the same interface, so callers need no branch", async () => {
  const s = noopEventStore();
  s.record({ type: "turn" });
  await s.flush();
  expect(s.dropped()).toBe(0);
  await expect(s.close()).resolves.toBeUndefined();
});
