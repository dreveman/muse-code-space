// The attachment affordance: every composer gets a paperclip button next
// to the voice button that opens a native file picker for arbitrary files.
// Run: node --test client/src/attachmentButton.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.dirname(fileURLToPath(import.meta.url));
const app = readFileSync(path.join(root, "App.tsx"), "utf8");
const css = readFileSync(path.join(root, "theme.css"), "utf8");

test("attachment icon is defined", () => {
  assert.ok(app.includes("function AttachmentIcon()"), "expected an AttachmentIcon component");
});

test("all composers render the attachment button next to the voice button", () => {
  const attachments = [...app.matchAll(/<AttachmentButton\b/g)];
  assert.equal(attachments.length, 3, "expected the attachment button in draft, live, and linked split composers");
  const voices = [...app.matchAll(/className=\{`composer-icon voice-button/g)];
  assert.equal(voices.length, 2, "expected the voice button in both composers");
  for (let i = 0; i < 2; i += 1) {
    assert.ok(
      attachments[i].index < voices[i].index,
      "attachment button must sit immediately before the voice button",
    );
  }
});

test("selected attachments render in the composer and are sent with the prompt", () => {
  assert.ok(app.includes("function ComposerAttachmentStrip("), "composer renders staged attachment chips");
  assert.equal((app.match(/<ComposerAttachmentStrip\b/g) ?? []).length, 2, "both composers render the attachment strip");
  assert.ok(app.includes("fileToBase64(file)"), "selected files are base64-encoded for action transport");
  assert.ok(app.includes("attachments: serializedAttachments"), "attachments are passed to createSession / sendInput / continueSession");
});

test("attachment button opens an unrestricted hidden file picker", () => {
  assert.ok(
    /className="composer-icon attachment-button"/.test(app),
    "expected a composer-icon attachment-button",
  );
  assert.ok(app.includes('aria-label="Attach files"'), "button needs an accessible label");
  assert.ok(
    /onClick=\{\(\) => fileInputRef\.current\?\.click\(\)\}/.test(app),
    "clicking the button must open the file picker",
  );
  const picker = app.match(/<input[^>]*type="file"[^>]*multiple[^>]*hidden/)?.[0];
  assert.ok(picker, "expected a hidden multiple-file input");
  assert.ok(!picker.includes("accept="), "the picker accepts files regardless of extension");
});

test("binary attachments use file chips, not image rendering or annotation", () => {
  assert.ok(app.includes('if (!src || !isSafeImageDataUri(src))'));
  assert.ok(app.includes('className="message-attachment-file attachment-file-label"'));
  assert.ok(app.includes('{image && onAnnotate && ('));
  assert.ok(app.includes('> 0 ? "[Attachment]"'));
  assert.ok(app.includes('<AttachmentButton onSelectFiles={onSelectAttachmentFiles} />'));
});

test("attachment button shares the voice button styling", () => {
  assert.ok(
    /\.attachment-button\s*[,{]/.test(css),
    "expected .attachment-button rules in theme.css",
  );
});
