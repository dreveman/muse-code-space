import { test } from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import { spawn } from "node:child_process";
import { createServer } from "node:net";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import { supportedThinking } from "./pi-rpc.mjs";
import { normalizeQuestions, normalizeQuestionAnswers } from "./pi-questions.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const waitFor = async (fn, description) => {
  for (let i = 0; i < 100; i++) {
    const result = await fn();
    if (result) return result;
    await delay(50);
  }
  assert.fail(`Timed out: ${description}`);
};

test("thinking is constrained to levels reported by Pi", () => {
  assert.equal(supportedThinking("none", ["off", "medium"]), "off");
  assert.equal(supportedThinking("ultra", ["off", "low"]), "low");
  assert.equal(supportedThinking("high", ["off"]), "off");
  assert.equal(supportedThinking("unknown", ["off"]), undefined);
});

test("standard AskUserQuestion inputs normalize to rich cards with stable IDs", () => {
  const questions = normalizeQuestions([{ header: "Color", question: "Which color?", multiSelect: false, options: [{ label: "Blue" }, { label: "Green" }] }]);
  assert.deepEqual(questions[0].selection, { mode: "single" });
  assert.deepEqual(normalizeQuestionAnswers(questions, [{ questionId: "question-1", selectedLabels: ["Blue"] }]),
    [{ questionId: "question-1", selectedLabel: "Blue" }]);
  assert.throws(() => normalizeQuestionAnswers(questions, [{ questionId: "other", selectedLabel: "Blue" }]), /Missing answer/);
  assert.throws(() => normalizeQuestions([{ id: "__proto__", question: "Hi?" }]), /unique/);
  assert.throws(() => normalizeQuestions([{ question: "Which?", selection: { mode: "multiple", maxSelections: 2 }, options: [{ label: "Only one" }] }]), /bounds/);
});

test("Pi pilot: catalog, durable turns, queue, controls, and clean Muse state boundary", { timeout: 30000 }, async (t) => {
  const tmp = mkdtempSync(join(tmpdir(), "code-space-pi-test-"));
  const probe = createServer();
  probe.listen(0, "127.0.0.1");
  await once(probe, "listening");
  const port = probe.address().port;
  await new Promise((r) => probe.close(r));
  const workspaces = join(tmp, "workspaces");
  const state = join(tmp, "state");
  mkdirSync(state);
  writeFileSync(join(state, "sessions.json"), JSON.stringify({ legacy: { name: "Legacy", workspaceRoot: tmp } }));
  writeFileSync(join(state, "events-legacy.jsonl"), '{"seq":5000,"type":"legacy"}\n');
  const bin = join(tmp, "pi");
  writeFileSync(bin, `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(join(here, "fixtures/fake-pi.mjs"))} "$@"\n`, { mode: 0o700 });
  let child;
  let logs = "";
  const stop = async () => {
    if (!child || child.exitCode !== null || child.signalCode) return;
    const closed = once(child, "close");
    child.kill("SIGTERM");
    await closed;
  };
  t.after(async () => { await stop(); rmSync(tmp, { recursive: true, force: true }); });
  const request = async (path, body, method = body === undefined ? "GET" : "POST") => {
    const response = await fetch(`http://127.0.0.1:${port}${path}`, { method,
      headers: { "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(6000) });
    return { status: response.status, body: await response.json() };
  };
  const api = async (...args) => {
    const result = await request(...args);
    assert.equal(result.status, 200, `${args[0]}: ${JSON.stringify(result.body)}\n${logs}`);
    return result.body;
  };
  const boot = async () => {
    child = spawn(process.execPath, [join(here, "pilot.mjs")], { env: { ...process.env, HOME: tmp,
      MUSE_CODE_SPACE_PI_BIN: bin, MUSE_CODE_SPACE_PILOT_PORT: String(port),
      MUSE_CODE_SPACE_PILOT_STATE_DIR: state, MUSE_CODE_SPACE_WORKSPACES: workspaces,
      MUSE_CODE_SPACE_GITHUB_BROKER_URL: "disconnected", BUN_BE_BUN: "1",
    }, stdio: ["ignore", "pipe", "pipe"] });
    for (const stream of [child.stdout, child.stderr]) stream.on("data", (chunk) => { logs += chunk; });
    await waitFor(async () => {
      if (child.exitCode !== null) assert.fail(logs);
      try { return (await request("/health")).body.ok; } catch { return false; }
    }, "Pi pilot health");
  };

  await boot();
  assert.equal((await api("/health")).harness, "pi");
  assert.deepEqual(await api("/sessions"), []);
  assert.equal((await request("/sessions/legacy/poll")).status, 404);
  const { models } = await api("/models");
  assert.deepEqual(models.map((m) => m.modelId), ["provider-two/shared/name", "provider-one/shared/name"]);
  assert.equal(models[0].isDefault, true);
  const invalid = await request("/sessions", { workspaceName: "bad-model", modelId: "provider-invalid/shared/name" });
  assert.equal(invalid.status, 422);
  const notebook = { name: "notes.csv", mediaType: "text/csv", base64Data: Buffer.from("kind,count\npear,2\n").toString("base64") };
  const invalidAttachments = await request("/sessions", { workspaceName: "bad-files", prompt: "test", attachments: [{ ...notebook, base64Data: "!" }] });
  assert.equal(invalidAttachments.status, 400);
  assert.equal(invalidAttachments.body.code, "invalid_attachments");
  assert.deepEqual(await api("/sessions"), []);
  const start = { workspaceName: "app-id", prompt: "remember", reasoningEffort: "xhigh", attachments: [notebook] };
  const [created, retry] = await Promise.all([api("/sessions", start), api("/sessions", start)]);
  assert.deepEqual(retry, created);
  assert.equal(created.modelId, models[0].modelId);
  const path = `/sessions/${created.sessionId}`;
  const poll = (since = 0) => api(`${path}/poll?since=${since}`);
  const terminal = (turnId, since = 0) => waitFor(async () => {
    const data = await poll(since);
    return data.events.some((e) => e.turnId === turnId && ["turn_completed", "turn_error"].includes(e.type)) && data;
  }, `turn ${turnId}`);
  const first = await terminal(created.turnId);
  const firstPrompts = first.events.filter((e) => e.item?.kind === "userMessage");
  assert.equal(firstPrompts.length, 1);
  const firstPrompt = firstPrompts[0].item.text;
  assert.match(firstPrompt, /^remember\nAttached files/);
  const [attachmentRef] = firstPrompt.split("\n").slice(-1).map((line) => JSON.parse(line));
  assert.equal(attachmentRef.name, notebook.name);
  const { workspaceRoot } = JSON.parse(readFileSync(join(state, "pi-v1", "sessions.json"), "utf8"))[created.sessionId];
  assert.equal(readFileSync(join(workspaceRoot, attachmentRef.path), "utf8"), "kind,count\npear,2\n");
  assert.ok(first.events.some((e) => e.item?.text === `provider-two: ${firstPrompt}\u2028done` && e.item.status === "completed"));
  assert.equal(first.hasOpenTurn, false);

  await stop();
  await boot();
  assert.equal((await api("/sessions"))[0].sessionId, created.sessionId);
  const recalled = await api(`${path}/turns`, { text: "recall", modelId: models[1].modelId });
  assert.equal(recalled.modelSwitched, true);
  assert.equal(recalled.modelId, models[1].modelId);
  const afterRestart = await terminal(recalled.turnId, first.latestSeq);
  assert.ok(afterRestart.events.some((e) => e.item?.text === firstPrompt && e.item.kind === "agentMessage"));
  assert.ok(afterRestart.events.every((e) => e.seq > first.latestSeq));

  const binary = { name: "unknown.dat", mediaType: "application/octet-stream", base64Data: "AP8=" };
  const withFile = await api(`${path}/turns`, { text: "[Attachment]", attachments: [binary] });
  const fileEvents = await terminal(withFile.turnId, afterRestart.latestSeq);
  const filePrompt = fileEvents.events.find((e) => e.item?.kind === "userMessage").item.text;
  const fileRef = JSON.parse(filePrompt.split("\n").at(-1));
  assert.equal(fileRef.name, binary.name);
  assert.deepEqual(readFileSync(join(workspaceRoot, fileRef.path)), Buffer.from([0, 255]));

  const asking = await api(`${path}/turns`, { text: "ask" });
  await waitFor(async () => (await api(`${path}/user-inputs`)).inputs.length, "user input");
  const queued = await api(`${path}/turns`, { text: "use tools" });
  assert.ok((await poll()).hasOpenTurn);
  await api(`${path}/user-inputs/answer`, { userInputId: "question-1", answers: [{ questionId: "question-1", selectedLabel: "Yes" }] });
  const queuedResult = await terminal(queued.turnId);
  const askEnd = queuedResult.events.findIndex((e) => e.type === "turn_completed" && e.turnId === asking.turnId);
  assert.ok(askEnd >= 0 && askEnd < queuedResult.events.findIndex((e) => e.type === "host_turn_started" && e.turnId === queued.turnId));
  const tool = queuedResult.events.find((e) => e.item?.outputRef).item;
  assert.equal((await api(`${path}/tools/output`, { itemId: tool.itemId, outputRef: tool.outputRef.id, offsetBytes: 0 })).content, "a".repeat(5000));

  const cmTurn = await api(`${path}/turns`, { text: "run codemode" });
  const cmDone = await terminal(cmTurn.turnId);
  const cmRows = cmDone.events.filter((e) => e.item?.turnId === cmTurn.turnId && e.item.kind === "toolCall");
  assert.ok(cmRows.length > 0 && cmRows.every((e) => e.item.tool === "codemode"), "nested codemode tool calls are folded into parent codemode row");
  const cmFinal = cmRows.filter((e) => e.item.status === "completed").at(-1).item;
  assert.equal(cmFinal.codemode.calls.length, 4);
  assert.deepEqual(cmFinal.codemode.calls.map((c) => [c.kind, c.name, c.model, c.status]), [
    ["tool", "read", null, "ok"],
    ["tool", "write", null, "ok"],
    ["classify", "models.classify", "openai/gpt-6-luna", "ok"],
    ["classify", "models.classify", "typesafe/jev-latest", "error"],
  ]);
  assert.deepEqual(cmFinal.codemode.calls[1].writtenFile, { path: "out.txt", byteLen: 3 });
  assert.equal(cmFinal.codemode.calls[2].costUsd, 0.000017);
  assert.equal(cmFinal.codemode.calls[3].error, "403 forbidden");
  assert.equal(cmFinal.codemode.usage.totalTokens, 170);

  const rich = await api(`${path}/turns`, { text: "ask rich" });
  const richPending = await waitFor(async () => (await api(`${path}/user-inputs`)).inputs[0], "rich questions");
  assert.equal(richPending.turnId, rich.turnId);
  assert.deepEqual(richPending.questions.map((q) => q.id), ["color", "checks", "notes"]);
  assert.deepEqual(richPending.questions[0].options[0].preview, { format: "text", content: "#0000ff" });
  assert.deepEqual(richPending.questions[1].selection, { mode: "multiple", minSelections: 2, maxSelections: 2 });
  assert.deepEqual(richPending.questions[2].options, []);
  const answerRich = (answers) => ({ userInputId: richPending.userInputId, answers });
  const invalidAnswers = [{ questionId: "color", selectedLabel: "Blue" }, { questionId: "checks", selectedLabels: ["Unit", "Unit"] }, { questionId: "notes", freeText: "Ask first" }];
  assert.equal((await request(`${path}/user-inputs/answer`, answerRich(invalidAnswers))).status, 400);
  assert.equal((await api(`${path}/user-inputs`)).inputs.length, 1);
  const validAnswers = invalidAnswers.map((answer) => answer.questionId === "checks" ? { ...answer, selectedLabels: ["Unit", "Types"] } : answer);
  await api(`${path}/user-inputs/answer`, answerRich(validAnswers));
  const richDone = await terminal(rich.turnId);
  const richRow = richDone.events.find((e) => e.item?.turnId === rich.turnId && e.item.tool === "request_user_input" && e.item.status === "completed").item;
  assert.deepEqual(JSON.parse(richRow.args).questions, richPending.questions);
  assert.deepEqual(JSON.parse(richRow.visibleOutput), { answered: true, answers: validAnswers });
  assert.deepEqual((await api(`${path}/user-inputs`)).inputs, []);

  const skipped = await api(`${path}/turns`, { text: "ask rich" });
  const skipPending = await waitFor(async () => (await api(`${path}/user-inputs`)).inputs[0], "skippable rich questions");
  await api(`${path}/user-inputs/cancel`, { userInputId: skipPending.userInputId });
  const skipDone = await terminal(skipped.turnId);
  assert.ok(skipDone.events.some((e) => e.item?.turnId === skipped.turnId && e.item.tool === "request_user_input" && e.item.visibleOutput === '{"answered":false,"answers":[]}'));

  // Upstream's mixed-input form remains an MCP tool. The same Pi pilot
  // exposes pending form metadata and forwards the answer to that MCP call.
  const mixed = await api(`${path}/turns`, { text: "ask mixed form" });
  const mixedPending = await waitFor(async () => (await api(`${path}/user-inputs`)).inputs[0], "mixed-input form");
  assert.equal(mixedPending.rich, true);
  assert.equal(mixedPending.turnId, mixed.turnId);
  assert.deepEqual(mixedPending.questions.map((q) => q.kind), ["text", "file", "embed"]);
  assert.deepEqual(mixedPending.questions[2].embed, { type: "scratchpad", background: "grid" });
  assert.equal((await request(`${path}/user-inputs/answer`, { userInputId: mixedPending.userInputId,
    answers: [{ questionId: "note", freeText: "Helpful" }] })).status, 400, "required attachment missing");
  await api(`${path}/user-inputs/answer`, { userInputId: mixedPending.userInputId, answers: [
    { questionId: "note", freeText: "Helpful" },
    { questionId: "file", attachment: { name: "example.txt", mediaType: "text/plain", base64Data: Buffer.from("sample").toString("base64") } },
  ] });
  const mixedDone = await terminal(mixed.turnId);
  const mixedRow = mixedDone.events.find((e) => e.item?.turnId === mixed.turnId && e.item.tool === "mcp__code_space__AskUserRichForm" && e.item.status === "completed").item;
  const mixedResult = JSON.parse(mixedRow.visibleOutput);
  assert.equal(mixedResult.answers["Describe it"], "Helpful");
  assert.match(mixedResult.answers["Attach a file"], /^\.code-space\/inputs\/[\w-]+\.txt$/);
  assert.equal((await api(`${path}/files/read`, { path: mixedResult.answers["Attach a file"] })).content, "sample");

  const holding = await api(`${path}/turns`, { text: "hold" });
  assert.equal((await api(`${path}/turns/interrupt`, {})).turnId, holding.turnId);
  assert.ok((await terminal(holding.turnId)).events.some((e) => e.turnId === holding.turnId && e.cancelled));
  // A single failed worker does not take down discovery or poison its next turn.
  const crashing = await api(`${path}/turns`, { text: "crash" });
  assert.ok((await terminal(crashing.turnId)).events.some((e) => e.turnId === crashing.turnId && e.type === "turn_error"));
  assert.equal((await api("/health")).ok, true);
  await terminal((await api(`${path}/turns`, { text: "recall" })).turnId);
  assert.equal((await api(path, undefined, "DELETE")).ok, true);
  assert.equal((await request(`${path}/poll`)).status, 404);

  await api("/assistant", { user_name: "Casey" });
  const named = await api("/sessions", { name: "Named", workspaceName: "named", prompt: "Hello" });
  const events = await waitFor(async () => {
    const data = await api(`/sessions/${named.sessionId}/poll`);
    return data.events.some((e) => e.type === "turn_completed") && data.events;
  }, "named companion turn");
  assert.match(events.find((e) => e.item?.kind === "userMessage").item.text, /The user's name is Casey\./);
});
