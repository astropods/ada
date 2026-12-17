import { EventEmitter } from "node:events";
import { expect, test } from "@playwright/test";
import { survivePgErrors } from "../agent/store/pg-config.ts";

test("a lost Postgres connection is logged instead of crashing the process", () => {
  const bare = new EventEmitter();
  expect(() => bare.emit("error", new Error("Connection terminated unexpectedly")), "an unlistened error event throws").toThrow();

  const pool = survivePgErrors(new EventEmitter(), "store");
  expect(() => pool.emit("error", new Error("Connection terminated unexpectedly")), "the pool's error event is handled").not.toThrow();
});
