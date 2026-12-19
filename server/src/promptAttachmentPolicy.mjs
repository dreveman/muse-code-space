// Shared by the composer, app actions and pilot. The total stays below the
// pilot's 25 MB JSON request limit even after base64 expansion.
export const MAX_PROMPT_FILES = 8;
export const MAX_PROMPT_FILE_BYTES = 10 * 1024 * 1024;
export const MAX_PROMPT_TOTAL_BYTES = 16 * 1024 * 1024;
export const MAX_PROMPT_FILE_BASE64 = Math.ceil(MAX_PROMPT_FILE_BYTES / 3) * 4;
export const FILE_MIME_PATTERN = /^[a-z0-9][a-z0-9!#$&^_.+-]*\/[a-z0-9][a-z0-9!#$&^_.+-]*$/i;
export const INLINE_IMAGE_PATTERN = /^image\/(?:png|jpeg|gif|webp)$/i;
export const FILE_NAME_PATTERN = /^[^\x00-\x1f\x7f/\\]{1,260}$/;

// Measure valid padded standard base64, including empty files, without decoding.
export function promptBase64Bytes(value) {
  if (typeof value !== "string" || value.length > MAX_PROMPT_FILE_BASE64 || value.length % 4 || !/^[A-Za-z0-9+/]*={0,2}$/.test(value)) return -1;
  return value.length / 4 * 3 - (value.endsWith("==") ? 2 : value.endsWith("=") ? 1 : 0);
}

export function promptFileMediaType(value) {
  return typeof value === "string" && value.length <= 200 && FILE_MIME_PATTERN.test(value) ? value.toLowerCase() : "application/octet-stream";
}

export function isInlinePromptImage(mediaType, bytes) {
  return bytes > 0 && INLINE_IMAGE_PATTERN.test(mediaType);
}
