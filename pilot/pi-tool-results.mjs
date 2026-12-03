// Translate verified Pi tool results, not the model's requested changes, into
// the durable file/tool shapes that Code Space already knows how to display.
const MAX_FILE_BYTES = 256 * 1024;
const MAX_PATCH_BYTES = 2 * 1024 * 1024;
const MAX_FULL_ARGS = 128 * 1024;

const safePath = (path) => typeof path === "string" && path.length > 0 && path.length <= 1000 && !/[\x00-\x1f\x7f<>]/.test(path);

export function toolArguments(tool, args) {
  if (args === undefined) return undefined;
  const json = JSON.stringify(args);
  if (tool === "write" || tool === "edit" || tool === "write_todos") {
    if (Buffer.byteLength(json) <= MAX_FULL_ARGS) return json;
    // Preserve the path without persisting arbitrarily large file contents or
    // corrupting JSON via a string slice. Confirmed write metadata is separate.
    return JSON.stringify(safePath(args?.path) ? { path: args.path } : {});
  }
  return json.slice(0, 16000);
}

// Pi's native `edit` supplies a single-file unified patch. Consume exact hunk
// lengths so file contents such as "---" are not mistaken for a new header.
export function parsePiEditPatch(raw, expectedPath) {
  if (!safePath(expectedPath) || typeof raw !== "string" || Buffer.byteLength(raw) > MAX_PATCH_BYTES) return null;
  const lines = raw.replace(/\r\n/g, "\n").split("\n");
  if (lines.at(-1) === "") lines.pop();
  if (lines[0] !== `--- ${expectedPath}` || lines[1] !== `+++ ${expectedPath}`) return null;
  const hunks = [];
  let added = 0, removed = 0, total = 0;
  for (let i = 2; i < lines.length;) {
    const header = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@(?: .*)?$/.exec(lines[i++]);
    if (!header || hunks.length >= 500) return null;
    const oldStart = Number(header[1]), oldLines = Number(header[2] ?? 1);
    const newStart = Number(header[3]), newLines = Number(header[4] ?? 1);
    if (![oldStart, oldLines, newStart, newLines].every(Number.isSafeInteger) || oldLines + newLines === 0) return null;
    const hunk = { oldStart, oldLines, newStart, newLines, lines: [] };
    let old = 0, next = 0;
    while (i < lines.length && !lines[i].startsWith("@@ ")) {
      const line = lines[i++];
      if (line.length > 16000 || ++total > 20000) return null;
      switch (line[0]) {
        case " ": old++; next++; break;
        case "-": old++; removed++; break;
        case "+": next++; added++; break;
        case "\\": if (line !== "\\ No newline at end of file") return null; break;
        default: return null;
      }
      if (old > oldLines || next > newLines) return null;
      hunk.lines.push(line);
    }
    if (old !== oldLines || next !== newLines) return null;
    hunks.push(hunk);
  }
  return hunks.length && added + removed > 0 ? {
    document: { files: [{ path: expectedPath, hunks }] }, summary: { files: 1, added, removed },
  } : null;
}

export function adaptPiToolResult(tool, args, result, output) {
  const path = args?.path;
  if (tool === "write" && safePath(path) && typeof args?.content === "string" &&
      output === `Successfully wrote to ${path}`) {
    return { writtenFile: { path, byteLen: Buffer.byteLength(args.content) } };
  }
  if (tool === "edit") {
    const patch = parsePiEditPatch(result?.details?.patch, path);
    return patch ? { patch } : {};
  }
  if (tool === "read" && safePath(path) && !path.includes("`") && typeof result?.structuredContent === "string" &&
      output === result.structuredContent && output && Buffer.byteLength(output) <= MAX_FILE_BYTES) {
    const start = args.offset ?? 1;
    if (!Number.isSafeInteger(start) || start < 1) return {};
    const lines = output.replace(/\r\n/g, "\n").split("\n");
    if (lines.at(-1) === "") lines.pop();
    if (lines.length > 10000 || !Number.isSafeInteger(start + lines.length)) return {};
    const truncated = Boolean(result?.details?.truncation || (args.limit > 0 && lines.length >= args.limit));
    // Pi loads skills by reading SKILL.md. Preserve the existing rendered
    // skill view for a full read whose frontmatter identifies it as a skill.
    if (start === 1 && !truncated && /(?:^|\/)SKILL\.md$/.test(path)) {
      const frontmatter = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(output)?.[1];
      if (frontmatter && /^name:[ \t]*\S/m.test(frontmatter)) {
        return { tool: "read_skill", args: JSON.stringify({ name: path.split("/").at(-2) || "skill", path }) };
      }
    }
    return { output: `Read text file \`${path}\`.\n${lines.map((line, index) => `${start + index}|${line}`).join("\n")}`, numbered: true, truncated };
  }
  return {};
}
