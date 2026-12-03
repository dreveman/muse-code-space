import type { ToolDetails } from "../../server/src/toolDetails";
import { codemodeHeaderDetail, codemodeMetric } from "./codemodePresentation.ts";
import { searchMetric, searchPreviewForTool } from "./searchOutput.ts";
// File views use verified read results or confirmed native writes.
// Unknown/failed calls keep their raw view.
export type FileLine = { number: number; text: string };
export type FilePreview = { lines: FileLine[]; bytes: number; partial: boolean; path: string | null };
const MAX_FILE_PREVIEW_BYTES = 256 * 1024;
const MAX_FILE_PREVIEW_LINES = 10_000;

function contentLines(content: string): string[] {
  if (!content) return [];
  const lines = content.replace(/\r\n/g, "\n").split("\n");
  if (lines.length > 1 && lines.at(-1) === "") lines.pop();
  return lines;
}
function safePreview(lines: FileLine[], bytes: number, partial: boolean, path: string | null): FilePreview | null {
  if (lines.length > MAX_FILE_PREVIEW_LINES || bytes > MAX_FILE_PREVIEW_BYTES) return null;
  return { lines, bytes, partial, path };
}
export function filePreviewForTool(details: ToolDetails | null): FilePreview | null {
  if (!details || details.status !== "completed" || details.failureReason) return null;
  if (details.tool?.toLowerCase() === "read_file" || details.tool?.toLowerCase() === "read") {
    const output = details.output;
    if (!output || output.length > MAX_FILE_PREVIEW_BYTES || !/^Read text file `[^`\n]+`\.\r?\n/.test(output)) return null;
    const header = /^Read text file `([^`\n]+)`\.\r?\n/.exec(output);
    const body = output.slice(header![0].length);
    const lines: FileLine[] = [];
    for (const row of contentLines(body)) {
      const match = /^(\d+)\|(.*)$/.exec(row);
      if (!match || !Number.isSafeInteger(Number(match[1])) || Number(match[1]) < 1 ||
          (lines.length > 0 && Number(match[1]) !== lines.at(-1)!.number + 1)) return null;
      lines.push({ number: Number(match[1]), text: match[2]! });
    }
    const partial = details.truncated || (details.outputRef?.byteLen ?? 0) > new TextEncoder().encode(output).length;
    return safePreview(lines, new TextEncoder().encode(lines.map(line => line.text).join("\n")).length, partial, header![1] ?? null);
  }
  const tool = details.tool?.toLowerCase();
  if (tool === "write_file" || tool === "write") {
    if (!details.args || details.args.length > MAX_FILE_PREVIEW_BYTES * 2) return null;
    let args: { path?: unknown; content?: unknown } | null;
    try { args = JSON.parse(details.args); } catch { return null; }
    if (typeof args?.content !== "string") return null;
    const { path, content } = args;
    const bytes = new TextEncoder().encode(content).length;
    // Only show the attempted body as the written file on confirmed success.
    if (tool === "write") {
      if (typeof path !== "string" || details.writtenFile?.path !== path || details.writtenFile.byteLen !== bytes) return null;
    } else {
      const confirmation = /^wrote (\d+) bytes to /i.exec(details.output ?? "");
      if (!confirmation || Number(confirmation[1]) !== bytes) return null;
    }
    return safePreview(contentLines(content).map((text, i) => ({ number: i + 1, text })), bytes, false, typeof path === "string" ? path : null);
  }
  return null;
}
export type ImagePreview = { path: string };
// Binary raster images have no verified text wrapper, so they can never be
// a numbered file view. A completed read of one gets a thumbnail instead,
// loaded from the workspace like Markdown images. SVG is deliberately not
// here: its reads return source text and keep the numbered view above.
const IMAGE_EXTENSIONS = new Set(["png", "jpg", "jpeg", "gif", "webp"]);
export function imagePreviewForTool(details: ToolDetails | null): ImagePreview | null {
  if (!details || details.status !== "completed" || details.failureReason) return null;
  const tool = details.tool?.toLowerCase();
  if (tool !== "read_file" && tool !== "read") return null;
  if (filePreviewForTool(details)) return null;
  if (!details.args || details.args.length > 200_000) return null;
  let path: unknown;
  try { path = (JSON.parse(details.args) as { path?: unknown }).path; } catch { return null; }
  if (typeof path !== "string" || !path || path.length > 1000 || /[\x00-\x1f\x7f<>]/.test(path) || /^\w+:\/\//.test(path)) return null;
  const ext = path.split(/[\\/]/).at(-1)?.split(".").at(-1)?.toLowerCase() ?? "";
  return IMAGE_EXTENSIONS.has(ext) ? { path } : null;
}
export type SkillPreview = { name: string; scope: string | null; description: string | null; body: string; lines: number; bytes: number };
// A loaded skill is a Markdown document the agent is about to follow, so a
// completed read_skill gets a rendered-Markdown view (see ToolEvent), never
// a numbered file view. Parsing fails closed: no usable name in the args,
// or no body in the output, keeps the generic raw view.
export function skillPreviewForTool(details: ToolDetails | null): SkillPreview | null {
  if (!details || details.status !== "completed" || details.failureReason) return null;
  if (details.tool?.toLowerCase() !== "read_skill") return null;
  const output = details.output;
  if (!output || output.length > MAX_FILE_PREVIEW_BYTES) return null;
  if (!details.args || details.args.length > 200_000) return null;
  let rawName: unknown;
  try { rawName = (JSON.parse(details.args) as { name?: unknown }).name; } catch { return null; }
  if (typeof rawName !== "string" || !rawName.trim() || rawName.length > 200 || /[\x00-\x1f\x7f]/.test(rawName)) return null;
  const argName = rawName.trim();
  let body = output.replace(/\r\n/g, "\n");
  let name = argName.split(/[:\\/]/).at(-1) ?? argName;
  let description: string | null = null;
  const frontmatter = /^---\n([\s\S]*?)\n---(?:\n|$)/.exec(body);
  if (frontmatter) {
    for (const row of frontmatter[1]!.split("\n")) {
      const field = /^([A-Za-z][\w-]*):\s*(.*)$/.exec(row);
      if (!field) continue;
      const value = field[2]!.trim().replace(/^["']|["']$/g, "");
      if (field[1] === "name" && value) name = value;
      if (field[1] === "description" && value) description = value.slice(0, 300);
    }
    body = body.slice(frontmatter[0].length).replace(/^\n+/, "");
  }
  if (!body.trim()) return null;
  const scope = argName.includes(":") ? argName.split(":")[0]! : null;
  const lines = body.split("\n").length;
  if (lines > MAX_FILE_PREVIEW_LINES) return null;
  return { name, scope, description, body, lines, bytes: new TextEncoder().encode(body).length };
}
export type TodoStatus = "pending" | "in_progress" | "completed" | "cancelled";
export type TodoItem = { text: string; status: TodoStatus };
export type TodosPreview = { items: TodoItem[]; total: number; done: number; active: TodoItem | null };
const TODO_STATUSES = new Set<string>(["pending", "in_progress", "completed", "cancelled"]);
// write_todos replaces the whole plan on every call, and its args are the
// state (like write_file's content) — so the checklist renders from the
// parsed args, including while the call is still running. Any malformed
// item fails the whole preview closed to the generic raw view.
export function todosPreviewForTool(details: ToolDetails | null): TodosPreview | null {
  if (!details || details.failureReason) return null;
  if (details.tool?.toLowerCase() !== "write_todos") return null;
  const status = (details.status ?? "").toLowerCase();
  if (status !== "completed" && status !== "inprogress") return null;
  if (!details.args || details.args.length > 200_000) return null;
  let todos: unknown;
  try { todos = (JSON.parse(details.args) as { todos?: unknown }).todos; } catch { return null; }
  if (!Array.isArray(todos) || todos.length === 0 || todos.length > 200) return null;
  const items: TodoItem[] = [];
  for (const raw of todos) {
    if (!raw || typeof raw !== "object") return null;
    const { text, status: itemStatus } = raw as { text?: unknown; status?: unknown };
    if (typeof text !== "string" || !text.trim() || text.length > 500 || /[\x00-\x1f\x7f]/.test(text)) return null;
    if (typeof itemStatus !== "string" || !TODO_STATUSES.has(itemStatus)) return null;
    items.push({ text: text.trim(), status: itemStatus as TodoStatus });
  }
  return {
    items,
    total: items.length,
    done: items.filter((item) => item.status === "completed").length,
    active: items.find((item) => item.status === "in_progress") ?? null,
  };
}
export type UserInputAnswerPreview = { labels: string[]; freeText: string | null; note: string | null };
export type UserInputOptionPreview = { label: string; description: string | null; preview: string | null };
export type UserInputQuestionPreview = {
  id: string;
  header: string | null;
  question: string;
  mode: "single" | "multiple";
  options: UserInputOptionPreview[];
  answer: UserInputAnswerPreview | null;
};
export type UserInputPreview = { questions: UserInputQuestionPreview[]; total: number; answered: number; unanswered: boolean };

function cleanPreviewText(value: unknown, max: number): string | null {
  if (typeof value !== "string") return null;
  const text = value.replace(/\s+/g, " ").trim();
  return text && text.length <= max && !/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(text) ? text : null;
}
function optionPreviewText(value: unknown): string | null {
  const content = typeof value === "string" ? value : (value as { content?: unknown } | null)?.content;
  if (typeof content !== "string" || content.length > 4000 || !cleanPreviewText(content, 4000)) return null;
  return content.trim();
}
// A request_user_input call is a structured question, not a blob of JSON:
// render its questions from the args (meaningful while the agent is still
// waiting) and mark the answers once the completed output carries them.
// Anything malformed fails the whole preview closed to the generic view.
const USER_INPUT_TOOLS = new Set([
  "request_user_input",
  "askuserrichform",
  "ask_user_rich_form",
  "mcp__code_space__askuserrichform",
  "mcp__code_space__ask_user_rich_form",
  "ask_rich_user_input",
  "askrichuserinput",
  "mcp__code_space__ask_rich_user_input",
]);

export function userInputPreviewForTool(details: ToolDetails | null): UserInputPreview | null {
  if (!details || details.failureReason) return null;
  const toolName = details.tool?.toLowerCase() ?? "";
  if (!USER_INPUT_TOOLS.has(toolName)) return null;
  const status = (details.status ?? "").toLowerCase();
  if (status !== "completed" && status !== "inprogress") return null;
  if (!details.args || details.args.length > 200_000) return null;
  let parsed: unknown;
  try { parsed = JSON.parse(details.args); } catch { return null; }
  const isRichFormTool = toolName !== "request_user_input";
  const rawQuestions =
    (parsed as { questions?: unknown })?.questions ??
    (parsed as { steps?: unknown })?.steps;
  if (!Array.isArray(rawQuestions) || rawQuestions.length === 0 || rawQuestions.length > 10) return null;

  const questions: UserInputQuestionPreview[] = [];
  let qIdx = 0;
  for (const raw of rawQuestions) {
    qIdx += 1;
    if (!raw || typeof raw !== "object") return null;
    const record = raw as Record<string, unknown>;
    const id = cleanPreviewText(record.id, 200) ?? (isRichFormTool ? `q-${qIdx}` : null);
    const questionText = cleanPreviewText(record.question, 2000);
    const header = record.header === undefined ? null : cleanPreviewText(record.header, 120);
    if (record.header !== undefined && header === null) return null;
    if (!id || (!questionText && !header)) return null;
    const selection = (record.selection ?? { mode: "single" }) as Record<string, unknown>;
    const mode = selection.mode === undefined ? "single" : selection.mode;
    if (mode !== "single" && mode !== "multiple") return null;
    const rawOptions = record.options === undefined ? [] : record.options;
    if (!Array.isArray(rawOptions) || rawOptions.length > 10) return null;
    const options: UserInputOptionPreview[] = [];
    for (const rawOption of rawOptions) {
      if (!rawOption || typeof rawOption !== "object") return null;
      const option = rawOption as Record<string, unknown>;
      const label = cleanPreviewText(option.label, 500);
      if (!label) return null;
      const description = option.description === undefined ? null : cleanPreviewText(option.description, 1000);
      if (option.description !== undefined && description === null) return null;
      options.push({ label, description, preview: optionPreviewText(option.preview) });
    }
    questions.push({ id, header, question: questionText ?? header!, mode, options, answer: null });
  }

  // Answers, when the completed output carries them in any of the shapes
  // the host returns (`{"answered": true, "answers": {"<question text>": ...}}`
  // for AskUserRichForm, or array-shaped `answers` for request_user_input).
  let unanswered = false;
  if (details.output && details.output.length <= 200_000) {
    try {
      const out: unknown = JSON.parse(details.output);
      unanswered = (out as { answered?: unknown })?.answered === false;
      const rawAnswersField = (out as { answers?: unknown })?.answers;
      if (rawAnswersField && typeof rawAnswersField === "object" && !Array.isArray(rawAnswersField)) {
        const mapRecord = rawAnswersField as Record<string, unknown>;
        for (const question of questions) {
          const val = mapRecord[question.question] ?? (question.header ? mapRecord[question.header] : undefined) ?? mapRecord[question.id];
          if (val === undefined || val === null) continue;
          const known = new Set(question.options.map((o) => o.label));
          if (Array.isArray(val)) {
            const labels = val.filter((v): v is string => typeof v === "string" && v.trim().length > 0);
            if (labels.length > 0) question.answer = { labels, freeText: null, note: null };
          } else if (typeof val === "string" && val.trim()) {
            const trimmed = val.trim();
            if (known.has(trimmed)) {
              question.answer = { labels: [trimmed], freeText: null, note: null };
            } else {
              question.answer = { labels: [], freeText: cleanPreviewText(trimmed, 500), note: null };
            }
          }
        }
      } else {
        const list = Array.isArray(out) ? out
          : Array.isArray(rawAnswersField) ? rawAnswersField
          : Array.isArray((out as { selections?: unknown })?.selections) ? (out as { selections: unknown[] }).selections
          : [];
        const byId = new Map<string, Record<string, unknown>>();
        for (const entry of list) {
          if (!entry || typeof entry !== "object") continue;
          const record = entry as Record<string, unknown>;
          const qid = cleanPreviewText(record.questionId ?? record.id, 200);
          if (qid) byId.set(qid, record);
        }
        for (const question of questions) {
          const entry = byId.get(question.id);
          if (!entry) continue;
          const labels: string[] = [];
          if (typeof entry.selectedLabel === "string" && entry.selectedLabel.trim()) labels.push(entry.selectedLabel.trim());
          if (Array.isArray(entry.selectedLabels)) {
            for (const label of entry.selectedLabels) {
              if (typeof label === "string" && label.trim() && !labels.includes(label.trim())) labels.push(label.trim());
            }
          }
          const known = new Set(question.options.map((option) => option.label));
          const validLabels = question.options.length > 0 ? labels.filter((label) => known.has(label)) : labels;
          const filePath = cleanPreviewText(entry.filePath, 260);
          const rawFree = cleanPreviewText(entry.freeText ?? entry.text ?? entry.value, 500);
          const freeText = filePath
            ? [rawFree, `Saved to ${filePath}`].filter(Boolean).join(" · ")
            : rawFree;
          const note = cleanPreviewText(entry.note, 500);
          if (validLabels.length > 0) question.answer = { labels: validLabels, freeText: null, note };
          else if (freeText) question.answer = { labels: [], freeText, note };
        }
      }
    } catch { /* keep the questions; the raw view still has the output */ }
  }
  return { questions, total: questions.length, answered: questions.filter((q) => q.answer !== null).length, unanswered };
}

export function fileMetric(preview: FilePreview): string {
  const more = preview.partial ? "+" : "";
  if (preview.bytes >= 10 * 1024) return `${Math.round(preview.bytes / 1024)}${more} KB`;
  return `${preview.lines.length}${more} ${preview.lines.length === 1 && !preview.partial ? "line" : "lines"}`;
}

export type ToolViewKind = "plain" | "json" | "diff" | "file" | "command" | "agent-list" | "search" | "skill" | "todos" | "user-input" | "codemode";
export type ToolPresentation = { adapterId: string; name: string; detail: string | null; view: ToolViewKind; showDuration: boolean; metric: string | null; command: string | null; emphasizeName: boolean };
export type ToolContext = { label: string; details: ToolDetails | null; running: boolean; workspaceRoot: string };

type ToolAdapter = {
  id: string;
  tools: ReadonlySet<string>;
  label: (ctx: ToolContext, args: Record<string, unknown> | null, failed: boolean) => Pick<ToolPresentation, "name" | "detail">;
  view: ToolViewKind;
  /** Opt out only when timing adds no useful signal; all tools show it by default. */
  showDuration?: boolean;
  metric?: (ctx: ToolContext) => string | null;
  command?: (args: Record<string, unknown> | null) => string | null;
  emphasizeName?: (ctx: ToolContext) => boolean;
};

const NAME_LIMIT = 120;
function parseArgs(raw: string | null | undefined): Record<string, unknown> | null {
  if (!raw || raw.length > 200_000) return null;
  try {
    const value: unknown = JSON.parse(raw);
    return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null;
  } catch { return null; }
}
function displayPath(value: unknown, root: string): string | null {
  if (typeof value !== "string" || !value || value.length > 1000 || /[\x00-\x1f\x7f<>]/.test(value) || /^\w+:\/\//.test(value)) return null;
  // A path outside this workspace may include a username or secret location;
  // use only its basename. Keep useful relative paths within the workspace.
  const path = value.startsWith(`${root}/`) ? value.slice(root.length + 1) : value.startsWith("/") ? value.split("/").at(-1)! : value;
  if (!path || path.startsWith("../") || path.includes("/../") || path.length > NAME_LIMIT || !/^[\p{L}\p{N} _./~-]+$/u.test(path)) return null;
  return path;
}
function actionLabel(verb: string, past: string, failed: string, ctx: ToolContext, args: Record<string, unknown> | null): Pick<ToolPresentation, "name" | "detail"> {
  const problem = !!ctx.details?.failureReason || /^(failed|rejected|cancelled|canceled)$/i.test(ctx.details?.status ?? "");
  return { name: ctx.running ? verb : problem ? failed : past, detail: displayPath(args?.path, ctx.workspaceRoot) };
}
const fileStat = (ctx: ToolContext) => { const preview = filePreviewForTool(ctx.details); return preview ? fileMetric(preview) : null; };
function bashDescription(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const text = value.replace(/\s+/g, " ").trim();
  return text && text.length <= 140 && !/[\x00-\x1f\x7f]/.test(text) ? text : null;
}
function bashCommand(args: Record<string, unknown> | null): string | null {
  const command = args?.command;
  return typeof command === "string" && command.length <= 200_000 ? command : null;
}
function nonzeroBashExit(ctx: ToolContext): boolean {
  if (ctx.running) return false;
  const reason = ctx.details?.failureReason ?? "";
  const match = /\bprocess exited with status ([1-9]\d*)\b/i.exec(reason);
  return match !== null;
}
function searchPattern(value: unknown): string | null {
  if (typeof value !== "string" || !value || /[\x00-\x1f\x7f]/.test(value)) return null;
  return `“${value.length > 90 ? `${value.slice(0, 87)}…` : value}”`;
}
function skillDetail(args: Record<string, unknown> | null): string | null {
  const name = args?.name;
  if (typeof name !== "string") return null;
  const text = name.trim();
  return text && text.length <= 120 && !/[\x00-\x1f\x7f]/.test(text) ? text : null;
}
function todosDetail(args: Record<string, unknown> | null): string | null {
  if (!Array.isArray(args?.todos)) return null;
  for (const raw of args.todos) {
    if (raw && typeof raw === "object" && (raw as { status?: unknown }).status === "in_progress") {
      return shortDetail((raw as { text?: unknown }).text);
    }
  }
  return null;
}
const todosStat = (ctx: ToolContext) => {
  const preview = todosPreviewForTool(ctx.details);
  return preview ? `${preview.done}/${preview.total} done` : null;
};
function userInputDetail(args: Record<string, unknown> | null): string | null {
  if (typeof args?.title === "string" && args.title.trim()) {
    return shortDetail(args.title);
  }
  const list = Array.isArray(args?.questions)
    ? args.questions
    : Array.isArray(args?.steps)
      ? args.steps
      : null;
  if (!list) return null;
  const first = list[0] as Record<string, unknown> | null;
  return shortDetail(first?.header) ?? shortDetail(first?.question);
}
const userInputStat = (ctx: ToolContext) => {
  const preview = userInputPreviewForTool(ctx.details);
  if (!preview) return null;
  if (preview.answered > 0) return `${preview.answered}/${preview.total} answered`;
  return `${preview.total} ${preview.total === 1 ? "question" : "questions"}`;
};
const skillStat = (ctx: ToolContext) => {
  const preview = skillPreviewForTool(ctx.details);
  if (!preview) return null;
  if (preview.bytes >= 10 * 1024) return `${Math.round(preview.bytes / 1024)} KB`;
  return `${preview.lines} ${preview.lines === 1 ? "line" : "lines"}`;
};
function messageFailed(ctx: ToolContext): boolean {
  return !ctx.running && (!!ctx.details?.failureReason || /^(failed|rejected|cancelled|canceled)$/i.test(ctx.details?.status ?? "") ||
    /^Not delivered:/i.test(ctx.details?.output?.trim() ?? ""));
}
function shortDetail(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const text = value.replace(/\s+/g, " ").trim();
  if (!text || /[\x00-\x1f\x7f]/.test(text)) return null;
  return text.length > 90 ? `${text.slice(0, 87)}…` : text;
}
function githubAction(verb: string, past: string, detail: string | null, ctx: ToolContext, failed: boolean): Pick<ToolPresentation, "name" | "detail"> {
  // GitHub tool errors carry a "Failed:" prefix (MCP isError does not
  // reliably surface as a failed status), like send_message's marker.
  const problem = failed || /^Failed:/i.test(ctx.details?.output?.trim() ?? "");
  return { name: ctx.running ? verb : problem ? `${verb} failed` : past, detail };
}
function githubPrDetail(args: Record<string, unknown> | null): string | null {
  return typeof args?.number === "number" && Number.isInteger(args.number) && args.number > 0 ? `#${args.number}` : null;
}
function githubListDetail(args: Record<string, unknown> | null): string | null {
  return shortDetail(args?.repo) ?? (typeof args?.state === "string" && args.state !== "open" ? args.state : null);
}
function githubMonitorDetail(args: Record<string, unknown> | null): string | null {
  if (!args) return null;
  const rawList = [
    ...(Array.isArray(args.pr_ids) ? args.pr_ids : []),
    ...(Array.isArray(args.numbers) ? args.numbers : []),
    ...(args.number !== undefined ? [args.number] : []),
  ];
  const labels: string[] = [];
  for (const item of rawList) {
    const num = typeof item === "number"
      ? item
      : typeof item === "string"
        ? Number(item.trim().replace(/^.*#/, ""))
        : NaN;
    if (Number.isInteger(num) && num > 0) {
      const label = `PR #${num}`;
      if (!labels.includes(label)) labels.push(label);
    }
  }
  return labels.length > 0 ? labels.join(", ") : null;
}
function githubMonitorLabel(ctx: ToolContext, args: Record<string, unknown> | null, failed: boolean): Pick<ToolPresentation, "name" | "detail"> {
  const stopping = args?.stop === true || args?.action === "unsubscribe";
  return githubAction(
    stopping ? "Stopping monitoring" : "Starting monitoring",
    stopping ? "Stopped monitoring" : "Started monitoring",
    githubMonitorDetail(args),
    ctx,
    failed,
  );
}
const adapters: readonly ToolAdapter[] = [
  { id: "bash", tools: new Set(["bash"]), label: (ctx, args) => ({ name: ctx.running ? "Running bash" : "Ran bash", detail: bashDescription(args?.description) }), view: "command", command: bashCommand, emphasizeName: nonzeroBashExit },
  {
    id: "codemode",
    tools: new Set(["codemode"]),
    label: (ctx, _args, failed) => ({
      name: ctx.running ? "Running codemode" : failed ? "Codemode failed" : "Ran codemode",
      detail: codemodeHeaderDetail(ctx.details, ctx.running),
    }),
    view: "codemode",
    showDuration: true,
    metric: (ctx) => codemodeMetric(ctx.details),
    emphasizeName: (ctx) => !ctx.running && (!!ctx.details?.failureReason || /^(failed|rejected|cancelled|canceled)$/i.test(ctx.details?.status ?? "")),
  },
  { id: "read", tools: new Set(["read_file", "read"]), label: (ctx, args) => actionLabel("Reading", "Read", "Read failed", ctx, args), view: "file", showDuration: false, metric: fileStat },
  { id: "write", tools: new Set(["write_file", "write"]), label: (ctx, args) => actionLabel("Writing", "Wrote", "Write failed", ctx, args), view: "file", showDuration: false, metric: fileStat },
  { id: "edit", tools: new Set(["edit_file", "edit"]), label: (ctx, args) => actionLabel("Editing", "Edited", "Edit failed", ctx, args), view: "diff", showDuration: false },
  { id: "search", tools: new Set(["search", "grep"]), label: (ctx, args, failed) => ({ name: ctx.running ? "Searching" : failed ? "Search failed" : "Searched", detail: searchPattern(args?.pattern) }), view: "search", metric: (ctx) => { const preview = searchPreviewForTool(ctx.details); return preview ? searchMetric(preview) : null; } },
  { id: "skill", tools: new Set(["read_skill"]), label: (ctx, args) => ({ name: ctx.running ? "Reading skill" : ctx.details?.failureReason || /^(failed|rejected|cancelled|canceled)$/i.test(ctx.details?.status ?? "") ? "Read skill failed" : "Read skill", detail: skillDetail(args) }), view: "skill", showDuration: false, metric: skillStat },
  { id: "todos", tools: new Set(["write_todos"]), label: (ctx, args, failed) => ({ name: ctx.running ? "Updating plan" : failed ? "Plan update failed" : "Updated plan", detail: todosDetail(args) }), view: "todos", showDuration: false, metric: todosStat, emphasizeName: (ctx) => !ctx.running && (!!ctx.details?.failureReason || /^(failed|rejected|cancelled|canceled)$/i.test(ctx.details?.status ?? "")) },
  { id: "user-input", tools: USER_INPUT_TOOLS, label: (ctx, args, failed) => ({ name: ctx.running ? "Asking you" : failed ? "Question failed" : "Asked you", detail: userInputDetail(args) }), view: "user-input", metric: userInputStat, emphasizeName: (ctx) => !ctx.running && (!!ctx.details?.failureReason || /^(failed|rejected|cancelled|canceled)$/i.test(ctx.details?.status ?? "")) },
  { id: "message", tools: new Set(["mcp__code_space__send_message"]), label: (ctx) => ({ name: ctx.running ? "Sending message" : messageFailed(ctx) ? "Message failed" : "Sent message", detail: null }), view: "plain", emphasizeName: messageFailed },
  { id: "agents", tools: new Set(["mcp__code_space__list_agents"]), label: (ctx) => actionLabel("Listing agents", "Listed agents", "Listing agents failed", ctx, null), view: "agent-list", showDuration: false },
  { id: "github-create-pr", tools: new Set(["mcp__code_space__github_create_pr"]), label: (ctx, args, failed) => githubAction("Creating pull request", "Created pull request", shortDetail(args?.title), ctx, failed), view: "plain" },
  { id: "github-pr-status", tools: new Set(["mcp__code_space__github_pr_status"]), label: (ctx, args, failed) => githubAction("Checking pull request", "Checked pull request", githubPrDetail(args), ctx, failed), view: "plain", showDuration: false },
  { id: "github-list-prs", tools: new Set(["mcp__code_space__github_list_prs"]), label: (ctx, args, failed) => githubAction("Listing pull requests", "Listed pull requests", githubListDetail(args), ctx, failed), view: "plain", showDuration: false },
  { id: "github-monitor-pr", tools: new Set(["mcp__code_space__github_monitor_pr"]), label: githubMonitorLabel, view: "plain", showDuration: false },
  {
    id: "preview-screenshot",
    tools: new Set(["mcp__code_space__preview_screenshot"]),
    label: (ctx, args, failed) =>
      githubAction(
        "Capturing preview",
        "Captured preview",
        typeof args?.port === "number" ? `:${args.port}${typeof args.path === "string" && args.path !== "/" ? args.path : ""}` : shortDetail(args?.title),
        ctx,
        failed,
      ),
    view: "plain",
    showDuration: false,
  },
];

function compactTool(label: string): string {
  return label.split(" · ", 1)[0]?.trim() || "tool";
}
export function toolPresentation(ctx: ToolContext): ToolPresentation {
  if (!ctx.details?.tool) {
    // Rows saved before tool IDs were persisted retain their original label.
    const [name, ...detail] = ctx.label.split(" · ");
    return { adapterId: "legacy", name: name || "tool", detail: detail.join(" · ") || null, view: "plain", showDuration: true, metric: null, command: null, emphasizeName: false };
  }
  const rawTool = (ctx.details.tool?.trim() || compactTool(ctx.label)).replace(/[\x00-\x1f\x7f]/g, "").slice(0, NAME_LIMIT) || "tool";
  const tool = rawTool.toLocaleLowerCase();
  const failed = !!ctx.details?.failureReason || /^(failed|rejected|cancelled|canceled)$/i.test(ctx.details?.status ?? "");
  const adapter = adapters.find((entry) => entry.tools.has(tool));
  if (adapter) {
    const args = parseArgs(ctx.details?.args);
    const label = adapter.label(ctx, args, failed);
    return { adapterId: adapter.id, ...label, view: adapter.view, showDuration: adapter.showDuration ?? true,
      metric: adapter.metric?.(ctx) ?? null, command: adapter.command?.(args) ?? null, emphasizeName: adapter.emphasizeName?.(ctx) ?? false };
  }
  // Unknown tools are still named, never silently hidden. If their result is
  // JSON the expanded view gets token-level syntax highlighting.
  const name = ctx.running ? `Running ${rawTool}` : failed ? `Failed ${rawTool}` : `Ran ${rawTool}`;
  let view: ToolViewKind = "plain";
  const output = ctx.details?.output;
  if (output && output.length <= 200_000) {
    try { JSON.parse(output); view = "json"; } catch { /* plain output */ }
  }
  return { adapterId: "generic", name, detail: null, view, showDuration: true, metric: null, command: null, emphasizeName: false };
}
