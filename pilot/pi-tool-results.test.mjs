import { test } from "node:test";
import assert from "node:assert/strict";
import { adaptCodemodeDetails, adaptPiToolResult, parsePiEditPatch, toolArguments } from "./pi-tool-results.mjs";
import { parseStructuredPatch } from "../client/src/toolDiff.ts";

const patch = "--- sample.txt\n+++ sample.txt\n@@ -1,3 +1,4 @@\n alpha\n-old line\n+new line\n+added line\n omega\n";

test("native Pi writes use exact success evidence and UTF-8 byte counts", () => {
  const args = { path: "notes.txt", content: "café\n" };
  assert.deepEqual(adaptPiToolResult("write", args, {}, "Successfully wrote to notes.txt"), { writtenFile: { path: "notes.txt", byteLen: 6 } });
  assert.deepEqual(adaptPiToolResult("write", args, {}, "Successfully wrote to other.txt"), {});
  assert.deepEqual(adaptPiToolResult("read", args, {}, "Successfully wrote to notes.txt"), {});
  const large = { ...args, content: "x".repeat(200_000) };
  assert.deepEqual(JSON.parse(toolArguments("write", large)), { path: "notes.txt" });
  assert.equal(adaptPiToolResult("write", large, {}, "Successfully wrote to notes.txt").writtenFile.byteLen, 200_000);
});

test("Pi's applied edit patch round-trips through the existing diff viewer", () => {
  const result = adaptPiToolResult("edit", { path: "sample.txt", edits: [{ oldText: "ignored", newText: "never used for the patch" }] }, { details: { patch } }, "OK");
  assert.deepEqual(result.patch.summary, { files: 1, added: 2, removed: 1 });
  const parsed = parseStructuredPatch(JSON.stringify(result.patch.document));
  assert.equal(parsed.files[0].path, "sample.txt");
  assert.deepEqual(parsed.files[0].hunks[0].lines.filter((line) => line.kind === "add").map((line) => line.text), ["+new line", "+added line"]);
  assert.equal(parsePiEditPatch(patch, "other.txt"), null);
  assert.equal(parsePiEditPatch(patch.replace("+added line\n", ""), "sample.txt"), null);
  assert.equal(parsePiEditPatch(patch + "--- injected\n+++ injected\n", "sample.txt"), null);
  assert.deepEqual(adaptPiToolResult("edit", { path: "sample.txt", edits: [] }, { details: { diff: "not a patch" } }, "OK"), {});
});

test("Pi text reads preserve source offsets and only complete skill reads get Markdown presentation", () => {
  const data = "new line\nadded line\nomega\n";
  assert.deepEqual(adaptPiToolResult("read", { path: "sample.txt", offset: 2 }, { structuredContent: data }, data), {
    output: "Read text file `sample.txt`.\n2|new line\n3|added line\n4|omega", numbered: true, truncated: false,
  });
  const skill = "---\nname: demo-skill\n---\n# Body\n";
  assert.equal(adaptPiToolResult("read", { path: "skills/demo/SKILL.md", limit: 2000 }, { structuredContent: skill }, skill).tool, "read_skill");
  assert.equal(adaptPiToolResult("read", { path: "skills/demo/SKILL.md", limit: 4 }, { structuredContent: skill }, skill).tool, undefined);
  assert.deepEqual(adaptPiToolResult("read", { path: "sample.txt" }, { structuredContent: "mismatch" }, data), {});
});

test("codemode arguments stay valid JSON and sub-calls preserve tool and classifier metadata", () => {
  const hugeScript = { code: "x".repeat(200_000) };
  const serialized = toolArguments("codemode", hugeScript);
  const parsed = JSON.parse(serialized);
  assert.equal(parsed.truncated, true);
  assert.equal(parsed.code.length, 64 * 1024);

  const childMeta = new Map([
    ["c/1", { writtenFile: { path: "out.ts", byteLen: 12 }, outputPreview: "Successfully wrote to out.ts" }],
  ]);
  const adapted = adaptCodemodeDetails(
    {
      calls: [
        { id: "c/1", name: "write", args: JSON.stringify({ path: "out.ts", content: "const x = 1;" }), status: "ok", durationMs: 8.6 },
        { id: "c/m1", name: "models.classify", args: "openai/gpt-6-luna", status: "ok", durationMs: 410.2, cost: 0.000012 },
        { id: "c/m2", name: "models.generateImages", args: "openrouter/google/gemini-2.5-flash-image", status: "error", durationMs: 90, error: "quota" },
      ],
    },
    { input: 100, output: 10, totalTokens: 110, cost: { total: 0.000012 } },
    childMeta,
  );
  assert.equal(adapted.calls.length, 3);
  assert.equal(adapted.calls[0].argsSummary, "out.ts");
  assert.deepEqual(adapted.calls[0].writtenFile, { path: "out.ts", byteLen: 12 });
  assert.equal(adapted.calls[1].kind, "classify");
  assert.equal(adapted.calls[1].model, "openai/gpt-6-luna");
  assert.equal(adapted.calls[1].durationMs, 410);
  assert.equal(adapted.calls[1].costUsd, 0.000012);
  assert.equal(adapted.calls[2].kind, "image");
  assert.equal(adapted.calls[2].error, "quota");
  assert.deepEqual(adapted.usage, { input: 100, output: 10, totalTokens: 110, costUsd: 0.000012 });

  const capped = adaptCodemodeDetails({ calls: Array.from({ length: 205 }, (_, i) => ({ id: `c/${i}`, name: "read", args: "{}", status: "ok" })) });
  assert.equal(capped.calls.length, 200);
  assert.equal(capped.omittedCalls, 5);
});
