// Translate verified Pi tool results, not the model's requested changes, into
// the durable file/tool shapes that Code Space already knows how to display.
const MAX_FILE_BYTES = 256 * 1024;
const MAX_PATCH_BYTES = 2 * 1024 * 1024;
const MAX_FULL_ARGS = 128 * 1024;
const MAX_CODEMODE_CALLS = 200;
const MAX_CODEMODE_RAW_ARGS = 2000;
const MAX_CODEMODE_OUTPUT_PREVIEW = 1000;

const safePath = (path) => typeof path === "string" && path.length > 0 && path.length <= 1000 && !/[\x00-\x1f\x7f<>]/.test(path);
const collapse = (value, max = 180) => {
  if (typeof value !== "string") return null;
  const text = value.replace(/\s+/g, " ").trim();
  return text ? (text.length > max ? `${text.slice(0, max - 1)}…` : text) : null;
};

export function toolArguments(tool, args) {
  if (args === undefined) return undefined;
  const json = JSON.stringify(args);
  if (tool === "write" || tool === "edit" || tool === "write_todos") {
    if (Buffer.byteLength(json) <= MAX_FULL_ARGS) return json;
    // Preserve the path without persisting arbitrarily large file contents or
    // corrupting JSON via a string slice. Confirmed write metadata is separate.
    return JSON.stringify(safePath(args?.path) ? { path: args.path } : {});
  }
  if (tool === "codemode") {
    if (Buffer.byteLength(json) <= MAX_FULL_ARGS) return json;
    if (typeof args?.code === "string") {
      return JSON.stringify({ code: args.code.slice(0, 64 * 1024), truncated: true });
    }
    return JSON.stringify({ truncated: true });
  }
  return json.slice(0, 16000);
}

function summarizeCodemodeToolArgs(name, rawArgs) {
  if (typeof rawArgs !== "string" || !rawArgs.trim()) return null;
  let parsed;
  try { parsed = JSON.parse(rawArgs); } catch { return collapse(rawArgs, 160); }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return collapse(rawArgs, 160);
  const lower = name.toLowerCase();
  if (["read", "read_file", "write", "write_file", "edit", "edit_file", "ls"].includes(lower) && typeof parsed.path === "string") {
    return collapse(parsed.path, 160);
  }
  if (lower === "bash") {
    if (typeof parsed.description === "string" && parsed.description.trim()) return collapse(parsed.description, 160);
    if (typeof parsed.command === "string" && parsed.command.trim()) return collapse(`$ ${parsed.command}`, 160);
  }
  if (["grep", "search", "find"].includes(lower) && typeof parsed.pattern === "string") {
    const p = collapse(parsed.pattern, 100);
    const inPath = typeof parsed.path === "string" && parsed.path.trim() ? ` in ${collapse(parsed.path, 60)}` : "";
    return p ? `“${p}”${inPath}` : null;
  }
  if (typeof parsed.description === "string" && parsed.description.trim()) return collapse(parsed.description, 160);
  if (typeof parsed.path === "string" && parsed.path.trim()) return collapse(parsed.path, 160);
  if (typeof parsed.title === "string" && parsed.title.trim()) return collapse(parsed.title, 160);
  if (typeof parsed.command === "string" && parsed.command.trim()) return collapse(`$ ${parsed.command}`, 160);
  if (typeof parsed.number === "number" && Number.isInteger(parsed.number) && parsed.number > 0) return `#${parsed.number}`;
  for (const value of Object.values(parsed)) {
    if (typeof value === "string" && value.trim()) return collapse(value, 160);
  }
  return null;
}

function normalizeCodemodeStatus(status) {
  switch (String(status ?? "").toLowerCase()) {
    case "running": case "inprogress": case "in_progress": return "running";
    case "error": case "failed": return "error";
    case "cancelled": case "canceled": case "aborted": return "cancelled";
    default: return "ok";
  }
}

export function adaptCodemodeDetails(details, usage, childMetaById) {
  const rawCalls = Array.isArray(details?.calls) ? details.calls : [];
  const calls = [];
  for (let i = 0; i < Math.min(rawCalls.length, MAX_CODEMODE_CALLS); i++) {
    const raw = rawCalls[i];
    if (!raw || typeof raw !== "object") continue;
    const id = typeof raw.id === "string" && raw.id ? raw.id.slice(0, 240) : `call-${i + 1}`;
    const name = typeof raw.name === "string" && raw.name.trim() ? raw.name.trim().replace(/[\x00-\x1f\x7f]/g, "").slice(0, 120) : "tool";
    const kind = name === "models.classify" ? "classify" : name === "models.generateImages" ? "image" : "tool";
    const status = normalizeCodemodeStatus(raw.status);
    const durationMs = Number.isFinite(raw.durationMs) && raw.durationMs >= 0 ? Math.round(raw.durationMs) : null;
    const rawArgs = typeof raw.args === "string" ? raw.args.slice(0, MAX_CODEMODE_RAW_ARGS) : null;
    const model = kind !== "tool" && rawArgs ? collapse(rawArgs, 200) : null;
    const argsSummary = kind === "tool" ? summarizeCodemodeToolArgs(name, rawArgs) : null;
    const costUsd = Number.isFinite(raw.cost) && raw.cost >= 0 ? Number(raw.cost) : null;
    const error = typeof raw.error === "string" && raw.error.trim() ? raw.error.trim().slice(0, 500) : null;
    const child = childMetaById?.get(id);
    const entry = {
      id, kind, name, status, durationMs, argsSummary, rawArgs, model, costUsd, error,
      ...(child?.writtenFile ? { writtenFile: child.writtenFile } : {}),
      ...(child?.patchSummary ? { patchSummary: child.patchSummary } : {}),
      ...(child?.outputPreview ? { outputPreview: child.outputPreview.slice(0, MAX_CODEMODE_OUTPUT_PREVIEW) } : {}),
    };
    calls.push(entry);
  }
  const omittedCalls = Math.max(0, rawCalls.length - MAX_CODEMODE_CALLS);
  let parsedUsage = null;
  if (usage && typeof usage === "object") {
    const input = Number.isFinite(usage.input) && usage.input >= 0 ? Math.round(usage.input) : 0;
    const output = Number.isFinite(usage.output) && usage.output >= 0 ? Math.round(usage.output) : 0;
    const totalTokens = Number.isFinite(usage.totalTokens) && usage.totalTokens >= 0 ? Math.round(usage.totalTokens) : input + output;
    const costUsd = Number.isFinite(usage.cost?.total) && usage.cost.total >= 0 ? Number(usage.cost.total) : null;
    if (totalTokens > 0 || (costUsd !== null && costUsd > 0)) {
      parsedUsage = { input, output, totalTokens, costUsd };
    }
  }
  return {
    calls,
    ...(omittedCalls > 0 ? { omittedCalls } : {}),
    ...(parsedUsage ? { usage: parsedUsage } : {}),
  };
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
