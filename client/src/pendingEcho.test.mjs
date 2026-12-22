// Regression tests for the submitted-prompt echo matcher.
// Run: node --test client/src/pendingEcho.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { pendingEchoAnchor, pendingHasArrived } from "./pendingEcho.ts";

const user = (content, id) => ({ kind: "user", content, ...(id === undefined ? {} : { id }) });
const stdout = (content) => ({ kind: "stdout", content });

test("matches the exact prompt", () => {
  assert.equal(pendingHasArrived([user("hello there")], "hello there"), true);
});

test("matches the legacy model-header-wrapped prompt", () => {
  assert.equal(
    pendingHasArrived([user("[Model: muse-spark-1.3 | Effort: high]\n\nhello there")], "hello there"),
    true,
  );
});

test("ignores non-user events with the same text", () => {
  assert.equal(pendingHasArrived([stdout("hello there")], "hello there"), false);
});

test("ignores unrelated prompts", () => {
  assert.equal(pendingHasArrived([user("something else")], "hello there"), false);
});

test("empty transcript means not arrived", () => {
  assert.equal(pendingHasArrived([], "hello there"), false);
});

test("older identical message before the anchor does not clear the echo", () => {
  const events = [user("run it again", 10), user("something else", 11)];
  const anchor = pendingEchoAnchor(events);
  assert.equal(anchor, 11);
  assert.equal(pendingHasArrived(events, "run it again", anchor), false);
  assert.equal(
    pendingHasArrived([...events, user("run it again", 12)], "run it again", anchor),
    true,
  );
});

test("sliding event window in a long transcript still clears the echo", () => {
  // The session view loads only the latest events, so once the transcript
  // is longer than the window its length stops growing and older events
  // fall off the front. The prompt's own event must still match after
  // later events have pushed it away from the end of the list.
  const windowSize = 5;
  const before = [user("old", 96), user("older", 97), user("oldest", 98), user("x", 99), user("y", 100)];
  const anchor = pendingEchoAnchor(before);
  const after = [...before, user("new prompt", 101),
    { kind: "stdout", content: "working", id: 102 },
    { kind: "stdout", content: "still working", id: 103 },
    { kind: "stdout", content: "more", id: 104 },
    { kind: "stdout", content: "done soon", id: 105 },
  ].slice(-windowSize);
  assert.equal(after.length, windowSize);
  assert.equal(pendingHasArrived(after, "new prompt", anchor), true);
});

test("anchor of an empty transcript is zero", () => {
  assert.equal(pendingEchoAnchor([]), 0);
});

test("anchor defaults to the whole transcript", () => {
  assert.equal(pendingHasArrived([user("hello there")], "hello there"), true);
});
