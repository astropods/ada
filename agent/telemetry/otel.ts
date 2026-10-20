/**
 * OpenTelemetry wiring.
 *
 * Tracing and the standard GenAI metrics come from `@flue/opentelemetry`, the
 * framework's own instrumentation. This module used to hand-roll that mapping
 * — ~440 lines reimplementing Flue's Cloudflare tracing backend for Node —
 * because the official package was missed: it isn't re-exported from
 * `@flue/runtime`, and the only tracing symbol visible there is
 * `createCloudflareTracing`. It is a sibling package, versioned in lockstep.
 *
 * Using it is strictly better than what it replaced. Beyond being maintained
 * against Flue's event union rather than drifting from it, it emits correlation
 * attributes the hand-written version lacked (`flue.harness.name`,
 * `flue.session.name`, `flue.operation.id`, `flue.turn.id`, `flue.tool.origin`),
 * the correct plural `gen_ai.response.finish_reasons`, the full semconv metric
 * set, and it offers a content `transform` hook and a GenAI log-event logger
 * that the local version had no equivalent for.
 *
 * What is left here is the part that genuinely isn't the framework's job:
 *
 *   - The content decision. Prompts, completions and tool payloads DO reach
 *     the collector. Ada works on private repositories, so this was `false`
 *     until FGA made "who may read an agent's traces" answerable on the
 *     platform — a better place for it than a flag whose only settings were
 *     everything or nothing. Content is what makes behaviour evaluable: a
 *     trace of durations cannot answer whether the agent did the right thing.
 *   - A cost histogram. Cost is absent from the GenAI semconv and from Flue's
 *     instrumentation, deliberately — it is provider- and pricing-specific.
 *     But pi-ai computes it per turn, and "tool usage + token usage → money" is
 *     a question this deployment has to answer, so we record the one metric
 *     the framework won't.
 */

import type { FlueEvent } from "@flue/runtime";
import { createEventStore, eventStoreEnabled, noopEventStore, type AgentEvent } from "./event-store.ts";

/** Emitted alongside the framework's metrics; namespaced so they're clearly ours. */
const COST_METRIC = "gen_ai.usage.cost_usd";
const OUTPUT_MESSAGES = "gen_ai.output.messages";

/**
 * The turn's reply, in the shape the GenAI convention gives `output.messages`.
 *
 * Thinking blocks are dropped and tool calls are reduced to their names: the
 * attribute exists so a reader (or an evaluator) can see what the agent SAID,
 * and a span carries 56 KiB of content in total — spending it on reasoning
 * text would crowd out the answer.
 */
export function outputMessagesFor(output: AssistantOutput | undefined): string | null {
  const parts = output?.content;
  if (!Array.isArray(parts) || parts.length === 0) return null;
  const text = parts
    .filter((p): p is { type: "text"; text: string } => p?.type === "text" && typeof p.text === "string")
    .map((p) => p.text)
    .join("");
  const toolCalls = parts.filter((p) => p?.type === "toolCall").map((p) => (p as { name?: string }).name ?? "tool");
  if (!text && toolCalls.length === 0) return null;
  return JSON.stringify([
    {
      role: "assistant",
      parts: [
        ...(text ? [{ type: "text", content: text }] : []),
        ...toolCalls.map((name) => ({ type: "tool_call", name })),
      ],
    },
  ]);
}

/** The assistant message on a turn event, narrowed to what this reads. */
export interface AssistantOutput {
  content?: Array<{ type?: string; text?: string; name?: string } | null>;
}
const REVIEW_RUNS_METRIC = "ada.review.runs";
const REVIEW_FINDINGS_METRIC = "ada.review.findings";

/** The subagent whose task results carry review findings. */
const REVIEWER_AGENT = "code-reviewer";

interface CostUsage {
  cost?: { total: number };
}

interface ReviewResult {
  findings?: Array<{ severity?: string; category?: string }>;
}

/**
 * Pull findings out of a reviewer task result.
 *
 * A delegate's contract is its task result as TEXT — `defineSubagent` takes no
 * output schema — so the reviewer writes prose for a human and ends with a
 * fenced `json` block for counting (see the brief in security/reviewer.ts). An
 * earlier version parsed the whole result as JSON, which prose never satisfies,
 * so this metric silently counted nothing.
 *
 * Tolerant by design: a model that omits or malforms the block costs us a data
 * point, never a run.
 *
 * Exported for tests: it is the one piece of parsing here that can silently
 * stop working, which is exactly what happened to its predecessor.
 */
export function parseReview(result: unknown): ReviewResult | null {
  if (result && typeof result === "object" && "findings" in result) return result as ReviewResult;
  if (typeof result !== "string") return null;

  // Last fenced json block, so a block quoted earlier in the prose loses to the
  // real summary at the end.
  const blocks = [...result.matchAll(/```json\s*([\s\S]*?)```/g)];
  const candidate = blocks.length > 0 ? blocks[blocks.length - 1][1] : result;
  try {
    const parsed = JSON.parse(candidate.trim()) as unknown;
    if (parsed && typeof parsed === "object") return parsed as ReviewResult;
  } catch {
    /* no usable block — nothing to count */
  }
  return null;
}

/**
 * Register Flue's OpenTelemetry instrumentation, plus Ada's own metrics
 * (cost, and code-review outcomes).
 * Returns a dispose function.
 *
 * Degrades to a no-op if the OTel API or the instrumentation package isn't
 * installed, so the agent still runs in a bare environment.
 */
export async function installTelemetry(serviceName = "ada"): Promise<() => Promise<void>> {
  let deps: {
    instrument: (i: unknown) => () => Promise<void>;
    observe: (fn: (e: FlueEvent) => void) => () => void;
    createOpenTelemetryInstrumentation: (o: unknown) => unknown;
    meter: {
      createHistogram(n: string, o?: { unit?: string }): { record(v: number, a?: Record<string, string>): void };
      createCounter(n: string, o?: { unit?: string }): { add(v: number, a?: Record<string, string>): void };
    };
    activeSpan(): { setAttribute(k: string, v: number | string): void } | undefined;
  };
  try {
    const runtime = (await import("@flue/runtime")) as unknown as Pick<typeof deps, "instrument" | "observe">;
    const otelPkg = (await import("@flue/opentelemetry")) as unknown as Pick<
      typeof deps,
      "createOpenTelemetryInstrumentation"
    >;
    const api = (await import("@opentelemetry/api")) as unknown as {
      metrics: { getMeter(n: string): typeof deps.meter };
      trace: { getActiveSpan(): ReturnType<typeof deps.activeSpan> };
    };
    deps = {
      ...runtime,
      ...otelPkg,
      meter: api.metrics.getMeter(serviceName),
      activeSpan: () => api.trace.getActiveSpan(),
    };
  } catch (e) {
    console.warn(`[ada] telemetry: not installed (${(e as Error).message})`);
    return async () => {};
  }

  // CONTENT IS CAPTURED: prompts, replies and tool payloads reach the traces.
  //
  // This was `content: false`, which is why every trace carried timings, token
  // usage and tool names but no input or output — and why a custom evaluator,
  // which judges a trace's input and output, had nothing to score. Whether the
  // agent behaves correctly is not answerable from durations alone.
  //
  // The reason to withhold it was that prompts and replies carry private-repo
  // code and whatever a user pasted into chat. That is now an access-control
  // question the platform answers: FGA governs who can read an agent's logs
  // and traces, which is a better place to decide it than here, where the only
  // options were everything or nothing.
  //
  // Omitted rather than set, because `ContentOption` is `false | {transform}` —
  // absent IS on, with the safety net: 56 KiB of content per span, 16 KiB of it
  // reserved for output, so a large prompt cannot crowd out the reply or the
  // operational attributes that must always land. `{ transform }` remains the
  // hook if a field ever needs redacting in place rather than withholding all
  // of it.
  const disposeTracing = deps.instrument(deps.createOpenTelemetryInstrumentation({}));

  const costHistogram = deps.meter.createHistogram(COST_METRIC, { unit: "USD" });
  const reviewRuns = deps.meter.createCounter(REVIEW_RUNS_METRIC);
  const reviewFindings = deps.meter.createCounter(REVIEW_FINDINGS_METRIC);

  // The reviewer subagent's SPANS come free — Flue emits `task` operations and
  // the framework instrumentation traces them as nested `invoke_agent`. What it
  // cannot know is what a review CONCLUDED, which is the number worth watching:
  // findings by severity tells you whether the reviewer is earning its cost, or
  // whether it has quietly started returning nothing on every change.
  /**
   * Running cost per agent operation, so the span attribute is the TOTAL rather
   * than the last turn's. Keyed on the operation id and dropped when it ends —
   * a long conversation must not accumulate entries forever.
   */
  const costByOperation = new Map<string, number>();

  // A durable copy of the same stream, when a deployment asks for one. Off by
  // default and a no-op when off, so the subscriber below needs no branch.
  const events = eventStoreEnabled() ? await createEventStore() : noopEventStore();

  const disposeMetrics = deps.observe((event) => {
    // Buffered and flushed on a timer — never awaited here. `observe()` runs
    // inside the agent's execution, so a slow INSERT would be a slow turn.
    events.record(event as unknown as AgentEvent);

    if (event.type === "turn") {
      // THE AGENT SPAN'S OUTPUT. Flue writes `output.messages` on the model and
      // task spans but not on `invoke_agent`, and the backend derives a
      // trace's input/output from its ROOT span — so every trace arrived with
      // an input and a null output, and an evaluator that judges the reply had
      // no reply to judge.
      //
      // Written before the cost guard below because a turn can finish without
      // usage, and the reply still exists. Each turn overwrites the last,
      // which is what is wanted: the final turn's output IS the answer, the
      // same way the cost below accumulates to the run's total.
      const outputMessages = outputMessagesFor(event.response?.output as AssistantOutput | undefined);
      if (outputMessages) deps.activeSpan()?.setAttribute(OUTPUT_MESSAGES, outputMessages);

      const cost = (event.response?.usage as CostUsage | undefined)?.cost?.total;
      if (cost == null) return;
      costHistogram.record(cost, {
        "gen_ai.response.model": event.response?.responseModel ?? "unknown",
        "gen_ai.agent.name": event.agentName ?? "unknown",
      });

      // Also put it on the span. Cost is absent from the GenAI semconv and from
      // Flue's instrumentation, so a trace UI has nothing to show in its Cost
      // column — it reads span attributes, not metrics. On a `turn` event the
      // active span is the enclosing `invoke_agent` (the `chat` span has
      // already been closed by the framework), which is the right place for a
      // per-run total anyway.
      const op = event.operationId;
      if (op) {
        const total = (costByOperation.get(op) ?? 0) + cost;
        costByOperation.set(op, total);
        deps.activeSpan()?.setAttribute(COST_METRIC, Math.round(total * 1e6) / 1e6);
      }
      return;
    }
    if (event.type === "operation" && event.operationId) {
      costByOperation.delete(event.operationId);
      return;
    }
    if (event.type === "task" && event.agent === REVIEWER_AGENT) {
      reviewRuns.add(1, { "ada.review.outcome": event.isError ? "error" : "ok" });
      const review = parseReview(event.result);
      for (const f of review?.findings ?? []) {
        reviewFindings.add(1, {
          "ada.review.severity": f.severity ?? "unknown",
          "ada.review.category": f.category ?? "unknown",
        });
      }
    }
  });

  console.log(
    process.env.OTEL_EXPORTER_OTLP_ENDPOINT
      ? "[ada] telemetry: @flue/opentelemetry registered (traces + metrics, INCLUDING prompts and replies — platform FGA governs who can read them)"
      : "[ada] telemetry: @flue/opentelemetry registered, but no exporter — spans are discarded",
  );

  return async () => {
    await events.close();
    disposeMetrics();
    await disposeTracing();
  };
}
