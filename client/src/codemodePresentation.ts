import type { CodemodeCall, CodemodeCallStatus, CodemodeDetails, CodemodeUsage, ToolDetails } from "../../server/src/toolDetails";

export type CodemodeModelChip = {
  kind: "classify" | "image";
  model: string;
  displayModel: string;
  count: number;
  runningCount: number;
  errorCount: number;
  totalCostUsd: number | null;
};

export type CodemodeDisplayRow =
  | { type: "single"; key: string; call: CodemodeCall; displayModel: string | null }
  | {
      type: "batch";
      key: string;
      kind: "classify" | "image";
      model: string;
      displayModel: string;
      calls: CodemodeCall[];
      okCount: number;
      runningCount: number;
      errorCount: number;
      cancelledCount: number;
      avgDurationMs: number | null;
      totalCostUsd: number | null;
    };

export type ParsedCodemodeOutput = {
  wallTimeText: string | null;
  failed: boolean;
  body: string;
  consoleOutput: string | null;
  scriptError: string | null;
};

export type CodemodePreview = {
  code: string | null;
  codeLines: number;
  codeTruncated: boolean;
  calls: CodemodeCall[];
  omittedCalls: number;
  totalCalls: number;
  toolCount: number;
  classifyCount: number;
  imageCount: number;
  runningCount: number;
  errorCount: number;
  modelChips: CodemodeModelChip[];
  rows: CodemodeDisplayRow[];
  usage: CodemodeUsage | null;
  output: ParsedCodemodeOutput;
};

const BATCH_THRESHOLD = 4;

export function buildCodemodeModelLabels(calls: readonly CodemodeCall[]): Map<string, string> {
  const uniqueModels = new Set<string>();
  for (const call of calls) {
    if (call.kind !== "tool" && call.model) uniqueModels.add(call.model);
  }
  const shortCounts = new Map<string, number>();
  const shortByFull = new Map<string, string>();
  for (const full of uniqueModels) {
    const leaf = full.split("/").filter(Boolean).at(-1) ?? full;
    shortByFull.set(full, leaf);
    shortCounts.set(leaf, (shortCounts.get(leaf) ?? 0) + 1);
  }
  const result = new Map<string, string>();
  for (const full of uniqueModels) {
    const leaf = shortByFull.get(full)!;
    // Use short model name by default; disambiguate inline only if multiple
    // distinct provider/model IDs share the same leaf name.
    result.set(full, (shortCounts.get(leaf) ?? 0) > 1 ? full : leaf);
  }
  return result;
}

export function humanizeSubtoolName(name: string): string {
  const lower = name.toLowerCase();
  switch (lower) {
    case "read": case "read_file": return "Read";
    case "write": case "write_file": return "Write";
    case "edit": case "edit_file": return "Edit";
    case "bash": return "Bash";
    case "grep": case "search": return "Search";
    case "find": return "Find";
    case "ls": return "List";
    case "write_todos": return "Plan";
    case "askuserquestion": case "request_user_input": return "Ask";
    case "models.classify": return "Classify";
    case "models.generateimages": return "Image";
    case "mcp__code_space__send_message": return "Message";
    case "mcp__code_space__list_agents": return "List agents";
    case "mcp__code_space__github_create_pr": return "Create PR";
    case "mcp__code_space__github_pr_status": return "PR status";
    case "mcp__code_space__github_list_prs": return "List PRs";
    case "mcp__code_space__github_monitor_pr": return "Monitor PR";
    case "mcp__code_space__preview_screenshot": return "Preview";
    case "mcp__code_space__askuserrichform": return "Rich form";
    default: {
      const mcp = /^mcp__([^_]+(?:_[^_]+)*)__(.+)$/.exec(name);
      if (mcp) return `${mcp[1]} · ${mcp[2]}`;
      return name;
    }
  }
}

export function formatSubcallDuration(ms: number | null): string | null {
  if (ms === null || !Number.isFinite(ms) || ms < 0) return null;
  if (ms < 1000) return `${Math.round(ms)}ms`;
  if (ms < 10_000) return `${(ms / 1000).toFixed(1)}s`;
  const secs = Math.round(ms / 1000);
  if (secs < 60) return `${secs}s`;
  const mins = Math.floor(secs / 60);
  return `${mins}m ${secs % 60}s`;
}

export function formatUsdCost(usd: number | null | undefined): string | null {
  if (usd === null || usd === undefined || !Number.isFinite(usd) || usd <= 0) return null;
  if (usd >= 0.01) return `$${usd.toFixed(2)}`;
  if (usd >= 0.001) return `$${usd.toFixed(3)}`;
  if (usd >= 0.0001) return `$${usd.toFixed(4)}`;
  return `$${usd.toPrecision(2)}`;
}

export function parseCodemodeOutput(raw: string | null | undefined): ParsedCodemodeOutput {
  if (!raw) return { wallTimeText: null, failed: false, body: "", consoleOutput: null, scriptError: null };
  let text = raw.replace(/\r\n/g, "\n");
  let wallTimeText: string | null = null;
  let failed = false;

  const header = /^(Script (completed|failed))\n(?:Wall time ([^\n]+)\n)?(?:Output:\n)?/.exec(text);
  if (header) {
    failed = header[2] === "failed";
    wallTimeText = header[3]?.trim() ?? null;
    text = text.slice(header[0].length);
  }

  let scriptError: string | null = null;
  const errIdx = text.indexOf("\nScript error:\n");
  if (errIdx >= 0) {
    failed = true;
    scriptError = text.slice(errIdx + "\nScript error:\n".length).trim();
    text = text.slice(0, errIdx);
  } else if (text.startsWith("Script error:\n")) {
    failed = true;
    scriptError = text.slice("Script error:\n".length).trim();
    text = "";
  }

  let consoleOutput: string | null = null;
  const consoleMatch = /(?:^|\n)<console_output>\n?([\s\S]*?)\n?<\/console_output>\s*$/.exec(text);
  if (consoleMatch) {
    consoleOutput = consoleMatch[1]!.trimEnd();
    text = text.slice(0, consoleMatch.index);
  }

  // Strip trailing note about empty output when script only produced sub-calls.
  const body = text.trimEnd();
  return { wallTimeText, failed, body, consoleOutput, scriptError };
}

export function buildCodemodeModelChips(calls: readonly CodemodeCall[], labels: Map<string, string>): CodemodeModelChip[] {
  const map = new Map<string, CodemodeModelChip>();
  for (const call of calls) {
    if (call.kind === "tool") continue;
    const model = call.model || "unknown";
    const key = `${call.kind}:${model}`;
    const existing = map.get(key);
    if (existing) {
      existing.count += 1;
      if (call.status === "running") existing.runningCount += 1;
      if (call.status === "error") existing.errorCount += 1;
      if (call.costUsd !== null) existing.totalCostUsd = (existing.totalCostUsd ?? 0) + call.costUsd;
    } else {
      map.set(key, {
        kind: call.kind,
        model,
        displayModel: labels.get(model) ?? model,
        count: 1,
        runningCount: call.status === "running" ? 1 : 0,
        errorCount: call.status === "error" ? 1 : 0,
        totalCostUsd: call.costUsd,
      });
    }
  }
  return [...map.values()];
}

export function groupCodemodeCalls(calls: readonly CodemodeCall[], labels: Map<string, string>): CodemodeDisplayRow[] {
  const rows: CodemodeDisplayRow[] = [];
  let i = 0;
  while (i < calls.length) {
    const first = calls[i]!;
    if (first.kind !== "tool" && first.model) {
      let end = i + 1;
      while (end < calls.length && calls[end]!.kind === first.kind && calls[end]!.model === first.model) {
        end += 1;
      }
      const runLen = end - i;
      if (runLen >= BATCH_THRESHOLD) {
        const slice = calls.slice(i, end);
        let okCount = 0, runningCount = 0, errorCount = 0, cancelledCount = 0;
        let durSum = 0, durCount = 0;
        let costSum = 0, hasCost = false;
        for (const c of slice) {
          if (c.status === "ok") okCount += 1;
          else if (c.status === "running") runningCount += 1;
          else if (c.status === "error") errorCount += 1;
          else cancelledCount += 1;
          if (c.durationMs !== null) { durSum += c.durationMs; durCount += 1; }
          if (c.costUsd !== null) { costSum += c.costUsd; hasCost = true; }
        }
        rows.push({
          type: "batch",
          key: `batch:${first.id}:${runLen}`,
          kind: first.kind,
          model: first.model,
          displayModel: labels.get(first.model) ?? first.model,
          calls: slice,
          okCount,
          runningCount,
          errorCount,
          cancelledCount,
          avgDurationMs: durCount > 0 ? Math.round(durSum / durCount) : null,
          totalCostUsd: hasCost ? costSum : null,
        });
        i = end;
        continue;
      }
    }
    rows.push({
      type: "single",
      key: `${first.id}:${i}`,
      call: first,
      displayModel: first.model ? (labels.get(first.model) ?? first.model) : null,
    });
    i += 1;
  }
  return rows;
}

function pluralizeTool(name: string, count: number): string {
  const lower = name.toLowerCase();
  if (lower === "read" || lower === "read_file") return count === 1 ? "1 read" : `${count} reads`;
  if (lower === "write" || lower === "write_file") return count === 1 ? "1 write" : `${count} writes`;
  if (lower === "edit" || lower === "edit_file") return count === 1 ? "1 edit" : `${count} edits`;
  if (lower === "bash") return count === 1 ? "1 bash" : `${count} bash`;
  if (lower === "grep" || lower === "search") return count === 1 ? "1 search" : `${count} searches`;
  if (lower === "find") return count === 1 ? "1 find" : `${count} finds`;
  const human = humanizeSubtoolName(name).toLowerCase();
  return `${count} ${human}`;
}

export function codemodeHeaderDetail(details: ToolDetails | null, running: boolean): string | null {
  const cm: CodemodeDetails | undefined = details?.codemode;
  if (!cm || cm.calls.length === 0) return null;
  const labels = buildCodemodeModelLabels(cm.calls);
  const toolCounts = new Map<string, number>();
  const classifyCalls: CodemodeCall[] = [];
  const imageCalls: CodemodeCall[] = [];
  for (const call of cm.calls) {
    if (call.kind === "classify") classifyCalls.push(call);
    else if (call.kind === "image") imageCalls.push(call);
    else {
      const key = call.name.toLowerCase();
      toolCounts.set(key, (toolCounts.get(key) ?? 0) + 1);
    }
  }
  const parts: string[] = [];
  const toolEntries = [...toolCounts.entries()];
  for (const [name, count] of toolEntries.slice(0, 2)) {
    parts.push(pluralizeTool(name, count));
  }
  if (toolEntries.length > 2) {
    const rest = toolEntries.slice(2).reduce((sum, [, c]) => sum + c, 0);
    parts.push(`${rest} more`);
  }
  if (classifyCalls.length > 0) {
    const models = [...new Set(classifyCalls.map((c) => c.model ? (labels.get(c.model) ?? c.model) : null).filter(Boolean))] as string[];
    const modelSuffix = models.length > 0
      ? ` (${models.length <= 2 ? models.join(", ") : `${models[0]}, +${models.length - 1}`})`
      : "";
    if (running) {
      const done = classifyCalls.filter((c) => c.status !== "running").length;
      parts.push(`${done}/${classifyCalls.length} classify${modelSuffix}`);
    } else {
      parts.push(`${classifyCalls.length} classify${modelSuffix}`);
    }
  }
  if (imageCalls.length > 0) {
    const models = [...new Set(imageCalls.map((c) => c.model ? (labels.get(c.model) ?? c.model) : null).filter(Boolean))] as string[];
    const modelSuffix = models.length > 0
      ? ` (${models.length <= 2 ? models.join(", ") : `${models[0]}, +${models.length - 1}`})`
      : "";
    parts.push(`${imageCalls.length} ${imageCalls.length === 1 ? "image" : "images"}${modelSuffix}`);
  }
  if (cm.omittedCalls && cm.omittedCalls > 0) parts.push(`+${cm.omittedCalls} more`);
  return parts.length > 0 ? parts.join(" · ") : null;
}

export function codemodeMetric(details: ToolDetails | null): string | null {
  const cm = details?.codemode;
  if (!cm) return null;
  const total = cm.calls.length + (cm.omittedCalls ?? 0);
  if (total === 0) return null;
  return `${total} ${total === 1 ? "call" : "calls"}`;
}

export function codemodePreviewForTool(details: ToolDetails | null): CodemodePreview | null {
  if (!details || details.tool?.toLowerCase() !== "codemode") return null;
  let code: string | null = null;
  let codeTruncated = false;
  if (details.args) {
    try {
      const parsed = JSON.parse(details.args) as { code?: unknown; truncated?: unknown };
      if (typeof parsed?.code === "string") {
        code = parsed.code;
        codeTruncated = parsed.truncated === true;
      }
    } catch { /* fall back to calls/output */ }
  }
  const calls = details.codemode?.calls ?? [];
  const omittedCalls = details.codemode?.omittedCalls ?? 0;
  const output = parseCodemodeOutput(details.output);
  if (code === null && calls.length === 0 && !output.body && !output.consoleOutput && !output.scriptError && !details.failureReason) {
    return null;
  }
  const labels = buildCodemodeModelLabels(calls);
  const modelChips = buildCodemodeModelChips(calls, labels);
  const rows = groupCodemodeCalls(calls, labels);
  let toolCount = 0, classifyCount = 0, imageCount = 0, runningCount = 0, errorCount = 0;
  for (const call of calls) {
    if (call.kind === "classify") classifyCount += 1;
    else if (call.kind === "image") imageCount += 1;
    else toolCount += 1;
    if (call.status === "running") runningCount += 1;
    if (call.status === "error") errorCount += 1;
  }
  const codeLines = code ? code.replace(/\r\n/g, "\n").split("\n").length : 0;
  return {
    code,
    codeLines,
    codeTruncated,
    calls,
    omittedCalls,
    totalCalls: calls.length + omittedCalls,
    toolCount,
    classifyCount,
    imageCount,
    runningCount,
    errorCount,
    modelChips,
    rows,
    usage: details.codemode?.usage ?? null,
    output,
  };
}

export const CODEMODE_STATUS_GLYPHS: Record<CodemodeCallStatus, string> = {
  ok: "✓",
  running: "●",
  error: "✕",
  cancelled: "○",
};
