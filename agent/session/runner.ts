/**
 * Session runner — drives Flue agent instances and fans their events into the
 * AG-UI event log.
 *
 * This is the module that replaced the hand-rolled supervisor. The shape of a
 * "session" is much thinner than it was:
 *
 *   before: mint a bridge id -> spawn `claude -p` -> parse stream-json ->
 *           remember Claude's session_id -> pass `--resume` on the next turn
 *   now:    mint an instance id -> `init(Ada, { id })` -> `dispatch(prompt)`
 *
 * Flue owns conversation history durably against the instance id, so the old
 * `claudeSessionIds` resume map is gone — a follow-up turn is just another
 * dispatch to the same id, and it survives a process restart.
 *
 * Streaming comes from `observe()`, Flue's in-process live event feed, rather
 * than from `read()`'s durable chunk projection: `observe()` carries the
 * `text_delta` / `toolcall_delta` events the AG-UI wire contract needs for
 * incremental rendering. One global subscriber is installed at startup and
 * routes each event to the right session by `instanceId`.
 */

import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { init, observe, type FlueEvent } from "@flue/runtime";
import { Ada } from "../agents/ada.ts";
import { clearSessionEnv, getCheckoutDir, setSessionEnv } from "../agents/session-env.ts";
import { clearGateState } from "../agents/security/gates.ts";
import { Translator } from "../translate/translator.ts";
import { SessionRegistry, type SessionMeta } from "./registry.ts";
import { createWorkspace, ensureWorkspace, removeWorkspace } from "./workspace.ts";
import { ensureRepo, type RepoSpec } from "./repo.ts";
import {
  ensureRepoInSandbox,
  remoteSandboxDriver,
  sandboxHost,
} from "./remote-sandbox.ts";
import { astroSandboxDriver, explainSandboxFailure, type AstroDriver } from "./astro-sandbox.ts";
import { sandboxMode } from "./sandbox-mode.ts";
import type { SandboxDriver } from "@flue/runtime";
import {
  describeUploads,
  routeUploads,
  writeUploadsLocal,
  writeUploadsRemote,
  type UploadInput,
} from "./uploads.ts";
import { resolveModel, sandboxEnv } from "../config/model.ts";
import { getGitHubApp, type TurnGitHub } from "../auth/github-app.ts";
import { RepoAccessDeniedError, type Requester } from "../auth/repo-access.ts";
import { runLimiter } from "../concurrency.ts";
import {
  addTurnUsage,
  emptyUsage,
  toRunRecord,
  type ResultStore,
  type RunUsage,
} from "../persistence/results.ts";
import type { Store } from "../store/store.ts";
import type { AguiEvent } from "../types/agui.ts";
import type { SessionEnv } from "../agents/session-env.ts";

/** How long a sandbox may take to come up before the user is told about it. */
const SANDBOX_WARMING_NOTICE_MS = Number(process.env.ADA_SANDBOX_NOTICE_MS ?? 4_000);

type SessionEnvRemote = NonNullable<SessionEnv["remote"]>;

export interface TurnOpts {
  prompt: string;
  /** Files the user attached to this turn, unrouted. */
  uploads?: UploadInput[];
  /** The caller: resolved platform id, or bridge_uid in local dev. Owns the session. */
  userKey: string;
  /** Resolved platform id for tracing (undefined in local dev → "anonymous"). */
  userId?: string;
  /** Who asked: a person in chat, or a room task. */
  requester: Requester;
  /** Repo this session is bound to; checked out before the turn runs. */
  repo?: RepoSpec;
  /** Settles the turn before it runs, given the session id: answer with text instead of the model, or run on a repository. */
  prepare?: (instanceId: string) => Promise<{ reply: string } | { repo: RepoSpec }>;
  /** Descriptive metadata for the conversation-review list. */
  meta?: SessionMeta;
  /**
   * Return as soon as the session exists, and run the turn in the background.
   *
   * For the BROWSER. Awaiting a whole turn meant `POST /sessions` did not answer
   * until the work was finished, so the client could not open the event stream
   * until there was nothing left to stream — it replayed a completed turn in one
   * block, and every incremental event the AG-UI contract exists for was wasted.
   * A long turn was also indistinguishable from a hung server, and a POST held
   * open for minutes is what a proxy kills at 60s even though the turn succeeded.
   *
   * NOT for messaging. Slack streams live through `onAguiEvent` and has to hold
   * the run to know when to close the thread, so it keeps awaiting. Opt-in
   * rather than the default precisely so the two callers cannot drift apart
   * silently.
   */
  background?: boolean;
}

/** Per-turn extras a caller can observe without subscribing to the registry. */
export interface TurnHooks {
  onAguiEvent?: (event: AguiEvent) => void;
  /** Aborts the turn durably (supersede / explicit stop). */
  signal?: AbortSignal;
}

interface LiveSession {
  translator: Translator;
  hooks?: TurnHooks;
  /** Usage accumulated across the turns of the CURRENT delivery. */
  usage: RunUsage;
  turns: number;
  model: string | null;
  startedAt: number;
}

export class SessionRunner {
  private readonly sessions = new Map<string, LiveSession>();
  /** instance id -> workspace cwd, reused across turns. */
  private readonly workspaces = new Map<string, string>();
  private unobserve: (() => void) | null = null;

  // NB: explicit fields, not constructor parameter properties — Node's
  // strip-only TypeScript mode (how `node agent/index.ts` runs the sources)
  // rejects those.
  private readonly registry: SessionRegistry;
  private readonly store: Store;
  private readonly results: ResultStore;

  // NB: no telemetry here. Tracing is registered globally via
  // `installTelemetry()` (telemetry/otel.ts) rather than driven from this
  // observer, which returns early for instances it doesn't track — that
  // silently excluded every session started through Flue's native
  // `/agents/ada/:id` routes.
  constructor(registry: SessionRegistry, store: Store, results: ResultStore) {
    this.registry = registry;
    this.store = store;
    this.results = results;
  }

  /**
   * Install the global Flue event subscriber. Call once at startup, before any
   * dispatch. Subscribers run synchronously on the emit path, so this stays
   * cheap: translate, append, hand off.
   */
  start(): void {
    if (this.unobserve) return;
    this.unobserve = observe((event) => {
      const instanceId = event.instanceId;
      if (!instanceId) return;
      const live = this.sessions.get(instanceId);
      if (!live) return;
      try {
        const flueEvent = event as FlueEvent;
        this.accumulate(live, flueEvent);
        for (const agui of live.translator.handle(flueEvent)) {
          this.registry.append(instanceId, agui);
          live.hooks?.onAguiEvent?.(agui);
        }
        this.settleStatus(instanceId, flueEvent);
      } catch (e) {
        console.error(`[runner] event handling failed for ${instanceId}: ${(e as Error).message}`);
      }
    });
  }

  stop(): void {
    this.unobserve?.();
    this.unobserve = null;
  }

  /** Fold model-turn usage into the delivery's running total. */
  private accumulate(live: LiveSession, event: FlueEvent): void {
    if (event.type !== "turn") return;
    live.turns += 1;
    if (event.response?.responseModel) live.model = event.response.responseModel;
    if (event.response?.usage) addTurnUsage(live.usage, event.response.usage);
  }

  /**
   * Advance registry status and persist the run record.
   *
   * Keyed on `submission_settled`, NOT `agent_end`. A `useAgentFinish` gate
   * that sends the model back produces another agent segment in the same
   * delivery, so settling on `agent_end` marked the session finished — and
   * saved its run record — while it was still working.
   */
  private settleStatus(instanceId: string, event: FlueEvent): void {
    if (event.type !== "submission_settled") return;
    const isError = event.outcome !== "completed";
    this.registry.setStatus(instanceId, isError ? "errored" : "finished");

    const live = this.sessions.get(instanceId);
    if (live) {
      void this.results
        .save(
          toRunRecord(instanceId, live.model, live.usage, {
            numTurns: live.turns,
            durationMs: Date.now() - live.startedAt,
            isError,
          }),
        )
        .catch((e) => console.warn(`[runner] result save failed: ${(e as Error).message}`));
    }
  }

  /** Whether a turn is currently in flight for this session. */
  busy(instanceId: string): boolean {
    if (!this.registry.has(instanceId)) return false;
    const status = this.registry.status(instanceId);
    return status === "running" || status === "starting";
  }

  /**
   * Claim the one turn slot for a session, or report it already taken.
   *
   * `busy()` alone is only a probe, and a caller cannot dispatch straight after
   * it — an HTTP handler still has a request body to read, which for a
   * multipart turn is tens of megabytes and many milliseconds during which a
   * second follow-up passes the same probe. Both would then dispatch, and the
   * 409 the AG-UI client relies on to keep its turn state coherent never
   * happens.
   *
   * Reserving flips the status in the SAME tick as the test, so of two racing
   * turns exactly one wins. Nothing subscribes to the status event, so the
   * early "starting" is visible only to `busy()` and the session list.
   *
   * Returns a function that gives the slot back, for a turn abandoned before
   * dispatch (a malformed body, a busted limit, a failed dispatch) — without it
   * the session would sit at "starting" with nothing running and refuse every
   * later turn with a 409.
   */
  reserveTurn(instanceId: string): (() => void) | null {
    if (this.busy(instanceId)) return null;
    const previous = this.registry.has(instanceId) ? this.registry.status(instanceId) : null;
    this.registry.ensure(instanceId);
    this.registry.setStatus(instanceId, "starting");
    let released = false;
    return () => {
      // Only ever undoes OUR reservation: once the turn has started, its own
      // status transitions own the slot and must not be rolled back.
      if (released || this.registry.status(instanceId) !== "starting") return;
      released = true;
      if (previous) this.registry.setStatus(instanceId, previous);
    };
  }

  has(instanceId: string): boolean {
    return this.registry.has(instanceId);
  }

  /** Start a NEW session: mint an id, create its workspace, run turn 1. */
  async startSession(opts: TurnOpts, hooks?: TurnHooks): Promise<string> {
    const instanceId = `sess_${randomUUID()}`;
    this.registry.ensure(instanceId);
    this.registry.setMeta(instanceId, {
      kind: "browser",
      userId: opts.userKey,
      title: opts.prompt.slice(0, 80),
      ...opts.meta,
    });
    // Create the workspace BEFORE returning even in background mode. It is one
    // memoized store round-trip, and it keeps the likeliest startup failure
    // (no volume, store unreachable) a synchronous error the caller can answer
    // with a 5xx — rather than a session that exists, streams nothing, and has
    // to explain itself over SSE.
    await this.workspaceFor(instanceId);
    await this.dispatchTurn(instanceId, opts, hooks);
    return instanceId;
  }

  /**
   * Run a turn on an existing (or externally keyed, e.g. a Slack thread)
   * session. Creates the registry entry if the caller hasn't.
   */
  async continueSession(instanceId: string, opts: TurnOpts, hooks?: TurnHooks): Promise<void> {
    this.registry.ensure(instanceId);
    if (opts.meta) this.registry.setMeta(instanceId, opts.meta);
    await this.dispatchTurn(instanceId, opts, hooks);
  }

  /**
   * Run a turn, awaiting it or not according to `opts.background`.
   *
   * The background path still reports every failure the awaited path does —
   * `runTurn` emits the terminal AG-UI event itself before rethrowing, so the
   * client learns of an error over the stream it is already watching. The catch
   * here only stops the rethrow becoming an unhandled rejection, which in
   * current Node would take the whole process down.
   *
   * `registry.ensure` has already set the status to "starting", and `busy()`
   * counts "starting", so a follow-up that races this still gets its 409.
   */
  private async dispatchTurn(instanceId: string, opts: TurnOpts, hooks?: TurnHooks): Promise<void> {
    if (!opts.background) return this.runTurn(instanceId, opts, hooks);
    void this.runTurn(instanceId, opts, hooks).catch((e) => {
      console.warn(`[runner] background turn failed for ${instanceId}: ${(e as Error).message}`);
    });
  }

  /**
   * Run ONE turn.
   *
   * Order matters: the session's context (workspace, freshly-resolved GitHub
   * token, repo binding) must be published BEFORE dispatch, because the agent
   * render reads it synchronously — see agents/session-env.ts.
   */
  private async runTurn(instanceId: string, opts: TurnOpts, hooks?: TurnHooks): Promise<void> {
    if (opts.prepare) {
      const prepared = await this.prepareTurn(instanceId, opts.prepare, hooks);
      if ("reply" in prepared) return;
      opts = { ...opts, prepare: undefined, repo: prepared.repo };
    }
    this.registry.setStatus(instanceId, "running");

    // BEFORE any of the work below, because this is what `failTurn` needs to
    // report a failure. Everything from here to `dispatch` — resolving a token,
    // cloning the repo — used to throw with no translator registered, so
    // `flushRun` found no session and emitted nothing at all. Awaited, that was
    // survivable (the caller got a 500); backgrounded it would strand the client
    // on a stream that never says anything.
    //
    // One translator per session (it carries the AG-UI run/message state across
    // turns); usage and turn counts reset per delivery, which is the unit the
    // run record describes.
    this.sessions.set(instanceId, {
      translator: this.sessions.get(instanceId)?.translator ?? new Translator({ includeRawEvent: false }),
      hooks,
      usage: emptyUsage(),
      turns: 0,
      model: null,
      startedAt: Date.now(),
    });

    try {
      await this.runTurnInner(instanceId, opts, hooks);
    } catch (e) {
      // A local read cancellation (supersede) is not a failure: the durable
      // abort is what stops the work and the observer already emitted the
      // settlement.
      if (hooks?.signal?.aborted) return;
      // Report ONCE, here, whatever stage failed — then rethrow so an awaiting
      // caller (messaging) still sees it. The background caller swallows it,
      // having already had it delivered over the stream.
      //
      // Flue wraps a turn failure, so the reason sits in a `cause` — which is
      // how a hit sandbox cap reached the user as a bare `AGENT_ERROR`.
      this.failTurn(instanceId, explainSandboxFailure(e) ?? (e as Error).message);
      throw e;
    }
  }

  private async runTurnInner(instanceId: string, opts: TurnOpts, hooks?: TurnHooks): Promise<void> {
    const cwd = await this.workspaceFor(instanceId);
    const githubApp = getGitHubApp();
    if (githubApp && opts.repo) {
      const access = await githubApp.checkAccess(opts.requester, opts.repo);
      if (!access.ok) throw new RepoAccessDeniedError(access.message);
    }
    const github: TurnGitHub = githubApp ? await githubApp.forTurn(opts.repo) : {};
    const githubToken = github.token;
    const shellToken = shellTokenFor(opts.requester, githubToken);
    const gitIdentity = github.gitIdentity;

    // Clone the bound repo (if any) before the model sees the workspace, so the
    // checkout is simply "already there" rather than a first-turn tool call.
    // Root the sandbox at the repo whenever we know one: bound up front with
    // `work on`, or cloned by the agent on an earlier turn. Rooting at the
    // workspace instead leaves the repo one level down, where Flue's workspace
    // discovery does not look — which is how a session ends up never seeing the
    // project's AGENTS.md.
    const mode = sandboxMode();
    let sandboxCwd = cwd;
    let remote: SessionEnvRemote | undefined;

    // Routed here, not at the HTTP edge: a non-image upload has to land where
    // the agent's tools look, which the branches below settle.
    const routedUploads = opts.uploads?.length ? routeUploads(opts.uploads) : null;

    if (mode !== "local") {
      // The checkout lives outside this process. A container address doubles as
      // the discriminator below: non-null is exactly container mode.
      const containerUrl = mode === "container" ? sandboxHost() : null;
      if (mode === "container" && !containerUrl) {
        throw new Error(
          "ADA_SANDBOX=container but KNOWLEDGE_SANDBOX_HOST is unset. Refusing to fall back to the " +
            "in-process sandbox, which would run the model's commands in the control plane.",
        );
      }
      const token = process.env.SANDBOX_TOKEN;
      const env = sandboxEnv({ githubToken: shellToken, gitIdentity });

      // On first need only: a turn with no repo and no uploads never touches it.
      let driver: SandboxDriver | undefined;
      const sandboxDriver = (): SandboxDriver =>
        (driver ??= containerUrl
          ? remoteSandboxDriver({ baseUrl: containerUrl, id: instanceId, token, env })
          : astroSandboxDriver({ id: instanceId, env }));

      let subdir: string | undefined = opts.repo ? undefined : getCheckoutDir(instanceId);

      // Attach BEFORE the turn rather than letting Flue do it on the first tool
      // call, so a slow one can be reported while it happens — a first attach
      // installs the declaration, which takes minutes, and the thread would
      // otherwise sit silent for all of it. Flue's own attach later is a cache
      // hit inside the client, keyed by sandbox name.
      //
      // ONLY WHEN THE TURN WILL USE IT. "What is the retry policy?" needs no
      // sandbox, and making it wait on one — or hold a slot against a cap of
      // 20 per deployment — would be a cost with nothing bought. A turn that
      // asks for a repo, carries uploads, or resumes into an existing checkout
      // is going to touch it; one that does none of those may never, and if it
      // does, Flue attaches on the first tool call exactly as before.
      const willUseSandbox = Boolean(opts.repo || routedUploads?.files.length || subdir);
      if (!containerUrl && willUseSandbox) {
        await this.warmSandbox(instanceId, astroSandboxDriver({ id: instanceId, env }));
      }

      if (opts.repo) {
        subdir = (await ensureRepoInSandbox(sandboxDriver(), opts.repo, { githubToken })).dir;
      }
      if (routedUploads?.files.length) {
        await writeUploadsRemote(sandboxDriver(), routedUploads.files, subdir);
      }
      remote = containerUrl
        ? { kind: "container", baseUrl: containerUrl, token, subdir }
        : { kind: "astro", subdir };
    } else if (opts.repo) {
      sandboxCwd = (await ensureRepo(cwd, opts.repo, { githubToken })).dir;
    } else {
      // Always relative to the workspace now — `checkout_repo` clones through
      // the agent's own sandbox, so it names a directory rather than a
      // control-plane path.
      const checkout = getCheckoutDir(instanceId);
      if (checkout) sandboxCwd = ensureWorkspace(join(cwd, checkout));
    }

    // After the local branches above have settled sandboxCwd, so the files land
    // in the directory the agent is actually rooted at (the checkout when there
    // is one, the workspace otherwise) and `uploads/<name>` resolves for it.
    if (mode === "local" && routedUploads?.files.length) {
      writeUploadsLocal(sandboxCwd, routedUploads.files);
    }

    setSessionEnv(instanceId, {
      modelRef: resolveModel().ref,
      // Read from the registry rather than from `opts.meta`, which a browser
      // FOLLOW-UP does not send — deriving it from the turn would make Ada
      // verbose again on every message after the first.
      surface: this.registry.kind(instanceId) ?? "browser",
      cwd: sandboxCwd,
      remote,
      sandboxEnv: sandboxEnv({ githubToken: shellToken, gitIdentity }),
      githubConfigured: githubApp != null,
      githubConnected: Boolean(githubToken),
      githubShell: Boolean(shellToken),
      githubApp: github.app,
      repo: opts.repo,
      userId: opts.userId,
      requester: opts.requester,
    });

    // Hold a concurrency slot so N live threads don't run N agent loops and
    // exhaust the container; excess turns queue.
    await runLimiter.run(async () => {
      const handle = init(Ada, { id: instanceId });
      const onAbort = () => void handle.abort().catch(() => {});
      hooks?.signal?.addEventListener("abort", onAbort, { once: true });
      try {
        // A bare string stays a bare string: Flue treats it as
        // `{ kind: 'user', body }`, and a turn with no attachments must produce
        // exactly the delivery it always did.
        const receipt = await handle.dispatch(
          routedUploads
            ? {
                message: {
                  kind: "user",
                  body: describeUploads(opts.prompt, routedUploads),
                  attachments: routedUploads.attachments,
                },
              }
            : opts.prompt,
        );
        await handle.read(receipt, { signal: hooks?.signal });
        // Belt and braces: if `submission_settled` never reached the observer,
        // close the AG-UI run here rather than leaving a client waiting on a
        // run that will never end.
        this.flushRun(instanceId, "completed");
      } finally {
        hooks?.signal?.removeEventListener("abort", onAbort);
      }
    });
  }

  /**
   * Report a failed turn to whoever is watching the stream.
   *
   * Uses `failRun` rather than `flush` because the two cover different cases:
   * `flush` closes a run that IS open, and does nothing otherwise, which is
   * exactly wrong for a turn that died before the model was reached. `failRun`
   * opens one so the client gets RUN_STARTED -> RUN_ERROR instead of silence.
   */
  private failTurn(instanceId: string, message: string): void {
    const live = this.sessions.get(instanceId);
    if (live) {
      for (const agui of live.translator.failRun(message)) {
        this.registry.append(instanceId, agui);
        live.hooks?.onAguiEvent?.(agui);
      }
    }
    this.registry.setStatus(instanceId, "errored");
  }

  /**
   * Wait for the sandbox, telling the user if it is taking a while.
   *
   * Silent when the sandbox is already up, which is the common case — the
   * notice only fires if attach is still going after a few seconds, so a warm
   * conversation says nothing.
   */
  private async warmSandbox(instanceId: string, driver: AstroDriver): Promise<void> {
    const notify = setTimeout(() => {
      this.emit(instanceId, {
        type: "CUSTOM",
        name: "sandbox_warming",
        value: { message: "Starting your sandbox — a first run installs its toolchain, so this takes a few minutes." },
      });
    }, SANDBOX_WARMING_NOTICE_MS);
    try {
      await driver.attach();
    } finally {
      clearTimeout(notify);
    }
  }

  /** Run `prepare`; when it answers with text, publish that as a complete run with no model call. */
  private async prepareTurn(
    instanceId: string,
    prepare: NonNullable<TurnOpts["prepare"]>,
    hooks?: TurnHooks,
  ): Promise<{ reply: string } | { repo: RepoSpec }> {
    const translator = this.sessions.get(instanceId)?.translator ?? new Translator({ includeRawEvent: false });
    this.sessions.set(instanceId, { translator, hooks, usage: emptyUsage(), turns: 0, model: null, startedAt: Date.now() });
    let prepared: { reply: string } | { repo: RepoSpec };
    try {
      prepared = await prepare(instanceId);
    } catch (e) {
      this.failTurn(instanceId, (e as Error).message);
      throw e;
    }
    if ("reply" in prepared) {
      for (const event of translator.replyRun(instanceId, prepared.reply)) this.emit(instanceId, event);
      this.registry.setStatus(instanceId, "finished");
    }
    return prepared;
  }

  /** Record an event and hand it to the live listener, as the failure path does. */
  private emit(instanceId: string, event: AguiEvent): void {
    this.registry.append(instanceId, event);
    this.sessions.get(instanceId)?.hooks?.onAguiEvent?.(event);
  }

  /** Emit a terminal AG-UI event if the delivery did not produce one itself. */
  private flushRun(instanceId: string, outcome: "completed" | "failed", message?: string): void {
    const live = this.sessions.get(instanceId);
    if (!live) return;
    for (const agui of live.translator.flush(outcome, message)) {
      this.registry.append(instanceId, agui);
      live.hooks?.onAguiEvent?.(agui);
    }
  }

  /** The writable workspace for a session, reused across turns and self-healing. */
  private async workspaceFor(instanceId: string): Promise<string> {
    const cached = this.workspaces.get(instanceId);
    if (cached) return ensureWorkspace(cached);
    // A container restart loses the in-memory map but not necessarily the disk,
    // so consult the store before minting a fresh directory.
    const stored = (await this.store.kvGet(WS_NS, instanceId)) as string | null;
    const cwd = stored ? ensureWorkspace(stored) : createWorkspace();
    if (cwd !== stored) await this.store.kvPut(WS_NS, instanceId, cwd);
    this.workspaces.set(instanceId, cwd);
    return cwd;
  }

  /** Drop all server-side state for a session. Returns false if it was unknown. */
  async delete(instanceId: string): Promise<boolean> {
    const existed = this.registry.delete(instanceId);
    this.sessions.delete(instanceId);
    clearSessionEnv(instanceId);
    clearGateState(instanceId);
    removeWorkspace(this.workspaces.get(instanceId));
    this.workspaces.delete(instanceId);
    await this.store.kvDelete(WS_NS, instanceId);
    return existed;
  }
}

const WS_NS = "conv_workspace";

/** The token a turn's shell holds. A person's pushes go through push_branch, which checks access. */
export function shellTokenFor(requester: Requester | undefined, token: string | undefined): string | undefined {
  return requester?.kind === "room" ? token : undefined;
}
