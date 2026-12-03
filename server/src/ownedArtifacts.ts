import type { ToolDetails } from "./toolDetails";

// Ownership is evidence of a completed, confirmed native write call. A
// read, an edit to an existing file, a shell command or an unverified tool
// result cannot make a file appear in the agent's artifact menu.
function relativePath(value: unknown, workspaceRoot: string): string | null {
  if (typeof value !== "string" || !value || value.length > 2000 || /[\x00-\x1f\x7f\\]/.test(value)) return null;
  const relative = value.startsWith(`${workspaceRoot}/`) ? value.slice(workspaceRoot.length + 1) : value;
  if (relative.startsWith("/") || relative.split("/").includes("..")) return null;
  const normalized = relative.split("/").filter((segment) => segment && segment !== ".").join("/");
  return normalized || null;
}

export function confirmedWritePath(details: ToolDetails | null, workspaceRoot: string): string | null {
  if (!details || details.status !== "completed" || details.failureReason || details.truncated) return null;
  // The pilot sets this only after a successful native Pi write, even when
  // the submitted body was too large to keep in the transcript.
  if (details.tool === "write") return relativePath(details.writtenFile?.path, workspaceRoot);
  if (details.tool !== "write_file" || !details.args || !details.output || details.args.length > 1024 * 1024) return null;
  let args: unknown;
  try { args = JSON.parse(details.args); } catch { return null; }
  if (!args || typeof args !== "object" || Array.isArray(args)) return null;
  const { path, content } = args as { path?: unknown; content?: unknown };
  if (typeof content !== "string") return null;
  const submitted = relativePath(path, workspaceRoot);
  const match = details.output.trim().match(/^wrote (\d+) bytes to ([^\r\n]+)$/);
  if (!submitted || !match || Number(match[1]) !== new TextEncoder().encode(content).length) return null;
  return relativePath(match[2], workspaceRoot) === submitted ? submitted : null;
}

export function confirmedWritePaths(details: ToolDetails | null, workspaceRoot: string): string[] {
  const single = confirmedWritePath(details, workspaceRoot);
  if (single) return [single];
  if (!details || details.tool !== "codemode" || !details.codemode?.calls?.length) return [];
  const paths: string[] = [];
  for (const call of details.codemode.calls) {
    if (call.status !== "ok" || !call.writtenFile) continue;
    const path = relativePath(call.writtenFile.path, workspaceRoot);
    if (path) paths.push(path);
  }
  return paths;
}

export function ownedArtifactPaths(rows: readonly { toolDetails: string | null }[], workspaceRoot: string, parseDetails: (raw: string | null) => ToolDetails | null): string[] {
  const paths = new Set<string>();
  for (const row of rows) {
    for (const path of confirmedWritePaths(parseDetails(row.toolDetails), workspaceRoot)) {
      paths.add(path);
    }
  }
  return [...paths]; // rows are newest first; repeat writes keep first position
}
