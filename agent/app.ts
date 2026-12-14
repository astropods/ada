/**
 * Application entry — the project's route map.
 *
 *   GET  /                         -> built-in AG-UI test client (public/index.html)
 *   POST /sessions {prompt,...}    -> {sessionId} (starts a new multi-turn session)
 *   POST /sessions/:id/messages    -> continue a session with a follow-up turn
 *                                     (both take JSON, or multipart with files)
 *   DELETE /sessions/:id           -> drop a session (log, workspace, Flue state)
 *   GET  /sessions/:id/events      -> SSE AG-UI stream; honours Last-Event-ID
 *   GET  /conversations            -> list handled conversations (admin-gated)
 *   GET  /api/whoami               -> { userId, email, admin, github... }
 *   GET  /api/github/repos         -> { connected, installations: [...], appSlug }
 *   ALL  /github-app/*             -> the GitHub App's setup page (admin-gated, SDK-served)
 *   ALL  /agents/ada/*             -> Flue's native agent routes (see below)
 *
 * Two front doors, deliberately. `/sessions/*` is Ada's own AG-UI-over-SSE
 * contract, which `public/index.html`, the messaging adapter, and external
 * AG-UI clients (CopilotKit et al.) speak — it is preserved verbatim across the
 * Flue rewrite. `/agents/ada/*` is Flue's native router, mounted alongside so
 * `@flue/sdk` clients and Flue tooling work out of the box. Both address the
 * SAME durable instances by id, so a session started over one is readable over
 * the other.
 *
 * Ada works on GitHub as its own GitHub App (auth/github-app.ts). The setup
 * page under /github-app is served by @astropods/github-appsdk and gated on
 * `mayAdminister`: an admin (ADMIN_EMAILS, matched against the ALB-verified
 * email), or any authorized user when no admin list is set.
 *
 * SCAFFOLD skeleton — CSRF-state GC, cookie signing, token encryption-at-rest,
 * backpressure, and session GC are marked TODO.
 */

import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { Hono, type Context } from "hono";
import { getCookie, setCookie } from "hono/cookie";
import { createAgentRouter } from "@flue/runtime/routing";
import type { FlueEvent } from "@flue/runtime";
import { Ada } from "./agents/ada.ts";
import { Translator } from "./translate/translator.ts";
import { describeAuth } from "./config/model.ts";
import { bodyLimit } from "hono/body-limit";
import { SessionRegistry } from "./session/registry.ts";
import { SessionRunner, type TurnOpts } from "./session/runner.ts";
import { bindRepo, boundRepo, parseWorkOn, unbindRepo } from "./session/work-on.ts";
import { isSignInDirective, signInMessage } from "./auth/sign-in.ts";
import { startWorkspaceGc } from "./session/workspace.ts";
import {
  checkUploadLimits,
  MAX_REQUEST_BYTES,
  MAX_UPLOAD_FILES,
  type UploadInput,
} from "./session/uploads.ts";
import { installTelemetry } from "./telemetry/otel.ts";
import { InMemoryResultStore } from "./persistence/results.ts";
import { createStore, type Store } from "./store/index.ts";
import { persistenceMode } from "./db.ts";
import { describePg } from "./store/pg-config.ts";
import { describeSandbox } from "./session/sandbox-mode.ts";
import {
  CHAT_SIGN_IN_PATH,
  configureGitHubApp,
  getGitHubApp,
  githubConfigError,
  SETUP_PATH,
  type AdaGitHubApp,
  type AppStatusSummary,
} from "./auth/github-app.ts";
import { isAdmin, adminListConfigured, describeAdmin } from "./auth/setup.ts";
import type { Requester } from "./auth/repo-access.ts";
import { resolveBaseUrl } from "./auth/base-url.ts";
import { buildWatchUrl, getServerSecret, verifyLinkClaims, WATCH_TTL_MS } from "./auth/connect.ts";
import { Authorizer, oidcIdentity, oidcEmail, tokenKind, type AuthzResult } from "./auth/authz.ts";
import { SSE_HEADERS, frameLogged, sseHeartbeat, parseLastEventId } from "./transport/sse.ts";
import { chatSignInPage, render401, renderPage } from "./transport/pages.ts";

const PUBLIC_DIR = join(dirname(fileURLToPath(import.meta.url)), "..", "public");

/* ---------------- shared runtime ---------------- */

export const registry = new SessionRegistry();
const resultStore = new InMemoryResultStore();

/** Manual-authz client: resolves the platform user id the sidecar keys chat on. */
const authorizer = new Authorizer();

let store: Store;
let runner: SessionRunner;

/**
 * One-time process bootstrap.
 *
 * Kicked off eagerly at module scope AND awaited by every request. Both,
 * deliberately:
 *
 *   - Eagerly, because the messaging sidecar registers in here. A deploy whose
 *     traffic arrives over Slack rather than HTTP would otherwise never
 *     register, and chat would silently never work.
 *   - Awaited per request, because the eager call is fire-and-forget: a request
 *     that lands mid-boot must still see a resolved `store`/`runner`.
 *
 * NOT a top-level `await`: Vite's generated entry imports this module before
 * the server listens, and blocking module evaluation on a Postgres connection
 * would turn a slow database into a failure to start at all.
 */
let booted: Promise<void> | null = null;
function boot(): Promise<void> {
  booted ??= (async () => {
    // NB: providers are registered at agent-module scope (agents/ada.ts), which
    // this module imports — so they are already in place by the time any route
    // can run, on every entry point including `flue run`.
    // Registered globally, before any agent can run, so it covers sessions
    // driven through Flue's native routes as well as our own.
    await installTelemetry();
    store = await createStore();
    const github = configureGitHubApp({ authorize: mayAdministerRequest });
    await getServerSecret(store); // stable HMAC secret for watch links
    runner = new SessionRunner(registry, store, resultStore);
    runner.start();

    console.log(`[ada] ${describeAuth()}`);
    // "Where do the model's commands run" is the first thing to check.
    console.log(`[ada] sandbox: ${describeSandbox()}`);
    console.log(`[ada] web authz: ${authorizer.describe()}`);
    // Never silent: "anyone unauthenticated is admin here" has to be visible.
    console.log(`[ada] admin: ${describeAdmin()}`);
    console.log(
      persistenceMode() === "postgres"
        ? `[ada] conversations: postgres ${describePg()} — durable across restarts`
        : "[ada] conversations: sqlite — NOT durable across a restart unless WORKSPACE_ROOT is a volume",
    );
    console.log(`[ada] github: ${github}`);
    await startMessaging();
    // Reclaim idle per-thread workspaces so multi-repo checkouts don't fill the disk.
    startWorkspaceGc();
  })();
  return booted;
}

/** Accessors for modules wired after boot (the messaging adapter). */
export function getRunner(): SessionRunner {
  return runner;
}
export function getStore(): Store {
  return store;
}

/* ---------------- messaging (web / Slack via the sidecar) ---------------- */

/**
 * Register Ada as an AgentAdapter with the platform's messaging sidecar so
 * users can converse over Slack / web chat. The sidecar injects
 * GRPC_SERVER_ADDR only when `agent.interfaces.messaging: true` is deployed;
 * outside that there is nothing to bind to, so this is a no-op.
 * `@astropods/adapter-core` and the adapter are imported dynamically so the
 * process runs without the package present.
 */
async function startMessaging(): Promise<void> {
  if (!process.env.GRPC_SERVER_ADDR) {
    console.log("[ada] messaging: no GRPC_SERVER_ADDR — sidecar not attached, Slack/web chat off");
    return;
  }
  try {
    const { serve } = (await import("@astropods/adapter-core")) as {
      serve: (adapter: unknown, options?: unknown) => void;
    };
    const { AdaMessagingAdapter } = await import("./messaging/adapter.ts");
    // The runner already mirrors every turn into the shared registry, so
    // Slack/web conversations show up in the frontend's review UI unaided.
    serve(new AdaMessagingAdapter(store, runner));
    console.log("[ada] messaging: registered adapter with sidecar (web/slack)");
  } catch (e) {
    console.warn(`[ada] messaging: adapter not started: ${(e as Error).message}`);
  }
}

/* ---------------- identity ---------------- */

/** Any Hono handler context — the identity helpers don't care about the route. */
type Ctx = Context;

interface Identity {
  allowed: boolean;
  userKey: string;
  userId: string | null;
  email: string;
}

/** Return the stable client id, minting + setting the cookie if absent. */
function ensureUid(c: Ctx): string {
  const existing = getCookie(c, "bridge_uid");
  if (existing) return existing;
  const uid = randomUUID();
  // TODO: sign the cookie so a client can't spoof another user's identity.
  setCookie(c, "bridge_uid", uid, {
    httpOnly: true,
    path: "/",
    sameSite: "Lax",
    maxAge: 31536000,
  });
  return uid;
}

/**
 * Resolve the identity a browser request acts as, keyed the SAME way chat is.
 *
 * In a deployment the ALB injects `x-amzn-oidc-identity`; we run it through the
 * manual-authz endpoint and use the returned platform `user_id` — the exact key
 * the messaging sidecar uses (StreamOptions.userId). So a GitHub token connected
 * over chat is found here for the same person, and vice versa.
 *
 * Locally (no ASTRO_AUTHZ_TOKEN / no ALB headers) authorize() is a no-op allow
 * with no userId, and we fall back to the bridge_uid cookie so dev isn't blocked.
 * `allowed:false` means the grants table denied this user — callers should
 * refuse rather than fall back.
 */
async function resolveIdentity(c: Ctx): Promise<Identity> {
  const headers = Object.fromEntries(c.req.raw.headers) as Record<string, string>;
  const identityId = oidcIdentity({ headers });
  const email = oidcEmail({ headers });
  let authz: AuthzResult;
  try {
    authz = await authorizer.authorize(identityId);
  } catch {
    // Fail closed, matching the sidecar: an authz error is a denial.
    return { allowed: false, userKey: "", userId: null, email };
  }
  if (!authz.allowed) return { allowed: false, userKey: "", userId: authz.userId ?? null, email };
  const userId = authz.userId ?? (identityId || null);
  // Prefer the resolved platform id; fall back to the cookie for local dev /
  // anonymous so those requests still have a stable per-browser token key.
  return { allowed: true, userKey: userId ?? ensureUid(c), userId, email };
}

/** The person a browser turn is for, keyed as chat keys them so one sign-in serves both. */
function browserRequester(id: Identity): Requester {
  const who = id.userId
    ? `Astropods user ${id.userId}${id.email ? ` (${id.email})` : ""}`
    : `anonymous browser ${id.userKey}`;
  return { kind: "person", key: id.userKey, label: `${who} in Ada's web app at ${resolveBaseUrl()}`, private: true };
}

/** Admin gate: an admin email, or no admin list configured. */
function mayAdminister(id: { allowed: boolean; email: string }): boolean {
  return id.allowed && (isAdmin(id.email) || !adminListConfigured());
}

/** Admin gate for cross-user views. */
const mayViewOthers = (id: Identity): boolean => mayAdminister(id);

/** `mayAdminister` for a bare Request, which is all the GitHub App SDK hands `authorize`. */
async function mayAdministerRequest(req: Request): Promise<boolean> {
  const headers = Object.fromEntries(req.headers) as Record<string, string>;
  try {
    const authz = await authorizer.authorize(oidcIdentity({ headers }));
    return mayAdminister({ allowed: authz.allowed, email: oidcEmail({ headers }) });
  } catch {
    return false;
  }
}

/**
 * Whether `id` may address the session `sessionId` — read it, drive it, delete
 * it. `id.allowed` says the caller may use Ada at all; this says WHOSE
 * conversations they may touch.
 *
 * Being authorized is not the same as being the owner. Session ids are the
 * only thing standing between one authorized user and another's conversation,
 * and a session carries a repo checkout, that user's GitHub identity, and their
 * private-repo content.
 *
 * An UNKNOWN session passes, so the caller answers 404 rather than 403. That
 * keeps "no such session" distinguishable from "not yours" for a user's own
 * tooling, and matches what /events already did.
 *
 * A session with no recorded owner falls back to the admin gate. Those come
 * from paths that predate the meta rather than from a known user, so treating
 * them as nobody's (deniable to non-admins) is the safe reading.
 */
function maySession(sessionId: string, id: Identity): boolean {
  if (!id.allowed) return false;
  if (!registry.has(sessionId)) return true; // let the caller 404
  // Slack/web conversations belong to other users by construction.
  if (registry.kind(sessionId) === "slack") return mayViewOthers(id);
  const owner = registry.owner(sessionId);
  if (!owner) return mayViewOthers(id);
  return owner === id.userKey || mayViewOthers(id);
}

/* ---------------- app ---------------- */

const app = new Hono();

// Every request boots the runtime once. Cheap after the first.
app.use("*", async (c, next) => {
  await boot();
  await next();
});

/* ---------------- Flue's native agent routes ---------------- */

/**
 * `@flue/sdk` clients and Flue tooling talk to /agents/ada/:id. Ada's own
 * AG-UI routes below address the same durable instances.
 *
 * THAT is why this needs a gate. The router was mounted bare while every
 * /sessions/* route resolved an identity and checked it, so the native path was
 * an unauthenticated way to reach exactly the same conversations the AG-UI path
 * gates — read them, drive them, and act as their owner's GitHub identity.
 *
 * Restricted to `mayViewOthers` (an admin, or any authorized user when no admin
 * list is configured) rather than to per-session ownership, deliberately. The
 * session registry that would answer "who owns this instance?" is IN-MEMORY
 * while Flue's instances are DURABLE, so after a restart a live Slack
 * conversation is absent from the registry and an ownership check would read as
 * "unknown, allow". An admin gate does not depend on that. It is also the
 * conservative direction: it can only ever grant less than the AG-UI routes.
 *
 * Neither the built-in client nor the test suite uses this router, so the gate
 * costs nothing today; local dev and no-admin-list deployments still pass, the
 * same posture as /conversations.
 */
const gateNativeRouter = async (c: Ctx, next: () => Promise<void>): Promise<Response | void> => {
  const id = await resolveIdentity(c);
  if (!id.allowed) return c.text("forbidden", 403);
  if (!mayViewOthers(id)) return c.text("forbidden", 403);
  await next();
};
app.use("/agents/ada", gateNativeRouter);
app.use("/agents/ada/*", gateNativeRouter);

/**
 * The native router may READ a conversation. It may not START a turn.
 *
 * `POST /agents/ada/:id` is Flue's prompt dispatch, and it renders the agent
 * WITHOUT going through SessionRunner. `session-env.ts` is process-local and
 * published by the runner immediately before it dispatches, so a render that
 * skips the runner finds nothing and falls back to `fallbackEnv()` — which,
 * before this, meant `local({ cwd: process.cwd() })`. A turn dispatched here
 * ran the model's shell and file tools in the CONTROL PLANE container, on its
 * own source tree, with no per-conversation workspace and none of the sandbox
 * isolation — even with a sandbox container deployed.
 *
 * Chose to REFUSE rather than to wire the setup into this path. Publishing a
 * session env here would fix the isolation and still leave native dispatch
 * bypassing the concurrency limiter, the translator and its registry mirroring
 * (so no AG-UI stream, no SSE, no conversation-review record) and the run
 * records. That is a second, half-instrumented way to run a turn — which is the
 * kind of divergence that produced this bug in the first place. One supported
 * path, and it is the one that sets up isolation.
 *
 * Everything the router is documented for still works: reading the same durable
 * instances (`GET|HEAD /:id`), aborting (`POST /:id/abort`) and attachment reads
 * are all untouched. Only prompt dispatch is refused, and nothing in this repo
 * used it. Registered BEFORE `app.route` so it wins for this exact method and
 * path; `:id` matches a single segment, so `/:id/abort` is unaffected.
 */
app.post("/agents/ada/:id", (c) =>
  c.json(
    {
      error: "native prompt dispatch is not supported",
      detail:
        "Starting a turn here would run the agent's tools in the control-plane " +
        "container with no sandbox isolation, because this path does not go through " +
        "the session runner. Use POST /sessions to start a conversation, or " +
        "POST /sessions/:id/messages to continue one; both stream over " +
        "GET /sessions/:id/events. Reading a conversation through " +
        "GET /agents/ada/:id still works.",
    },
    405,
  ),
);
app.route("/agents/ada", createAgentRouter(Ada));

/* ---------------- static client ---------------- */

const WATCH_COOKIE = "ada_watch";

/**
 * Whether this browser may watch `sessionId`.
 *
 * TWO THINGS MUST AGREE: a signed token naming the conversation, and a signed-in
 * platform identity matching the user it was minted for. The token alone is a
 * bearer credential, and a link posted in a Slack thread is visible to everyone
 * in it — so the token bounds WHAT a holder can reach and the identity bounds
 * WHO. Requiring both means a link forwarded to a colleague does nothing for
 * them; they are sent to sign in, and then refused because it is not theirs.
 *
 * The two ids are the same by construction: the authorize call returns the
 * platform user id the sidecar keys chat on, which is what the token carries.
 *
 * Off a deployment there is no ALB and so no identity to match, exactly as with
 * `isAdmin` — local runs are already ungated, so the token alone stands.
 *
 * Read-only by construction: only `GET /` and the event stream consult this.
 * Driving or deleting a session never does, so a grant cannot do either.
 */
async function watchGrant(c: Ctx, sessionId?: string): Promise<boolean> {
  const claims = verifyLinkClaims(getCookie(c, WATCH_COOKIE), "watch", await getServerSecret(store));
  if (!claims?.sessionId) return false;
  if (sessionId !== undefined && claims.sessionId !== sessionId) return false;
  return watcherIsOwner(await resolveIdentity(c), claims.userId);
}

/** The signed-in viewer is the user a watch token was minted for. */
function watcherIsOwner(id: Identity, mintedFor: string): boolean {
  if (tokenKind() !== "deploy") return true;
  return id.allowed && id.userId === mintedFor;
}

/**
 * Follow a turn from chat. Trades the link for a cookie and opens the client.
 *
 * The cookie carries the same token, so the grant survives a reload without
 * leaving a bearer token in the address bar for the rest of the session.
 */
app.get("/watch", async (c) => {
  const token = c.req.query("link") ?? "";
  const claims = verifyLinkClaims(token, "watch", await getServerSecret(store));
  if (!claims?.sessionId) return c.html(render401(), 401);
  // Refuse here as well as at the grant, so someone handed the link is told
  // now rather than after a redirect into an empty client.
  if (!watcherIsOwner(await resolveIdentity(c), claims.userId)) return c.html(render401(), 401);
  setCookie(c, WATCH_COOKIE, token, {
    httpOnly: true,
    path: "/",
    sameSite: "Lax",
    maxAge: Math.floor(WATCH_TTL_MS / 1000),
  });
  return c.redirect(`/?watch=${encodeURIComponent(claims.sessionId)}`);
});

app.get("/", async (c) => {
  ensureUid(c); // establish client identity on first load
  // Gate the UI itself: a request the grants table denies never sees the app
  // shell — it gets the themed 401 instead. Local dev / anonymous-with-`anyone`
  // resolve as allowed, so they still load normally.
  const { allowed } = await resolveIdentity(c);
  if (!allowed && !(await watchGrant(c))) return c.html(render401(), 401);
  try {
    return c.html(readFileSync(join(PUBLIC_DIR, "index.html"), "utf8"));
  } catch {
    return c.text("client not found", 404);
  }
});
app.get("/index.html", (c) => c.redirect("/"));

/* ---------------- sessions ---------------- */

const DEFAULT_TITLE_LEN = 80;

/**
 * Read `{ prompt, uploads }` from a turn request, in either encoding.
 *
 * JSON stays the contract for a plain prompt — the messaging adapter, external
 * AG-UI clients and every existing test speak it, and a turn with no files must
 * keep producing byte-identical requests. Multipart is added ALONGSIDE it,
 * chosen by content-type, purely so the browser can attach files without
 * base64-inflating them by a third into a JSON body.
 *
 * Returns an error string instead of throwing: every caller turns it straight
 * into a 4xx, and the limit messages are written to be shown to the user.
 */
async function readTurnRequest(
  c: Context,
): Promise<{ prompt: string; uploads: UploadInput[] } | { error: string }> {
  const contentType = c.req.header("content-type") ?? "";

  if (!contentType.includes("multipart/form-data")) {
    const body = await c.req.json<{ prompt?: string }>().catch(() => ({}) as { prompt?: string });
    if (!body.prompt) return { error: "prompt required" };
    return { prompt: body.prompt, uploads: [] };
  }

  // `all: true` so repeated `files` parts arrive as an array rather than the
  // last one winning — attaching three files and silently sending one is the
  // failure this flag exists to avoid.
  const form = await c.req.parseBody({ all: true }).catch(() => null);
  if (!form) return { error: "malformed multipart body" };

  const prompt = typeof form.prompt === "string" ? form.prompt : "";
  if (!prompt) return { error: "prompt required" };

  const parts = form.files;
  const list = (Array.isArray(parts) ? parts : parts ? [parts] : []).filter(
    (f): f is File => typeof f === "object" && f !== null && "arrayBuffer" in f,
  );
  if (list.length > MAX_UPLOAD_FILES) {
    // Rejected before the parts are copied into our own buffers. Note this is
    // not a memory guard: `parseBody` has already read the whole body, so the
    // real ceiling on an oversized request is whatever fronts this process.
    return { error: `too many files — ${list.length} attached, limit is ${MAX_UPLOAD_FILES}` };
  }

  const uploads: UploadInput[] = [];
  for (const f of list) {
    uploads.push({
      filename: f.name,
      mimeType: f.type,
      bytes: new Uint8Array(await f.arrayBuffer()),
    });
  }
  const limit = checkUploadLimits(uploads);
  if (limit) return { error: limit };
  return { prompt, uploads };
}

/**
 * Outer ceiling on a turn request, ahead of any parsing.
 *
 * `checkUploadLimits` is the friendly limit — it names the file and the cap, so
 * the user can act on it — but it cannot run until `parseBody` has already
 * pulled the whole body into memory. This refuses on `Content-Length`, or by
 * counting the stream when there isn't one, before that happens.
 *
 * Deliberately ABOVE the per-message total, so a batch that busts the real
 * limit still gets the message that explains which file to drop rather than a
 * bare 413. Only a request too big to be worth reading at all lands here.
 */
const turnBodyLimit = bodyLimit({
  maxSize: MAX_REQUEST_BYTES,
  onError: (c) => c.text("attachments too large", 413),
});

/** A `work on` message binds the session's repository first; any other turn runs on the one bound. */
async function webTurn(sessionId: string | null, prompt: string, requester: Requester): Promise<Pick<TurnOpts, "prepare" | "repo">> {
  if (isSignInDirective(prompt)) return { prepare: async () => ({ reply: await signInMessage(requester) }) };
  const work = parseWorkOn(prompt);
  if (work) {
    return {
      prepare: async (conversationId) => {
        const binding = await bindRepo({ store, conversationId, spec: work.spec, requester });
        return binding.ok && work.rest ? { repo: binding.spec } : { reply: binding.message };
      },
    };
  }
  return { repo: sessionId ? await boundRepo(store, sessionId) : undefined };
}

app.post("/sessions", turnBodyLimit, async (c) => {
  // Resolve + authorize the caller the same way the sidecar does; the GitHub
  // token is keyed by the resolved platform id so git/gh act as the same
  // identity the user connected in chat.
  //
  // BEFORE the body is read, so an unauthorized caller cannot make us buffer
  // 50MB of attachments to be told no.
  const id = await resolveIdentity(c);
  if (!id.allowed) return c.text("forbidden", 403);
  const req = await readTurnRequest(c);
  if ("error" in req) return c.text(req.error, 400);
  try {
    const requester = browserRequester(id);
    const sessionId = await runner.startSession({
      prompt: req.prompt,
      uploads: req.uploads,
      userKey: id.userKey,
      userId: id.userId ?? undefined,
      requester,
      ...(await webTurn(null, req.prompt, requester)),
      meta: { kind: "browser", userId: id.userKey, title: req.prompt.slice(0, DEFAULT_TITLE_LEN) },
      // Answer as soon as the session exists; the turn streams over SSE. This
      // used to await the whole turn, so the client only got its id once there
      // was nothing left to stream and replayed a finished turn in one block.
      background: true,
    });
    return c.json({ sessionId }, 201);
  } catch (e) {
    return c.text(`run failed: ${(e as Error).message}`, 500);
  }
});

app.post("/sessions/:id/messages", turnBodyLimit, async (c) => {
  const sessionId = c.req.param("id");
  // AUTHORIZATION FIRST, before anything that reveals the session's state.
  // Driving another user's conversation is at least as serious as reading it:
  // the turn runs in their workspace, against their checkout, as their GitHub
  // identity. Same gate as /events and DELETE.
  //
  // The order matters beyond the check itself — this used to sit below the
  // existence and busy tests, so a non-owner probing ids still learned which
  // ones existed and which were mid-turn. `maySession` passes UNKNOWN sessions
  // through precisely so the 404 below still answers for them, which is what
  // lets the gate move up here without changing any status a legitimate caller
  // sees.
  const id = await resolveIdentity(c);
  if (!id.allowed) return c.text("forbidden", 403);
  if (!maySession(sessionId, id)) return c.text("forbidden", 403);
  if (!runner.has(sessionId)) return c.text("unknown session", 404);
  // Flue serializes concurrent deliveries to one instance, but the AG-UI client
  // relies on 409 to keep its own turn state coherent — so keep refusing here.
  // Ahead of the body read for the same reason as the authorization gate: a
  // turn we are going to refuse should not cost us the upload first.
  //
  // CLAIMED, not probed. The body read below takes real time for a multipart
  // turn, and a plain `busy()` test would let a second follow-up through that
  // window — both would dispatch and neither would see a 409.
  const release = runner.reserveTurn(sessionId);
  if (!release) return c.text("session busy", 409);
  // Every path from here must reach `release()`, including a throw: the body
  // read is not exception-free, and a leaked reservation is PERMANENT — the
  // session stays "starting", which `busy()` reads as busy forever.
  try {
    const req = await readTurnRequest(c);
    if ("error" in req) {
      release();
      return c.text(req.error, 400);
    }
    const requester = browserRequester(id);
    await runner.continueSession(sessionId, {
      prompt: req.prompt,
      uploads: req.uploads,
      userKey: id.userKey,
      userId: id.userId ?? undefined,
      requester,
      ...(await webTurn(sessionId, req.prompt, requester)),
      // Same reasoning as POST /sessions: a follow-up turn is just as long, and
      // the client is already watching the stream this will arrive on.
      background: true,
    });
    // The follow-up turn streams over the session's already-open SSE.
    return c.json({ sessionId }, 202);
  } catch (e) {
    // Safe after a successful dispatch too: `release` only rolls back a slot
    // still sitting at "starting", so it cannot take a live turn's.
    release();
    return c.text(`turn failed: ${(e as Error).message}`, 500);
  }
});

app.delete("/sessions/:id", async (c) => {
  const sessionId = c.req.param("id");
  const id = await resolveIdentity(c);
  if (!id.allowed) return c.text("forbidden", 403);
  // `allowed` alone let any authorized user destroy any session — its Flue
  // state and its workspace — by id. Deleting is the least recoverable thing
  // this API does, so it takes the same ownership gate as reading.
  if (!maySession(sessionId, id)) return c.text("forbidden", 403);
  const existed = await runner.delete(sessionId);
  await unbindRepo(store, sessionId);
  return c.body(null, existed ? 204 : 404);
});

app.get("/sessions/:id/events", async (c) => {
  const sessionId = c.req.param("id");
  if (!registry.has(sessionId)) return c.text("unknown session", 404);

  // Slack/web conversations belong to other users — gate their replay to
  // admins. Browser sessions were assumed to be "the viewer's own", which holds
  // for the viewer's OWN session and not for anyone else's: the id is the only
  // thing separating them. maySession keeps the Slack rule exactly as it was
  // and adds the ownership check for browser sessions, so this can only refuse
  // more than before, never less.
  // A watch grant stands in for identity, but only for THIS conversation: the
  // token names it, so a chat user following their own turn needs no platform
  // identity in the browser — and cannot reach anything else with it.
  if (!(await watchGrant(c, sessionId)) && !maySession(sessionId, await resolveIdentity(c))) {
    return c.text("forbidden", 403);
  }

  // Prefer the browser's Last-Event-ID header over the URL query param. On an
  // automatic EventSource reconnect the URL is unchanged (it may still carry
  // the initial ?lastEventId=-1), but the browser sends Last-Event-ID with the
  // last delivered seq — honour that so a reconnect resumes from the gap
  // instead of re-replaying the whole log (which duplicated the client's
  // timeline on every reconnect). The query param is the first-connect cursor.
  const headerSeq = parseLastEventId(c.req.header("last-event-id"));
  const q = c.req.query("lastEventId");
  const querySeq = q != null ? Number.parseInt(q, 10) : -1;
  const candidate = headerSeq >= 0 ? headerSeq : querySeq;
  const lastSeq = Number.isFinite(candidate) ? candidate : -1;

  const encoder = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      const seen = new Set<number>();
      let closed = false;
      const write = (s: string) => {
        if (closed) return;
        try {
          controller.enqueue(encoder.encode(s));
        } catch {
          closed = true; // client went away mid-write
        }
      };

      // Drain the replay buffer first, then join the live tail, de-duping by
      // seq to cover events appended between the two calls.
      for (const logged of registry.since(sessionId, lastSeq)) {
        seen.add(logged.seq);
        write(frameLogged(logged));
      }
      const unsubscribe = registry.subscribe(sessionId, (logged) => {
        if (seen.has(logged.seq)) return;
        seen.add(logged.seq);
        write(frameLogged(logged));
      });

      // Keep-alive: short enough that a proxy is less likely to reap the idle
      // stream and that a dead socket surfaces promptly. The client also
      // re-establishes the stream on each follow-up turn, so delivery doesn't
      // hinge on this alone.
      const heartbeat = setInterval(() => write(sseHeartbeat()), 10_000);

      const teardown = () => {
        if (closed) return;
        closed = true;
        clearInterval(heartbeat);
        unsubscribe();
        try {
          controller.close();
        } catch {
          /* already closed */
        }
      };
      c.req.raw.signal.addEventListener("abort", teardown, { once: true });
    },
  });

  return new Response(stream, { headers: SSE_HEADERS });
});

/* ---------------- test hooks (ADA_TEST_HOOKS=1 only) ---------------- */

/**
 * TEST-ONLY: build a *finished* session by running the recorded read→edit→report
 * fixture through the Translator into the registry. Lets e2e tests seed a
 * replayable session (for SSE resume / delete assertions) without a real model
 * call or credential.
 *
 * The fixture is now a stream of Flue events rather than Claude `stream-json`,
 * but it drives the same translator and yields the same 23 AG-UI events, so the
 * assertions in test/server-sse.spec.ts are unchanged.
 */
/**
 * A watch link for an arbitrary session and user, without running a turn.
 *
 * The signing secret is per-process, so a test cannot mint one of these from
 * outside — and the authorization branches that matter (a token for another
 * user, a token naming another session) only exist on a DEPLOYMENT, which is
 * exactly where the browser test cannot reach. Same reasoning as `/test/seed`.
 */
app.get("/test/watch-link", async (c) => {
  if (process.env.ADA_TEST_HOOKS !== "1") return c.text("not found", 404);
  const sessionId = c.req.query("session") ?? "";
  const userId = c.req.query("user") ?? "";
  if (!sessionId || !userId) return c.text("session and user required", 400);
  return c.json({ url: buildWatchUrl(userId, sessionId, await getServerSecret(store)) });
});

app.post("/test/seed", async (c) => {
  if (process.env.ADA_TEST_HOOKS !== "1") return c.text("not found", 404);
  // An optional `{kind, userId}` stamps the session's ownership metadata. The
  // authorization rules on /sessions/* are all functions of that metadata, and
  // the only other way to create an owned session is to run a real turn against
  // a real model — so without this they could not be asserted end to end.
  const meta = await c.req
    .json<{ kind?: "browser" | "slack"; userId?: string }>()
    .catch(() => ({}) as { kind?: "browser" | "slack"; userId?: string });
  try {
    const fixture = join(
      dirname(fileURLToPath(import.meta.url)),
      "..",
      "fixtures",
      "read-edit-report.flue.jsonl",
    );
    const sessionId = `sess_seed_${randomUUID()}`;
    registry.ensure(sessionId);
    const translator = new Translator({ includeRawEvent: false });
    let lastSeq = 0;
    for (const line of readFileSync(fixture, "utf8").split("\n")) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      for (const ev of translator.handle(JSON.parse(trimmed) as FlueEvent)) {
        lastSeq = registry.append(sessionId, ev).seq;
      }
    }
    registry.setStatus(sessionId, "finished");
    if (meta.kind || meta.userId) registry.setMeta(sessionId, meta);
    return c.json({ sessionId, lastSeq }, 201);
  } catch (e) {
    return c.text(`seed failed: ${(e as Error).message}`, 500);
  }
});

/* ---------------- conversation review ---------------- */

/**
 * List the conversations the agent handled (Slack/web + browser) so the
 * frontend can review them. Admin-gated: when ADMIN_EMAILS is set, requires a
 * match against the ALB-verified email; when no admin list is configured
 * (local/dev), any authorized user may view. This exposes OTHER users'
 * conversations (incl. private-repo content), so set ADMIN_EMAILS in any real
 * deployment.
 */
app.get("/conversations", async (c) => {
  if (!mayViewOthers(await resolveIdentity(c))) return c.json({ error: "forbidden" }, 403);
  return c.json({ conversations: registry.list() });
});

/* ---------------- GitHub App ---------------- */

/** The app's status, or null when GitHub is off. Never throws. */
async function githubStatus(github: AdaGitHubApp | null): Promise<AppStatusSummary | null> {
  if (!github) return null;
  try {
    return await github.status();
  } catch (e) {
    return {
      owner: github.owner,
      installUrl: "",
      setupUrl: SETUP_PATH,
      source: "none",
      ready: false,
      error: (e as Error).message,
    };
  }
}

function githubLine(status: AppStatusSummary | null): string {
  if (!status) return githubConfigError() ? `not set up (${githubConfigError()})` : "not set up on this agent";
  if (status.ready) return `working as ${status.slug ? `${status.slug}[bot]` : "the GitHub App"} on ${status.owner}`;
  if (status.error) return `not ready: ${status.error}`;
  return status.source === "none" ? "no GitHub App yet, an admin creates it from the setup page" : `not installed on ${status.owner} yet`;
}

/**
 * The browser counterpart to the chat `whoami` directive. Reports the caller's
 * resolved identity and the GitHub App's state so the frontend can render the
 * same info the messaging adapter replies with.
 */
app.get("/api/whoami", async (c) => {
  const { allowed, userId, email } = await resolveIdentity(c);
  const status = allowed ? await githubStatus(getGitHubApp()) : null;
  return c.json({
    allowed,
    userId, // resolved platform user id (null when anonymous / local dev)
    email: email || null,
    admin: isAdmin(email), // admin is keyed on the verified email (ADMIN_EMAILS)
    adminConfigured: adminListConfigured(),
    canSetup: mayAdminister({ allowed, email }),
    githubConfigured: getGitHubApp() != null,
    githubConnected: Boolean(status?.ready),
    github: githubLine(status), // human-readable summary
    setupUrl: SETUP_PATH,
    chatSignIn: allowed && status ? (await getGitHubApp()?.chatSignIn().catch(() => null))?.state ?? null : null,
    chatSignInUrl: CHAT_SIGN_IN_PATH,
  });
});

/**
 * The repositories the app's installation covers, so the Settings panel can
 * list them with a link to add or remove some on GitHub.
 */
app.get("/api/github/repos", async (c) => {
  const { allowed } = await resolveIdentity(c);
  if (!allowed) return c.text("forbidden", 403);
  const github = getGitHubApp();
  const status = await githubStatus(github);
  if (!github || !status?.ready) {
    return c.json({ configured: github != null, connected: false, installations: [], appSlug: status?.slug ?? null });
  }
  try {
    const { repos, total, selection } = await github.repositories();
    const manageUrl = status.manageUrl ?? status.installUrl;
    return c.json({
      configured: true,
      connected: true,
      installations: [
        { account: status.owner, repositorySelection: selection, repos, totalRepos: total, manageUrl },
      ],
      appSlug: status.slug ?? null,
    });
  } catch (e) {
    return c.json({
      configured: true,
      connected: false,
      installations: [],
      appSlug: status.slug ?? null,
      error: (e as Error).message,
    });
  }
});

/**
 * The GitHub App setup page, served by the SDK. The SDK checks `mayAdminister`
 * on every route it serves; with GitHub off, Ada answers here instead, behind
 * the same check.
 */
async function githubAppSetup(c: Ctx): Promise<Response> {
  const github = getGitHubApp();
  if (github) return (await github.handle(c.req.raw)) ?? c.text("not found", 404);
  if (!(await mayAdministerRequest(c.req.raw))) {
    return c.html(renderPage("Not authorized", "Setting up the GitHub App requires an admin (ADMIN_EMAILS)."), 403);
  }
  const why = githubConfigError() ?? "GITHUB_APP_OWNER is not set";
  return c.html(
    renderPage(
      "GitHub App not set up",
      `GitHub is off on this agent: ${why}. Set GITHUB_APP_OWNER to the organization or user the app is ` +
        "installed on, then either GITHUB_APP_CLIENT_ID and GITHUB_APP_PRIVATE_KEY to bring an app, or " +
        "GITHUB_APP_STORE_KEY to create one from this page, and redeploy.",
    ),
    503,
  );
}
/** The admin page that says whether chat sign-in works, and the exact step that fixes it. */
app.get(CHAT_SIGN_IN_PATH, async (c) => {
  if (!(await mayAdministerRequest(c.req.raw))) {
    return c.html(renderPage("Not authorized", "Checking chat sign-in requires an admin (ADMIN_EMAILS)."), 403);
  }
  const github = getGitHubApp();
  if (!github) return c.redirect(SETUP_PATH);
  return c.html(chatSignInPage(await github.chatSignIn()));
});

app.all(SETUP_PATH, githubAppSetup);
app.all(`${SETUP_PATH}/*`, githubAppSetup);

// Start booting as soon as the module is evaluated (see boot()'s note). Errors
// are logged here and re-surfaced to the first request, which awaits the same
// promise.
void boot().catch((e) => console.error("[ada] boot failed:", e));

export default app;
