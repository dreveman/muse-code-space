import { lstatSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import {
  FILE_MIME_PATTERN, FILE_NAME_PATTERN, MAX_PROMPT_FILES, MAX_PROMPT_FILE_BYTES, MAX_PROMPT_TOTAL_BYTES,
  isInlinePromptImage, promptBase64Bytes,
} from "./promptAttachmentPolicy.mjs";

// Validate the entire batch before creating any files or admitting a turn.
export function validatePromptAttachments(attachments) {
  if (attachments === undefined) return [];
  if (!Array.isArray(attachments) || attachments.length > MAX_PROMPT_FILES) throw new Error("Attach at most 8 files per prompt.");
  let total = 0;
  return attachments.map((file, index) => {
    const error = `Attachment ${index + 1} is invalid.`;
    if (!file || typeof file.name !== "string" || !file.name.trim() || !FILE_NAME_PATTERN.test(file.name) ||
        typeof file.mediaType !== "string" || file.mediaType.length > 200 || !FILE_MIME_PATTERN.test(file.mediaType)) throw new Error(error);
    const bytes = promptBase64Bytes(file.base64Data);
    if (bytes < 0) throw new Error(error);
    if (bytes > MAX_PROMPT_FILE_BYTES) throw new Error(`Attachment ${index + 1} exceeds 10 MiB.`);
    total += bytes;
    if (total > MAX_PROMPT_TOTAL_BYTES) throw new Error("Prompt attachments may total at most 16 MiB.");
    return { name: file.name, mediaType: file.mediaType.toLowerCase(), base64Data: file.base64Data, bytes };
  });
}

function privateDirectory(directory) {
  try { mkdirSync(directory, { mode: 0o700 }); }
  catch (error) { if (error.code !== "EEXIST") throw error; }
  if (!lstatSync(directory).isDirectory()) throw new Error("Unsafe prompt attachment directory.");
}

function safeFilename(name, index) {
  const ascii = name.normalize("NFKD").replace(/[^a-zA-Z0-9._-]/g, "_").replace(/^\.+/, "");
  // Keep the end (including extensions) for tools that infer file types.
  const short = ascii.length <= 180 ? ascii : `${ascii.slice(0, 150)}_${ascii.slice(-29)}`;
  return `${index + 1}-${short || "attachment"}`;
}

// Pi supports text and native image input only. Non-image (and non-native
// image) bytes are saved as inert workspace files and referenced in the prompt.
export function buildPromptInput(text, attachments, workspace) {
  const input = [];
  if (text) input.push({ type: "text", text });
  let directory = null;
  const discard = () => {
    if (!directory) return;
    try { rmSync(directory, { recursive: true, force: true }); } catch { /* best-effort after a rejected turn */ }
  };
  const references = [];
  try {
    for (const [index, attachment] of attachments.entries()) {
      const { name, mediaType, base64Data, bytes } = attachment;
      if (isInlinePromptImage(mediaType, bytes)) {
        input.push({ type: "image", mediaType, base64Data });
        continue;
      }
      const base = ".code-space/prompt-attachments";
      if (!directory) {
        if (!workspace || !lstatSync(workspace).isDirectory()) throw new Error("Companion workspace unavailable.");
        privateDirectory(join(workspace, ".code-space"));
        privateDirectory(join(workspace, base));
        directory = mkdtempSync(join(workspace, base, "upload-"));
        // Scope the ignore rule to this batch, including the ignore file itself.
        writeFileSync(join(directory, ".gitignore"), "*\n", { flag: "wx", mode: 0o600 });
      }
      const filename = safeFilename(name, index);
      writeFileSync(join(directory, filename), Buffer.from(base64Data, "base64"), { flag: "wx", mode: 0o600 });
      references.push(JSON.stringify({ name, path: `${base}/${basename(directory)}/${filename}`, mediaType, bytes }));
    }
  } catch {
    discard();
    throw new Error("Could not save prompt attachments inside the companion workspace.");
  }
  if (references.length) input.push({ type: "text", text: `Attached files (workspace-relative paths; open with your tools as needed):\n${references.join("\n")}` });
  if (!input.length) input.push({ type: "text", text: "" });
  return { input, discard };
}
