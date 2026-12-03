import type { PilotItem } from "./pilotEvents";

export type ToolRef = { id: string; byteLen: number; availability: string; mediaType: string | null; kind: string | null };
export type PatchSummary = { files: number; added: number; removed: number };
export type CodemodeCallKind = "tool" | "classify" | "image";
export type CodemodeCallStatus = "running" | "ok" | "error" | "cancelled";
export type CodemodeCall = {
  id: string;
  kind: CodemodeCallKind;
  name: string;
  status: CodemodeCallStatus;
  durationMs: number | null;
  argsSummary: string | null;
  rawArgs: string | null;
  model: string | null;
  costUsd: number | null;
  error: string | null;
  writtenFile?: { path: string; byteLen: number };
  patchSummary?: PatchSummary;
  outputPreview?: string;
};
export type CodemodeUsage = {
  input: number;
  output: number;
  totalTokens: number;
  costUsd: number | null;
};
export type CodemodeDetails = {
  calls: CodemodeCall[];
  omittedCalls?: number;
  usage?: CodemodeUsage;
};
export type ToolDetails = {
  tool: string | null;
  status: string | null;
  args: string | null;
  output: string | null;
  failureReason: string | null;
  truncated: boolean;
  writtenFile?: { path: string; byteLen: number };
  outputRef: ToolRef | null;
  patchRef: ToolRef | null;
  patchSummary: PatchSummary | null;
  codemode?: CodemodeDetails;
};

function validRef(ref: PilotItem["outputRef"] | unknown): ToolRef | null {
  if (!ref || typeof ref !== "object") return null;
  const value = ref as Record<string, unknown>;
  if (typeof value.id !== "string" || !value.id || !Number.isSafeInteger(value.byteLen) || (value.byteLen as number) < 0) return null;
  return { id: value.id, byteLen: value.byteLen as number,
    availability: typeof value.availability === "string" ? value.availability : "unknown",
    mediaType: typeof value.mediaType === "string" ? value.mediaType : null,
    kind: typeof value.kind === "string" ? value.kind : null };
}
function validPatchSummary(value: unknown): PatchSummary | null {
  if (!value || typeof value !== "object") return null;
  const record = value as Record<string, unknown>;
  if (![record.files, record.added, record.removed].every(n => Number.isSafeInteger(n) && (n as number) >= 0)) return null;
  return { files: record.files as number, added: record.added as number, removed: record.removed as number };
}

function validWrittenFile(value: unknown): ToolDetails["writtenFile"] {
  if (!value || typeof value !== "object") return undefined;
  const { path, byteLen } = value as Record<string, unknown>;
  if (typeof path !== "string" || !path || path.length > 1000 || /[\x00-\x1f\x7f]/.test(path) ||
      typeof byteLen !== "number" || !Number.isSafeInteger(byteLen) || byteLen < 0) return undefined;
  return { path, byteLen };
}

const CODEMODE_KINDS = new Set<string>(["tool", "classify", "image"]);
const CODEMODE_STATUSES = new Set<string>(["running", "ok", "error", "cancelled"]);

function boundedString(value: unknown, max: number): string | null {
  if (typeof value !== "string" || !value) return null;
  return value.length > max ? value.slice(0, max) : value;
}

function validCodemode(value: unknown): CodemodeDetails | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const record = value as Record<string, unknown>;
  if (!Array.isArray(record.calls)) return undefined;
  const calls: CodemodeCall[] = [];
  for (const raw of record.calls.slice(0, 200)) {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) continue;
    const item = raw as Record<string, unknown>;
    const id = boundedString(item.id, 240);
    const name = boundedString(item.name, 120);
    if (!id || !name) continue;
    const kind = typeof item.kind === "string" && CODEMODE_KINDS.has(item.kind) ? item.kind as CodemodeCallKind : "tool";
    const status = typeof item.status === "string" && CODEMODE_STATUSES.has(item.status) ? item.status as CodemodeCallStatus : "ok";
    const durationMs = typeof item.durationMs === "number" && Number.isFinite(item.durationMs) && item.durationMs >= 0
      ? Math.round(item.durationMs) : null;
    const costUsd = typeof item.costUsd === "number" && Number.isFinite(item.costUsd) && item.costUsd >= 0
      ? item.costUsd : null;
    const writtenFile = validWrittenFile(item.writtenFile);
    const patchSummary = validPatchSummary(item.patchSummary);
    const outputPreview = boundedString(item.outputPreview, 1000);
    calls.push({
      id, kind, name, status, durationMs,
      argsSummary: boundedString(item.argsSummary, 200),
      rawArgs: boundedString(item.rawArgs, 2000),
      model: boundedString(item.model, 200),
      costUsd,
      error: boundedString(item.error, 500),
      ...(writtenFile && { writtenFile }),
      ...(patchSummary && { patchSummary }),
      ...(outputPreview && { outputPreview }),
    });
  }
  const omittedCalls = typeof record.omittedCalls === "number" && Number.isSafeInteger(record.omittedCalls) && record.omittedCalls > 0
    ? record.omittedCalls : undefined;
  let usage: CodemodeUsage | undefined;
  if (record.usage && typeof record.usage === "object" && !Array.isArray(record.usage)) {
    const u = record.usage as Record<string, unknown>;
    const input = typeof u.input === "number" && Number.isSafeInteger(u.input) && u.input >= 0 ? u.input : 0;
    const output = typeof u.output === "number" && Number.isSafeInteger(u.output) && u.output >= 0 ? u.output : 0;
    const totalTokens = typeof u.totalTokens === "number" && Number.isSafeInteger(u.totalTokens) && u.totalTokens >= 0
      ? u.totalTokens : input + output;
    const costUsd = typeof u.costUsd === "number" && Number.isFinite(u.costUsd) && u.costUsd >= 0 ? u.costUsd : null;
    if (totalTokens > 0 || (costUsd !== null && costUsd > 0)) {
      usage = { input, output, totalTokens, costUsd };
    }
  }
  return {
    calls,
    ...(omittedCalls !== undefined && { omittedCalls }),
    ...(usage && { usage }),
  };
}

export function toolDetailsFromItem(item: PilotItem): ToolDetails {
  const writtenFile = validWrittenFile(item.writtenFile);
  const codemode = validCodemode(item.codemode);
  return {
    tool: item.tool ?? null,
    status: item.status ?? null,
    args: item.args ?? null,
    output: item.visibleOutput ?? null,
    failureReason: item.failureReason ?? null,
    truncated: item.truncated === true,
    ...(writtenFile && { writtenFile }),
    outputRef: validRef(item.outputRef),
    patchRef: validRef(item.patchRef),
    patchSummary: validPatchSummary(item.patchSummary),
    ...(codemode && { codemode }),
  };
}

export function parseToolDetails(raw: string | null): ToolDetails | null {
  if (!raw) return null;
  try {
    const value = JSON.parse(raw) as Record<string, unknown>;
    if (!value || typeof value !== "object" || Array.isArray(value)) return null;
    const writtenFile = validWrittenFile(value.writtenFile);
    const codemode = validCodemode(value.codemode);
    return {
      tool: typeof value.tool === "string" ? value.tool : null,
      status: typeof value.status === "string" ? value.status : null,
      args: typeof value.args === "string" ? value.args : null,
      output: typeof value.output === "string" ? value.output : null,
      failureReason: typeof value.failureReason === "string" ? value.failureReason : null,
      truncated: value.truncated === true,
      ...(writtenFile && { writtenFile }),
      outputRef: validRef(value.outputRef),
      patchRef: validRef(value.patchRef),
      patchSummary: validPatchSummary(value.patchSummary),
      ...(codemode && { codemode }),
    };
  } catch { return null; }
}
