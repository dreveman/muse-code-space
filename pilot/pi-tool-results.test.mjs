import { test } from "node:test";
import assert from "node:assert/strict";
import { adaptPiToolResult, parsePiEditPatch, toolArguments } from "./pi-tool-results.mjs";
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
