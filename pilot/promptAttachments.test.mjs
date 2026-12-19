import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { buildPromptInput, validatePromptAttachments } from "./promptAttachments.mjs";
import { MAX_PROMPT_FILE_BYTES, promptFileMediaType } from "./promptAttachmentPolicy.mjs";

const file = (name, mediaType, bytes) => ({ name, mediaType, base64Data: Buffer.from(bytes).toString("base64") });
const workspace = (t) => {
  const root = mkdtempSync(join(tmpdir(), "prompt-files-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
};

test("mixed input preserves native images and stages arbitrary bytes (including empty files) with safe workspace paths", (t) => {
  const root = workspace(t);
  execFileSync("git", ["init", "-q", root]);
  const bytes = Buffer.from([0, 1, 0xff, 0x42]);
  const first = file("original report.pdf", "application/pdf", bytes);
  const image = file("picture.png", "image/png", bytes);
  const empty = file("data.unknown", "application/octet-stream", []);
  const svg = file("picture.svg", "image/svg+xml", "<svg/>");
  const { input, discard } = buildPromptInput("Summarize these.", validatePromptAttachments([first, image, empty, svg]), root);
  assert.deepEqual(input.slice(0, 2), [
    { type: "text", text: "Summarize these." }, { type: "image", mediaType: image.mediaType, base64Data: image.base64Data },
  ]);
  const references = input[2].text.split("\n").slice(1).map(JSON.parse);
  assert.deepEqual(references.map(({ name, mediaType, bytes }) => ({ name, mediaType, bytes })), [
    { name: first.name, mediaType: first.mediaType, bytes: 4 }, { name: empty.name, mediaType: empty.mediaType, bytes: 0 },
    { name: svg.name, mediaType: svg.mediaType, bytes: 6 },
  ]);
  for (const [i, ref] of references.entries()) {
    assert.match(ref.path, /^\.code-space\/prompt-attachments\/upload-[\w-]+\/[\w.-]+$/);
    const absolute = join(root, ref.path);
    assert.deepEqual(readFileSync(absolute), [bytes, Buffer.alloc(0), Buffer.from("<svg/>")][i]);
    assert.equal(statSync(absolute).mode & 0o777, 0o600);
    assert.equal(execFileSync("git", ["-C", root, "check-ignore", ref.path], { encoding: "utf8" }).trim(), ref.path);
  }
  discard();
  assert.deepEqual(readdirSync(join(root, ".code-space/prompt-attachments")), []);
});

test("all inputs are validated, including binary MIME types, base64 and upload limits", () => {
  assert.equal(promptFileMediaType(""), "application/octet-stream");
  assert.equal(promptFileMediaType("application/vnd.openxmlformats-officedocument.wordprocessingml.document"), "application/vnd.openxmlformats-officedocument.wordprocessingml.document");
  const good = file("bundle.tar.gz", "application/gzip", "test");
  assert.deepEqual(validatePromptAttachments(undefined), []);
  assert.equal(validatePromptAttachments([good])[0].bytes, 4);
  assert.throws(() => validatePromptAttachments([good, { ...good, base64Data: "abc" }]), /Attachment 2 is invalid/);
  assert.throws(() => validatePromptAttachments([{ ...good, name: "../outside.txt" }]), /invalid/);
  assert.throws(() => validatePromptAttachments([{ ...good, mediaType: "text/html; charset=utf-8" }]), /invalid/);
  assert.throws(() => validatePromptAttachments(Array(9).fill(good)), /at most 8/);
  const big = { ...good, base64Data: Buffer.alloc(MAX_PROMPT_FILE_BYTES).toString("base64") };
  assert.equal(validatePromptAttachments([big])[0].bytes, MAX_PROMPT_FILE_BYTES);
  assert.throws(() => validatePromptAttachments([big, big]), /16 MiB/);
});

test("staging rejects symlinked directories rather than writing outside a workspace", (t) => {
  const root = workspace(t);
  const target = workspace(t);
  symlinkSync(target, join(root, ".code-space"), "dir");
  const attachments = validatePromptAttachments([file("sample.csv", "text/csv", "a,b")]);
  assert.throws(() => buildPromptInput("", attachments, root), /Could not save prompt attachments/);
  assert.equal(existsSync(join(target, "prompt-attachments")), false);
});
