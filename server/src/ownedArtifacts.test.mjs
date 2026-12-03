import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { confirmedWritePath, ownedArtifactPaths } from "./ownedArtifacts.ts";
import { parseToolDetails } from "./toolDetails.ts";
const root = "/workspace/agent-id";
const details = (path, content, outputPath = `${root}/${path}`, extra = {}) => ({
  tool: "write_file", status: "completed", args: JSON.stringify({ path, content }),
  output: `wrote ${Buffer.byteLength(content)} bytes to ${outputPath}`,
  failureReason: null, truncated: false, outputRef: null, patchRef: null, patchSummary: null, ...extra,
});
const row = (item) => ({ toolDetails: JSON.stringify(item) });

test("only a byte- and path-confirmed write owns a safe relative workspace file", () => {
  assert.equal(confirmedWritePath(details("src/hello.ts", "hi\n"), root), "src/hello.ts");
  assert.equal(confirmedWritePath(details(`${root}/src/hello.ts`, "hi\n", `${root}/src/hello.ts`), root), "src/hello.ts");
  for (const bad of [
    details("src/hello.ts", "hi\n", `${root}/other.ts`),
    details("src/hello.ts", "hi\n", `${root}/src/hello.ts`, { output: "wrote 10 bytes to src/hello.ts" }),
    details("../secret", "x"), details("/elsewhere/file.ts", "x"),
    details("src/hello.ts", "x", `${root}/src/hello.ts`, { status: "failed" }),
    details("src/hello.ts", "x", `${root}/src/hello.ts`, { truncated: true }),
    details("src/hello.ts", "x", `${root}/src/hello.ts`, { tool: "read_file" }),
    details("src/hello.ts", "x", `${root}/src/hello.ts`, { tool: "edit_file" }),
  ]) assert.equal(confirmedWritePath(bad, root), null);
});

test("Pi writes own files only with pilot confirmation inside the session workspace", () => {
  const pi = { tool: "write", status: "completed", args: '{"path":"notes.txt"}', output: "Successfully wrote to notes.txt",
    writtenFile: { path: `${root}/notes.txt`, byteLen: 200000 } };
  assert.equal(confirmedWritePath(parseToolDetails(JSON.stringify(pi)), root), "notes.txt");
  assert.equal(confirmedWritePath(parseToolDetails(JSON.stringify({ ...pi, writtenFile: undefined })), root), null);
  assert.equal(confirmedWritePath(parseToolDetails(JSON.stringify({ ...pi, writtenFile: { path: "../elsewhere", byteLen: 3 } })), root), null);
  assert.equal(confirmedWritePath(parseToolDetails(JSON.stringify({ ...pi, status: "failed" })), root), null);

  const cmRow = {
    toolDetails: JSON.stringify({
      tool: "codemode",
      status: "completed",
      args: '{"code":"await tools.write(...)"}',
      output: "done",
      codemode: {
        calls: [
          { id: "c/1", kind: "tool", name: "write", status: "ok", durationMs: 5, argsSummary: "gen/a.ts", rawArgs: null, model: null, costUsd: null, error: null, writtenFile: { path: `${root}/gen/a.ts`, byteLen: 42 } },
          { id: "c/2", kind: "tool", name: "write", status: "error", durationMs: 5, argsSummary: "gen/fail.ts", rawArgs: null, model: null, costUsd: null, error: "denied", writtenFile: { path: `${root}/gen/fail.ts`, byteLen: 10 } },
          { id: "c/3", kind: "tool", name: "write", status: "ok", durationMs: 5, argsSummary: "../escape.ts", rawArgs: null, model: null, costUsd: null, error: null, writtenFile: { path: "../escape.ts", byteLen: 10 } },
        ],
      },
    }),
  };
  assert.deepEqual(ownedArtifactPaths([cmRow], root, parseToolDetails), ["gen/a.ts"]);
});

test("durable tool rows dedupe newest writes and never infer ownership from reads or edits", () => {
  const rows = [row(details("src/new.ts", "new")), row(details("src/old.ts", "old")),
    row(details("src/new.ts", "earlier")), row(details("read.ts", "x", `${root}/read.ts`, {tool:"read_file"})),
    row(details("edit.ts", "x", `${root}/edit.ts`, {tool:"edit_file"})), {toolDetails:"not-json"}];
  assert.deepEqual(ownedArtifactPaths(rows, root, parseToolDetails), ["src/new.ts", "src/old.ts"]);
  const actions = readFileSync(new URL("./actions.ts", import.meta.url), "utf8");
  assert.ok(actions.includes('listOwnedArtifacts: defineAction({'));
  assert.ok(actions.includes('isNotNull(schema.outputEvents.toolDetails)'));
  assert.ok(actions.includes('terminalAccessError(ctx.viewer, "file")'));
});
