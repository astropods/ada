import { test, expect } from "@playwright/test";
import {
  BasicTracerProvider,
  InMemorySpanExporter,
  SimpleSpanProcessor,
} from "@opentelemetry/sdk-trace-base";
import { AsyncLocalStorageContextManager } from "@opentelemetry/context-async-hooks";
import {
  AggregationTemporality,
  InMemoryMetricExporter,
  MeterProvider,
  PeriodicExportingMetricReader,
} from "@opentelemetry/sdk-metrics";
import * as api from "@opentelemetry/api";
import {
  fauxProvider,
  fauxAssistantMessage,
  fauxText,
  fauxToolCall,
} from "@earendil-works/pi-ai/providers/faux";
import { defineTool, init, useModel, useTool } from "@flue/runtime";
import { start } from "@flue/runtime/node";
import * as v from "valibot";
import { installTelemetry } from "../agent/telemetry/otel.ts";

/**
 * OpenTelemetry wiring, verified against a REAL Flue agent turn.
 *
 * Tracing itself is `@flue/opentelemetry`'s job, so this is not testing the
 * framework — it is testing that WE INSTALLED IT, and installed it with the
 * settings this deployment requires. Both are easy to get silently wrong: a
 * broken or absent trace looks exactly like a working one until someone opens
 * a dashboard, and a content-capture regression looks like nothing at all —
 * in either direction: shipping private source unintentionally, or withholding
 * it and leaving every evaluator with nothing to score.
 *
 * So this drives an actual agent — real runtime, real interceptor, real tool
 * call — against a faux model provider (no network, no credential).
 *
 * The structural assertion that matters most is PARENTING. An earlier
 * hand-written version built spans from the event stream, which produced
 * plausible-looking spans that did not wrap the work: zero durations and no
 * parent/child structure, so nothing nested inside an operation was ever
 * attributed to it. Asserting one correlated trace catches a regression to
 * anything of that shape.
 *
 * Runs as one test because the tracer provider, the context manager, and Flue's
 * runtime are all process-global — `start()` refuses a second registration.
 */

interface CapturedSpan {
  name: string;
  parent: string | null;
  traceId: string;
  durationMs: number;
  attributes: Record<string, unknown>;
}

test("emits a correctly parented GenAI trace for a real agent turn", async () => {
  const exporter = new InMemorySpanExporter();
  const provider = new BasicTracerProvider({ spanProcessors: [new SimpleSpanProcessor(exporter)] });
  api.trace.setGlobalTracerProvider(provider);
  api.context.setGlobalContextManager(new AsyncLocalStorageContextManager().enable());

  // Metrics too, because the cost histogram is the one instrument Ada adds
  // itself — the GenAI semconv has no cost metric and Flue deliberately emits
  // none, so nothing but this test would notice it disappearing.
  const metricExporter = new InMemoryMetricExporter(AggregationTemporality.CUMULATIVE);
  const metricReader = new PeriodicExportingMetricReader({
    exporter: metricExporter,
    exportIntervalMillis: 60_000,
  });
  const meterProvider = new MeterProvider({ readers: [metricReader] });
  api.metrics.setGlobalMeterProvider(meterProvider);

  const dispose = await installTelemetry("ada-test");

  // A scripted model: one tool call, then a final answer. Two model turns and
  // one tool execution, so the trace has something to nest.
  const faux = fauxProvider({
    provider: "faux",
    models: [{ id: "faux-1", cost: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0 } }],
  });
  faux.setResponses([
    fauxAssistantMessage([fauxToolCall("ping", { n: 1 }, { id: "call_1" })], { stopReason: "toolUse" }),
    fauxAssistantMessage([fauxText("done")], { stopReason: "stop" }),
  ]);

  const ping = defineTool({
    name: "ping",
    description: "test tool",
    input: v.object({ n: v.number() }),
    async run({ data }) {
      // Long enough that a real (wrapping) span records a duration a
      // zero-width, event-derived span could not.
      await new Promise((r) => setTimeout(r, 25));
      return { output: { pong: data.n } };
    },
  });

  function Probe() {
    useModel("faux/faux-1");
    useTool(ping);
    return "You are a test agent.";
  }
  Probe.agentName = "probe";

  const flue = await start({ agents: [Probe], providers: [faux.provider] });
  try {
    const handle = init(Probe, { id: "probe-1" });
    const reply = await handle.read(await handle.dispatch("go"));
    expect(reply.text).toContain("done");
  } finally {
    await flue.stop();
    await dispose();
  }
  await provider.forceFlush();
  await metricReader.forceFlush();

  const raw = exporter.getFinishedSpans();
  const byId = new Map(raw.map((s) => [s.spanContext().spanId, s]));
  const spans: CapturedSpan[] = raw.map((s) => {
    const pid = (s as { parentSpanContext?: { spanId?: string }; parentSpanId?: string })
      .parentSpanContext?.spanId ?? (s as { parentSpanId?: string }).parentSpanId;
    return {
      name: s.name,
      parent: pid ? (byId.get(pid)?.name ?? "(external)") : null,
      traceId: s.spanContext().traceId,
      durationMs: Number(s.duration[0]) * 1e3 + Number(s.duration[1]) / 1e6,
      attributes: s.attributes as Record<string, unknown>,
    };
  });

  const find = (n: string) => spans.find((s) => s.name === n);

  // ---- semconv span names ------------------------------------------------
  // Dashboards and the GenAI semconv key off these. `ada.run`/`ada.tool` (the
  // previous names) are invisible to anything standard.
  const agent = find("invoke_agent probe");
  const tool = find("execute_tool ping");
  const chats = spans.filter((s) => s.name === "chat faux-1");
  expect(agent, "an invoke_agent span").toBeTruthy();
  expect(tool, "an execute_tool span").toBeTruthy();
  expect(chats.length, "one chat span per model turn").toBe(2);

  // ---- structure ---------------------------------------------------------
  expect(new Set(spans.map((s) => s.traceId)).size, "all spans in one trace").toBe(1);
  expect(agent!.parent, "invoke_agent is the root").toBeNull();
  expect(tool!.parent, "tool nests under the agent").toBe("invoke_agent probe");
  for (const c of chats) expect(c.parent, "chat nests under the agent").toBe("invoke_agent probe");

  // ---- spans WRAP the work ----------------------------------------------
  // The regression guard. An event-derived span opens and closes from outside
  // the operation and records ~0ms; a real one covers the tool's 25ms sleep.
  expect(tool!.durationMs, "tool span covers real execution time").toBeGreaterThan(20);
  expect(agent!.durationMs, "agent span spans the whole turn").toBeGreaterThanOrEqual(tool!.durationMs);

  // ---- attributes --------------------------------------------------------
  expect(agent!.attributes["gen_ai.operation.name"]).toBe("invoke_agent");
  expect(agent!.attributes["gen_ai.agent.name"]).toBe("probe");
  expect(agent!.attributes["flue.instance.id"]).toBe("probe-1");
  expect(agent!.attributes["flue.submission.id"]).toBeTruthy();
  // Correlation keys the framework's instrumentation provides and the previous
  // hand-written mapping did not.
  expect(agent!.attributes["flue.harness.name"], "harness correlation").toBeTruthy();
  expect(agent!.attributes["flue.session.name"], "session correlation").toBeTruthy();

  expect(tool!.attributes["gen_ai.tool.name"]).toBe("ping");
  expect(tool!.attributes["gen_ai.tool.call.id"]).toBe("call_1");
  expect(tool!.attributes["gen_ai.tool.type"]).toBe("function");

  const chat = chats[0];
  expect(chat.attributes["gen_ai.operation.name"]).toBe("chat");
  expect(chat.attributes["gen_ai.provider.name"]).toBe("faux");
  expect(chat.attributes["gen_ai.request.model"]).toBe("faux-1");
  expect(chat.attributes["gen_ai.response.finish_reasons"]).toBeTruthy();

  // Usage must be split across the four buckets. `input_tokens` is the semconv
  // total-sent figure (non-cached + cache read + cache write), not Flue's
  // non-cached `input` — reporting the latter under-counts spend by the whole
  // cache-read volume, which on a coding agent is most of it.
  const totalSent =
    Number(chat.attributes["gen_ai.usage.cache_read.input_tokens"]) +
    Number(chat.attributes["gen_ai.usage.cache_creation.input_tokens"]);
  expect(Number(chat.attributes["gen_ai.usage.input_tokens"])).toBeGreaterThanOrEqual(totalSent);
  expect(chat.attributes["gen_ai.usage.output_tokens"]).toBeDefined();

  // ---- Ada's own cost metric --------------------------------------------
  const metricNames = metricExporter
    .getMetrics()
    .flatMap((m) => m.scopeMetrics)
    .flatMap((sm) => sm.metrics)
    .map((m) => m.descriptor.name);
  expect(metricNames, "the framework's semconv metrics are present").toContain(
    "gen_ai.client.token.usage",
  );
  expect(metricNames, "Ada's cost histogram survives the swap").toContain("gen_ai.usage.cost_usd");

  // ---- cost on the span, not only in metrics ------------------------------
  // A trace UI reads span attributes, not metrics, so without this its Cost
  // column shows "–" even though the tokens are right there. Cost is absent
  // from the GenAI semconv and from Flue's instrumentation, so it is ours to
  // add. The faux provider prices at zero, hence presence rather than
  // magnitude — the guard is against it disappearing.
  expect(
    Object.keys(agent!.attributes),
    "the run span carries a cost attribute",
  ).toContain("gen_ai.usage.cost_usd");

  // ---- content capture ---------------------------------------------------
  // This asserted the OPPOSITE until content was turned on. Withholding
  // prompts and replies left every trace with timings and no input or output,
  // which made a custom evaluator — it judges a trace's input and output —
  // unable to score anything. Who may read them is now the platform's FGA
  // decision rather than something settled by blinding the agent.
  //
  // So the assertion inverts: content must ARRIVE, or trace-based evaluation
  // silently goes back to scoring nothing.
  const contentKeys = spans.flatMap((s) => Object.keys(s.attributes));
  expect(contentKeys, "the prompt reaches the collector").toContain("gen_ai.input.messages");
  expect(contentKeys, "and so does the reply").toContain("gen_ai.output.messages");

  // Content shares a 56 KiB per-span pool with everything else, and the
  // backend drops every write after the first overflow — so a span that
  // carries content must still carry the operational attributes. Checked on
  // the run span because that is where cost lands.
  expect(Object.keys(agent!.attributes), "content did not crowd out usage").toContain(
    "gen_ai.usage.cost_usd",
  );
});

/* ── The agent span's output ─────────────────────────────────────────────── */

/**
 * Flue writes `output.messages` on model and task spans but not on
 * `invoke_agent`, and the backend derives a trace's input/output from its root
 * span — so traces arrived with an input and a null output, and an evaluator
 * that judges the reply had no reply to judge.
 */

test("a reply projects to the shape output.messages expects", async () => {
  const { outputMessagesFor } = await import("../agent/telemetry/otel.ts");
  const json = outputMessagesFor({ content: [{ type: "text", text: "Done — PR is open." }] })!;
  expect(JSON.parse(json)).toEqual([
    { role: "assistant", parts: [{ type: "text", content: "Done — PR is open." }] },
  ]);
});

test("thinking is dropped and tool calls keep only their names", async () => {
  const { outputMessagesFor } = await import("../agent/telemetry/otel.ts");
  // A span carries 56 KiB of content in total. Reasoning text would crowd out
  // the answer, which is the thing anyone reading the trace wants.
  const json = outputMessagesFor({
    content: [
      { type: "thinking", text: "long private reasoning ".repeat(50) },
      { type: "text", text: "Fixed the retry policy." },
      { type: "toolCall", name: "bash" },
    ],
  })!;
  expect(json).not.toContain("private reasoning");
  expect(JSON.parse(json)[0].parts).toEqual([
    { type: "text", content: "Fixed the retry policy." },
    { type: "tool_call", name: "bash" },
  ]);
});

test("a turn with nothing to say writes no attribute at all", async () => {
  const { outputMessagesFor } = await import("../agent/telemetry/otel.ts");
  // Better an absent attribute than an empty one: `null` is distinguishable
  // from "the agent replied with nothing".
  expect(outputMessagesFor(undefined)).toBeNull();
  expect(outputMessagesFor({ content: [] })).toBeNull();
  expect(outputMessagesFor({ content: [{ type: "thinking", text: "..." }] })).toBeNull();
});
