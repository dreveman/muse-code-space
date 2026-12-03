import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  buildCodemodeModelLabels,
  codemodePreviewForTool,
  parseCodemodeOutput,
} from "./codemodePresentation.ts";
import { toolPresentation } from "./toolPresentation.ts";

const makeCall = (overrides = {}) => ({
  id: "c/1",
  kind: "tool",
  name: "read",
  status: "ok",
  durationMs: 12,
  argsSummary: "a.txt",
  rawArgs: '{"path":"a.txt"}',
  model: null,
  costUsd: null,
  error: null,
  ...overrides,
});

const makeDetails = (overrides = {}) => ({
  tool: "codemode",
  status: "completed",
  args: JSON.stringify({ code: "const a = await tools.read({ path: 'a.txt' });\nreturn a;" }),
  output: "Script completed\nWall time 0.6 seconds\nOutput:\nhello\n<console_output>\nlog line\n</console_output>",
  failureReason: null,
  truncated: false,
  outputRef: null,
  patchRef: null,
  patchSummary: null,
  codemode: { calls: [] },
  ...overrides,
});

test("codemode collapsed header summarizes tool calls and distinct classifier models", () => {
  const details = makeDetails({
    codemode: {
      calls: [
        makeCall({ id: "1", name: "read", argsSummary: "a.txt" }),
        makeCall({ id: "2", name: "read", argsSummary: "b.txt" }),
        makeCall({ id: "3", kind: "classify", name: "models.classify", model: "openai/gpt-6-luna", argsSummary: null, durationMs: 410, costUsd: 0.000017 }),
        makeCall({ id: "4", kind: "classify", name: "models.classify", model: "typesafe/jev-latest", argsSummary: null, durationMs: 180, costUsd: 0.000008 }),
      ],
    },
  });
  const pres = toolPresentation({ label: "codemode", details, running: false, workspaceRoot: "/ws" });
  assert.equal(pres.adapterId, "codemode");
  assert.equal(pres.name, "Ran codemode");
  assert.equal(pres.detail, "2 reads · 2 classify (gpt-6-luna, jev-latest)");
  assert.equal(pres.metric, "4 calls");
  assert.equal(pres.showDuration, true);

  const runningDetails = makeDetails({
    status: "inProgress",
    codemode: {
      calls: [
        makeCall({ id: "1", kind: "classify", name: "models.classify", model: "openai/gpt-6-luna", status: "ok" }),
        makeCall({ id: "2", kind: "classify", name: "models.classify", model: "openai/gpt-6-luna", status: "running" }),
      ],
    },
  });
  const livePres = toolPresentation({ label: "codemode", details: runningDetails, running: true, workspaceRoot: "/ws" });
  assert.equal(livePres.name, "Running codemode");
  assert.equal(livePres.detail, "1/2 classify (gpt-6-luna)");
});

test("model labels stay short unless multiple providers collide on the same model name", () => {
  const unique = buildCodemodeModelLabels([
    makeCall({ kind: "classify", name: "models.classify", model: "openai/gpt-6-luna" }),
    makeCall({ kind: "classify", name: "models.classify", model: "openrouter/typesafe/jev-1.14" }),
  ]);
  assert.equal(unique.get("openai/gpt-6-luna"), "gpt-6-luna");
  assert.equal(unique.get("openrouter/typesafe/jev-1.14"), "jev-1.14");

  const colliding = buildCodemodeModelLabels([
    makeCall({ kind: "classify", name: "models.classify", model: "openai/gpt-6-luna" }),
    makeCall({ kind: "classify", name: "models.classify", model: "proxy/gpt-6-luna" }),
  ]);
  assert.equal(colliding.get("openai/gpt-6-luna"), "openai/gpt-6-luna");
  assert.equal(colliding.get("proxy/gpt-6-luna"), "proxy/gpt-6-luna");
});

test("codemode batches 4+ consecutive same-model classify calls without merging different models", () => {
  const details = makeDetails({
    codemode: {
      calls: [
        makeCall({ id: "c1", kind: "classify", name: "models.classify", model: "openai/gpt-6-luna", durationMs: 300, costUsd: 0.00001 }),
        makeCall({ id: "c2", kind: "classify", name: "models.classify", model: "openai/gpt-6-luna", durationMs: 400, costUsd: 0.00001 }),
        makeCall({ id: "c3", kind: "classify", name: "models.classify", model: "openai/gpt-6-luna", durationMs: 500, costUsd: 0.00001 }),
        makeCall({ id: "c4", kind: "classify", name: "models.classify", model: "openai/gpt-6-luna", status: "error", durationMs: 100, error: "timeout" }),
        makeCall({ id: "c5", kind: "classify", name: "models.classify", model: "typesafe/jev-latest", durationMs: 90 }),
        makeCall({ id: "c6", kind: "classify", name: "models.classify", model: "typesafe/jev-latest", durationMs: 110 }),
      ],
      usage: { input: 500, output: 0, totalTokens: 500, costUsd: 0.00003 },
    },
  });
  const preview = codemodePreviewForTool(details);
  assert.ok(preview);
  assert.equal(preview.modelChips.length, 2);
  assert.deepEqual(preview.modelChips.map((c) => [c.displayModel, c.count, c.errorCount]), [
    ["gpt-6-luna", 4, 1],
    ["jev-latest", 2, 0],
  ]);
  assert.equal(preview.rows.length, 3);
  assert.equal(preview.rows[0].type, "batch");
  assert.equal(preview.rows[0].displayModel, "gpt-6-luna");
  assert.equal(preview.rows[0].okCount, 3);
  assert.equal(preview.rows[0].errorCount, 1);
  assert.equal(preview.rows[0].avgDurationMs, 325);
  assert.equal(preview.rows[1].type, "single");
  assert.equal(preview.rows[2].type, "single");
});

test("codemode output parser strips boilerplate header and separates console and script errors", () => {
  const ok = parseCodemodeOutput("Script completed\nWall time 0.6 seconds\nOutput:\nresult line\n<console_output>\ndebug 1\n</console_output>");
  assert.equal(ok.failed, false);
  assert.equal(ok.wallTimeText, "0.6 seconds");
  assert.equal(ok.body, "result line");
  assert.equal(ok.consoleOutput, "debug 1");
  assert.equal(ok.scriptError, null);

  const err = parseCodemodeOutput("Script failed\nWall time 0.2 seconds\nOutput:\npartial\nScript error:\nReferenceError: nope");
  assert.equal(err.failed, true);
  assert.equal(err.body, "partial");
  assert.equal(err.scriptError, "ReferenceError: nope");
});

test("RenderedToolCodemode keeps script source collapsed behind a toggle and wires into ToolEvent", () => {
  const component = readFileSync(new URL("./RenderedToolCodemode.tsx", import.meta.url), "utf8");
  const app = readFileSync(new URL("./App.tsx", import.meta.url), "utf8");
  assert.ok(component.includes("useState(false)"), "script source starts collapsed by default");
  assert.ok(component.includes('path="script.js"'), "script uses JS syntax highlighting via CodeFileLines");
  assert.ok(app.includes("<ToolCodemodeView"), "ToolEvent renders ToolCodemodeView");
  assert.ok(app.includes('presentation.view === "codemode" && !showRawToolOutput'), "Raw tool output toggle bypasses rich codemode view");
});
