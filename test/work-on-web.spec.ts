import { test, expect } from "@playwright/test";
import http from "node:http";

const BASE = `http://localhost:${process.env.PORT ?? 8123}`;

/** The session's SSE stream until `match` appears, or what arrived before the timeout. */
function streamUntil(sessionId: string, match: RegExp, ms = 5_000): Promise<string> {
  return new Promise((resolve) => {
    const req = http.get(`${BASE}/sessions/${sessionId}/events`, (res) => {
      let buf = "";
      const done = () => {
        clearTimeout(timer);
        req.destroy();
        resolve(buf);
      };
      const timer = setTimeout(done, ms);
      res.on("data", (c) => {
        buf += c.toString();
        if (match.test(buf)) done();
      });
    });
    req.on("error", () => resolve(""));
  });
}

test("work on in the web chat binds the repository and answers without a model turn", async ({ request }) => {
  const res = await request.post("/sessions", { data: { prompt: "work on acme/widgets" } });
  expect(res.status()).toBe(201);
  const { sessionId } = await res.json();

  const stream = await streamUntil(sessionId, /RUN_FINISHED|RUN_ERROR/);
  expect(stream, "the binding is confirmed in the chat").toContain("now working on `acme/widgets`");
  expect(stream, "no model ran: the test server has no provider, so a model turn would fail").toContain("RUN_FINISHED");
  expect(stream).not.toContain("RUN_ERROR");
});

test("the web chat keeps one repository per conversation", async ({ request }) => {
  const { sessionId } = await (await request.post("/sessions", { data: { prompt: "work on acme/widgets" } })).json();
  await streamUntil(sessionId, /RUN_FINISHED/);

  const follow = await request.post(`/sessions/${sessionId}/messages`, { data: { prompt: "work on acme/gadgets" } });
  expect(follow.status()).toBe(202);
  const stream = await streamUntil(sessionId, /already working on/);
  expect(stream, "the binding was stored for this session and read on the next turn").toContain(
    "already working on `acme/widgets`",
  );
});

test("sign in github in the web chat answers without a model turn", async ({ request }) => {
  const { sessionId } = await (await request.post("/sessions", { data: { prompt: "sign in github" } })).json();
  const stream = await streamUntil(sessionId, /RUN_FINISHED|RUN_ERROR/);
  expect(stream, "the test server has no GitHub App, and says so instead of running the model").toContain(
    "GitHub isn't set up on this agent yet",
  );
  expect(stream).not.toContain("RUN_ERROR");
});
