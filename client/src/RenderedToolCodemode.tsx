import { memo, useMemo, useState } from "react";
import type { CodemodeCall } from "../../server/src/toolDetails";
import {
  CODEMODE_STATUS_GLYPHS,
  formatSubcallDuration,
  formatUsdCost,
  humanizeSubtoolName,
  type CodemodeDisplayRow,
  type CodemodePreview,
} from "./codemodePresentation";
import { CodeFileLines } from "./CodeFileLines";

const OUTPUT_PREVIEW_LINES = 24;

function workspaceRelativePath(rawPath: string | null | undefined, workspaceRoot: string): string | null {
  if (!rawPath || typeof rawPath !== "string") return null;
  const candidate = rawPath.startsWith(`${workspaceRoot}/`) ? rawPath.slice(workspaceRoot.length + 1) : rawPath;
  if (!candidate || candidate.startsWith("/") || candidate.includes("\\") || candidate.split("/").includes("..") || /[\x00-\x1f\x7f]/.test(candidate)) {
    return null;
  }
  return candidate;
}

function fileTargetForCall(call: CodemodeCall, workspaceRoot: string): string | null {
  if (call.writtenFile?.path) return workspaceRelativePath(call.writtenFile.path, workspaceRoot);
  if (call.kind !== "tool") return null;
  const lower = call.name.toLowerCase();
  if (!["read", "read_file", "write", "write_file", "edit", "edit_file"].includes(lower)) return null;
  if (!call.rawArgs) return null;
  try {
    const parsed = JSON.parse(call.rawArgs) as { path?: unknown };
    return typeof parsed?.path === "string" ? workspaceRelativePath(parsed.path, workspaceRoot) : null;
  } catch {
    return null;
  }
}

function formatRawArgs(raw: string | null): string | null {
  if (!raw) return null;
  try {
    return JSON.stringify(JSON.parse(raw), null, 2);
  } catch {
    return raw;
  }
}

function statusClass(status: CodemodeCall["status"]): string {
  switch (status) {
    case "ok": return "is-ok";
    case "running": return "is-running";
    case "error": return "is-error";
    case "cancelled": return "is-cancelled";
  }
}

const SingleCallRow = memo(function SingleCallRow({
  call,
  displayModel,
  workspaceRoot,
  onOpenFile,
  nested = false,
}: {
  call: CodemodeCall;
  displayModel: string | null;
  workspaceRoot: string;
  onOpenFile?: (path: string) => void;
  nested?: boolean;
}) {
  const [open, setOpen] = useState(false);
  const isModel = call.kind === "classify" || call.kind === "image";
  const dur = formatSubcallDuration(call.durationMs);
  const cost = formatUsdCost(call.costUsd);
  const fileTarget = onOpenFile ? fileTargetForCall(call, workspaceRoot) : null;
  const hasDetail = !isModel && Boolean(call.rawArgs || call.outputPreview || call.error);
  const formattedArgs = useMemo(() => (open ? formatRawArgs(call.rawArgs) : null), [open, call.rawArgs]);

  return (
    <div
      className={`tool-codemode-call ${statusClass(call.status)}${isModel ? ` is-model is-${call.kind}` : ""}${nested ? " is-nested" : ""}`}
      data-kind={call.kind}
      data-status={call.status}
    >
      <div className="tool-codemode-call-main">
        {hasDetail ? (
          <button
            type="button"
            className="tool-codemode-call-trigger"
            aria-expanded={open}
            onClick={() => setOpen((v) => !v)}
          >
            <span className={`tool-codemode-glyph ${statusClass(call.status)}`} aria-hidden="true">
              {CODEMODE_STATUS_GLYPHS[call.status]}
            </span>
            <span className="tool-codemode-call-label">{humanizeSubtoolName(call.name)}</span>
            {call.argsSummary && <span className="tool-codemode-call-summary">{call.argsSummary}</span>}
            {call.patchSummary && (
              <span className="tool-diff-counts" aria-label={`${call.patchSummary.added} additions, ${call.patchSummary.removed} deletions`}>
                <span className="add">+{call.patchSummary.added}</span>{" "}
                <span className="remove">−{call.patchSummary.removed}</span>
              </span>
            )}
          </button>
        ) : (
          <div className="tool-codemode-call-static">
            <span className={`tool-codemode-glyph ${statusClass(call.status)}`} aria-hidden="true">
              {CODEMODE_STATUS_GLYPHS[call.status]}
            </span>
            <span className="tool-codemode-call-label">{humanizeSubtoolName(call.name)}</span>
            {isModel && displayModel && (
              <span className={`tool-codemode-model-pill is-${call.kind}`} title={call.model ?? displayModel}>
                {displayModel}
              </span>
            )}
            {!isModel && call.argsSummary && <span className="tool-codemode-call-summary">{call.argsSummary}</span>}
          </div>
        )}
        <div className="tool-codemode-call-meta">
          {fileTarget && onOpenFile && (
            <button
              type="button"
              className="tool-codemode-open"
              title={`Open current file: ${fileTarget}`}
              onClick={(event) => { event.stopPropagation(); onOpenFile(fileTarget); }}
            >
              Open
            </button>
          )}
          {cost && <span className="tool-codemode-cost" title="Model call cost">{cost}</span>}
          {dur && <span className="tool-codemode-dur">{dur}</span>}
        </div>
      </div>
      {call.error && (isModel || !open) && (
        <div className="tool-codemode-call-error">{call.error}</div>
      )}
      {open && hasDetail && (
        <div className="tool-codemode-call-drawer">
          {formattedArgs && (
            <div className="tool-codemode-drawer-block">
              <div className="tool-codemode-drawer-label">Args</div>
              <pre>{formattedArgs}</pre>
            </div>
          )}
          {call.outputPreview && (
            <div className="tool-codemode-drawer-block">
              <div className="tool-codemode-drawer-label">Output</div>
              <pre>{call.outputPreview}</pre>
            </div>
          )}
          {call.error && (
            <div className="tool-codemode-drawer-block is-error">
              <div className="tool-codemode-drawer-label">Error</div>
              <pre>{call.error}</pre>
            </div>
          )}
        </div>
      )}
    </div>
  );
});

const BatchModelRow = memo(function BatchModelRow({
  row,
  workspaceRoot,
  onOpenFile,
}: {
  row: Extract<CodemodeDisplayRow, { type: "batch" }>;
  workspaceRoot: string;
  onOpenFile?: (path: string) => void;
}) {
  const [open, setOpen] = useState(false);
  const overallStatus: CodemodeCall["status"] = row.runningCount > 0
    ? "running"
    : row.errorCount === row.calls.length
      ? "error"
      : row.cancelledCount === row.calls.length
        ? "cancelled"
        : "ok";
  const avgDur = formatSubcallDuration(row.avgDurationMs);
  const cost = formatUsdCost(row.totalCostUsd);
  const firstError = row.calls.find((c) => c.error)?.error ?? null;
  const counts: string[] = [];
  if (row.runningCount > 0) counts.push(`${row.runningCount} running`);
  if (row.okCount > 0) counts.push(`${row.okCount} ok`);
  if (row.errorCount > 0) counts.push(`${row.errorCount} failed`);
  if (row.cancelledCount > 0) counts.push(`${row.cancelledCount} cancelled`);

  return (
    <div className={`tool-codemode-call is-model is-${row.kind} is-batch ${statusClass(overallStatus)}`} data-kind={row.kind}>
      <div className="tool-codemode-call-main">
        <button
          type="button"
          className="tool-codemode-call-trigger"
          aria-expanded={open}
          onClick={() => setOpen((v) => !v)}
        >
          <span className={`tool-codemode-glyph ${statusClass(overallStatus)}`} aria-hidden="true">
            {CODEMODE_STATUS_GLYPHS[overallStatus]}
          </span>
          <span className="tool-codemode-call-label">{row.kind === "classify" ? "Classify" : "Image"}</span>
          <span className={`tool-codemode-model-pill is-${row.kind}`} title={row.model}>
            {row.displayModel}
          </span>
          <span className="tool-codemode-batch-count">×{row.calls.length}</span>
          {counts.length > 0 && <span className="tool-codemode-call-summary">{counts.join(" · ")}</span>}
        </button>
        <div className="tool-codemode-call-meta">
          {cost && <span className="tool-codemode-cost" title="Total batch cost">{cost}</span>}
          {avgDur && <span className="tool-codemode-dur" title="Average call latency">avg {avgDur}</span>}
        </div>
      </div>
      {!open && row.errorCount > 0 && firstError && (
        <div className="tool-codemode-call-error">
          {row.errorCount > 1 ? `${row.errorCount} failed — ` : ""}
          {firstError}
        </div>
      )}
      {open && (
        <div className="tool-codemode-batch-children">
          {row.calls.map((call, index) => (
            <SingleCallRow
              key={`${call.id}:${index}`}
              call={call}
              displayModel={row.displayModel}
              workspaceRoot={workspaceRoot}
              onOpenFile={onOpenFile}
              nested
            />
          ))}
        </div>
      )}
    </div>
  );
});

export const ToolCodemodeView = memo(function ToolCodemodeView({
  preview,
  workspaceRoot,
  failureReason,
  showAllOutput,
  needsStoredOutput,
  loadingFull,
  fullError,
  onToggleOutput,
  onOpenFile,
}: {
  preview: CodemodePreview;
  workspaceRoot: string;
  failureReason: string | null;
  showAllOutput: boolean;
  needsStoredOutput: boolean;
  loadingFull: boolean;
  fullError: string | null;
  onToggleOutput: () => void;
  onOpenFile?: (path: string) => void;
}) {
  const [showScript, setShowScript] = useState(false);

  const captionParts: string[] = [];
  if (preview.totalCalls > 0) {
    captionParts.push(`${preview.totalCalls} ${preview.totalCalls === 1 ? "call" : "calls"}`);
    const breakdown: string[] = [];
    if (preview.toolCount > 0) breakdown.push(`${preview.toolCount} ${preview.toolCount === 1 ? "tool" : "tools"}`);
    if (preview.classifyCount > 0) breakdown.push(`${preview.classifyCount} classify`);
    if (preview.imageCount > 0) breakdown.push(`${preview.imageCount} ${preview.imageCount === 1 ? "image" : "images"}`);
    if (breakdown.length > 1) captionParts.push(breakdown.join(", "));
  }
  if (preview.errorCount > 0) captionParts.push(`${preview.errorCount} failed`);
  if (preview.output.wallTimeText) captionParts.push(preview.output.wallTimeText);
  if (preview.usage) {
    if (preview.usage.totalTokens > 0) captionParts.push(`${preview.usage.totalTokens.toLocaleString()} tok`);
    const totalCost = formatUsdCost(preview.usage.costUsd);
    if (totalCost) captionParts.push(totalCost);
  }

  const outputLines = useMemo(
    () => (preview.output.body ? preview.output.body.split("\n") : []),
    [preview.output.body],
  );
  const hasMoreOutput = outputLines.length > OUTPUT_PREVIEW_LINES;
  const visibleOutput = showAllOutput ? preview.output.body : outputLines.slice(0, OUTPUT_PREVIEW_LINES).join("\n");

  const scriptLines = useMemo(
    () => (showScript && preview.code ? preview.code.replace(/\r\n/g, "\n").split("\n").map((text, index) => ({ number: index + 1, text })) : []),
    [showScript, preview.code],
  );

  return (
    <div className="tool-codemode">
      {captionParts.length > 0 && (
        <div className="tool-diff-caption">{captionParts.join(" · ")}</div>
      )}

      {preview.modelChips.length > 0 && (
        <div className="tool-codemode-models" role="list" aria-label="Models used by script">
          {preview.modelChips.map((chip) => {
            const chipCost = formatUsdCost(chip.totalCostUsd);
            return (
              <span
                key={`${chip.kind}:${chip.model}`}
                role="listitem"
                className={`tool-codemode-chip is-${chip.kind}${chip.errorCount > 0 ? " has-error" : ""}${chip.runningCount > 0 ? " is-running" : ""}`}
                title={`${chip.kind === "classify" ? "Classification" : "Image"} model: ${chip.model}`}
              >
                <span className="tool-codemode-chip-kind">{chip.kind === "classify" ? "Classify" : "Image"}</span>
                <span className="tool-codemode-chip-model">{chip.displayModel}</span>
                {chip.count > 1 && <span className="tool-codemode-chip-count">×{chip.count}</span>}
                {chip.errorCount > 0 && <span className="tool-codemode-chip-err">({chip.errorCount} err)</span>}
                {chipCost && <span className="tool-codemode-chip-cost">{chipCost}</span>}
              </span>
            );
          })}
        </div>
      )}

      {preview.rows.length > 0 && (
        <div className="tool-codemode-calls" role="list" aria-label="Codemode sub-calls">
          {preview.rows.map((row) => (
            <div key={row.key} role="listitem">
              {row.type === "batch" ? (
                <BatchModelRow row={row} workspaceRoot={workspaceRoot} onOpenFile={onOpenFile} />
              ) : (
                <SingleCallRow
                  call={row.call}
                  displayModel={row.displayModel}
                  workspaceRoot={workspaceRoot}
                  onOpenFile={onOpenFile}
                />
              )}
            </div>
          ))}
          {preview.omittedCalls > 0 && (
            <div className="tool-codemode-omitted">+{preview.omittedCalls} more calls not shown</div>
          )}
        </div>
      )}

      {preview.output.body && (
        <div className="tool-codemode-section">
          <div className="tool-codemode-section-label">Output</div>
          <pre className="tool-codemode-output">{visibleOutput}</pre>
          {fullError && <p className="tool-output-error" role="alert">{fullError}</p>}
          {(needsStoredOutput || hasMoreOutput) && (
            <button type="button" className="tool-more" disabled={loadingFull} onClick={onToggleOutput}>
              {loadingFull ? "Loading full output…" : showAllOutput ? "Show fewer" : needsStoredOutput ? "Show all output" : `Show all ${outputLines.length} lines`}
            </button>
          )}
        </div>
      )}

      {preview.output.consoleOutput && (
        <div className="tool-codemode-section">
          <div className="tool-codemode-section-label">Console</div>
          <pre className="tool-codemode-console">{preview.output.consoleOutput}</pre>
        </div>
      )}

      {(preview.output.scriptError || failureReason) && (
        <div className="tool-codemode-error" role="alert">
          <div className="tool-codemode-section-label">Script error</div>
          <pre>{preview.output.scriptError ?? failureReason}</pre>
        </div>
      )}

      {preview.code !== null && (
        <div className="tool-codemode-script">
          <button
            type="button"
            className="tool-codemode-script-toggle"
            aria-expanded={showScript}
            onClick={() => setShowScript((v) => !v)}
          >
            {showScript ? "Hide script" : `Show script · ${preview.codeLines} ${preview.codeLines === 1 ? "line" : "lines"}`}
            {preview.codeTruncated ? " (truncated)" : ""}
          </button>
          {showScript && (
            <div className="tool-codemode-script-body">
              <CodeFileLines lines={scriptLines} path="script.js" complete={!preview.codeTruncated} />
            </div>
          )}
        </div>
      )}
    </div>
  );
});
