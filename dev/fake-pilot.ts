import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer as createHttpServer, type Server as HttpServer } from "node:http";
import { relative, resolve } from "node:path";
import type { Duplex } from "node:stream";
// Real terminals (same module as the pilot): only the agent is fake.
import { createTerminalManager, handleTerminalRoute, terminalErrorStatus } from "../pilot/terminals.mjs";
import { listWorkspaceDirectory, readWorkspaceFile, readWorkspaceImage } from "../pilot/files.mjs";
import {
  capturePreviewScreenshot,
  createPreviewWsManager,
  discoverWorkspaceListeningPorts,
  isAllowedPreviewPort,
  probeLocalPort,
  proxyPreviewHttpRequest,
} from "../pilot/preview.mjs";
import { readGitVcsStatus } from "../pilot/vcsSmartlog.mjs";
import { validateAssistantAvatar } from "../pilot/assistant-avatar.mjs";
import { createSpotifyClient } from "../pilot/spotify.mjs";

// Fake pilot for local UI/action testing — no muse, no VM, no credentials.
//
//   bun run dev:fake-pilot          # 127.0.0.1:18793
//   bun run dev                     # auto-connects to :18793 when running
//
// Speaks the subset of the real pilot's HTTP API (pilot/pilot.mjs) that
// server/src/actions.ts calls, and plays a short scripted turn for every
// prompt: userMessage → toolCall (inProgress → completed) → agentMessage →
// turn_completed, a few hundred ms apart. Prompt keywords change the script:
//   "help" (or "triggers" / "list-triggers") → lists every prompt trigger
//   below in the transcript (rendered from FAKE_TRIGGERS — keep it in sync
//   with the keyword regexes in runTurn when adding a trigger).
//   "fail"   → turn_error instead of an answer
// Repo picks (`repo` on POST /sessions, from the composer's repo picker):
// a slug containing "fail" simulates a clone failure (422 repo_clone_failed,
// like the real pilot); any other slug "clones" instantly — the workspace
// gets a FAKE-CLONE.md marker and the slug rides the session_started meta.
//   "slow"   → 10s between steps (exercise spinners / interrupt)
//   "ask"    → a user_input request the UI must answer before the turn ends
//   "receive-message" → an incoming message from Pip (Juno when testing as Pip)
//   "workflow" → like the real pilot: a workflow launches, the turn ends while
//              it runs, its two child agents progress in the background, and
//              Muse then starts a turn on its own (host_turn_started) with
//              the combined answer. Cancel/result routes work on it.
//   "long-transcript [N] [live]" (or "benchmark [N] [live]") → generates a
//              realistic N-item transcript (default 200, up to 1500) covering
//              reasoning, TS/Py/CSS/Rust file reads & writes, structured edit
//              patches, multi-file searches, bash runs, peer/assistant messages,
//              workflows, and rich Markdown replies. Add "live" (or "stream")
//              to stream the tail steps over time after the bulk history lands.
// The response shapes mirror pilot.mjs; when the real pilot's API changes,
// update this file too. It is a test double, not a reference.

const PORT = Number(process.env.MUSE_CODE_SPACE_FAKE_PILOT_PORT ?? 18793);
// Pretend to run on another machine: reported as /health `home` (the dev
// server builds workspace paths from it). Unset = no `home`, i.e. the VM default.
const HOME = process.env.MUSE_CODE_SPACE_FAKE_PILOT_HOME;
// MUSE_CODE_SPACE_FAKE_PILOT_STATE=<file>: persist sessions + event history
// (like the real pilot's registry and transcripts) so restarts can be
// tested. Defaults to .dev/fake-pilot-state.json on the default dev port
// (18793) so `bun --watch` reloads never strand sessions in .dev/app.db.
const STATE_FILE =
  process.env.MUSE_CODE_SPACE_FAKE_PILOT_STATE ??
  (PORT === 18793 ? resolve(import.meta.dir, "..", ".dev", "fake-pilot-state.json") : undefined);
// MUSE_CODE_SPACE_FAKE_PILOT_ADMIT_DELAY_MS=<ms>: hold starts/turns
// before admitting the turn — a slow pilot, to test the UI's "Sending" state.
const ADMIT_DELAY_MS = Number(process.env.MUSE_CODE_SPACE_FAKE_PILOT_ADMIT_DELAY_MS ?? 0);
const activeClones = new Map<string, { repo: string; phase: string; percent: number | null; transferred: string | null }>();
// MUSE_CODE_SPACE_FAKE_PILOT_GITHUB=connected|disconnected: defaults to
// connected; set to "disconnected" (or "0" / "false" / "off" / "none") to
// test the "Connect GitHub · Work on your repos" state in the repo picker.
const GITHUB_ENABLED = !["0", "false", "off", "disconnected", "none"].includes(
  (process.env.MUSE_CODE_SPACE_FAKE_PILOT_GITHUB ?? "connected").trim().toLowerCase(),
);

type Event = { seq: number; type: string; at: string; [key: string]: unknown };
type PendingInput = {
  userInputId: string;
  turnId: string;
  title?: string;
  rich?: boolean;
  questions: Array<{
    id: string;
    header: string;
    question: string;
    kind?: string;
    required?: boolean;
    placeholder?: string;
    embed?: { type?: string; background?: "grid" | "dots" | "blank" };
    canvasPreset?: { background?: "grid" | "dots" | "blank" };
    selection: { mode: string; minSelections: number; maxSelections: number };
    options: Array<{ label: string; description?: string }>;
  }>;
  resolve: (answer: string) => void;
};
type Session = {
  id: string;
  title: string;
  /** Muse's name for the agent (session/rename); kept as given here. */
  name?: string;
  workspaceRoot?: string;
  /** Repo picked in the composer (`owner/repo`); simulated clone target. */
  repo?: string;
  /** Per-checkout commit author override (POST /sessions/:id/git-author). */
  gitAuthor?: { name: string; email: string } | null;
  appSessionId?: string;
  /** Companion SOUL.md sent at start/handoff; stored like the real pilot's meta. */
  soul?: string | null;
  projectBriefing?: string | null;
  initialTurnId?: string | null;
  nextPrNumber?: number;
  modelId: string;
  events: Event[];
  openTurn: string | null;
  cancel: (() => void) | null;
  inputs: Map<string, PendingInput>;
};

// Match the real pilot's entitlement-filtered catalog. Restart with `spark`
// or `wonder` to exercise upgrades and partial access; `full` exposes both.
const MODEL_ACCESS = process.env.MUSE_CODE_SPACE_FAKE_PILOT_MODEL_ACCESS ?? "full";
if (!["spark", "wonder", "full"].includes(MODEL_ACCESS)) {
  throw new Error("MUSE_CODE_SPACE_FAKE_PILOT_MODEL_ACCESS must be spark, wonder, or full.");
}
const MODELS = [
  { modelId: "muse-spark-1.3", displayLabel: "Muse Spark 1.3 (fake)" },
  // Default deliberately not first, like the real pilot's isDefault rule.
  { modelId: "muse-fake-fast", displayLabel: "Fake Fast", isDefault: true },
  ...(MODEL_ACCESS !== "spark" ? [{ modelId: "muse-wonder-1.0", displayLabel: "Muse Wonder 1.0" }] : []),
  ...(MODEL_ACCESS === "full" ? [{ modelId: "muse-wonder-full-1.0", displayLabel: "Muse Wonder Full 1.0" }] : []),
];

let seq = 0;
const sessions = new Map<string, Session>();
const toolOutputs = new Map<string, string>();
const sessionFiles = new Map<string, Map<string, string>>();
const museInbox: Array<{ seq: number; messageId: string; at: string; from: unknown; text: string }> = [];
// The user's Muse assistant (like the real pilot: default Jolly, Muse blue).
const assistant = { name: "Jolly", color: "#d0e4fc", avatar_data_url: null as string | null, user_name: null as string | null };
// Global git commit identity for the fake pilot (in-memory; POST
// /git-identity replaces it). Defaults to a clearly fake author so the
// composer's Commit-as prefill can be exercised; override with
// MUSE_CODE_SPACE_FAKE_GIT_NAME / MUSE_CODE_SPACE_FAKE_GIT_EMAIL, or set
// both empty for "no global author".
let fakeGitIdentity: { name: string; email: string } | null =
  process.env.MUSE_CODE_SPACE_FAKE_GIT_NAME !== undefined || process.env.MUSE_CODE_SPACE_FAKE_GIT_EMAIL !== undefined
    ? validGitAuthor({ name: process.env.MUSE_CODE_SPACE_FAKE_GIT_NAME ?? "", email: process.env.MUSE_CODE_SPACE_FAKE_GIT_EMAIL ?? "" })
    : { name: "Fake Dev", email: "fake-dev@example.com" };
// Simulated GitHub setup progress for the repo picker's setup dialog.
// Connected mode (the default) starts complete; disconnected mode starts
// with nothing done — including no global author, unless one was explicitly
// provided with the FAKE_GIT_* env vars — so every step can be exercised.
const githubSetup = { brokerDone: GITHUB_ENABLED, appDone: GITHUB_ENABLED, brokerRequested: false, appRequested: false, appHelpRequested: false };
// Fake GitHub repos for the composer's repo picker. FAKE_BROKER_REPOS is
// what GET /repos lists (the "installed" set, like an App installation);
// FAKE_SEARCHABLE_REPOS is deliberately absent from that list and only
// reachable through GET /repos/search — mirroring a public repo the user
// contributes to but the App is not installed on (e.g. google/perfetto),
// which is exactly the search-then-pin scenario. Offline-safe avatars.
const fakeRepoAvatar = (label: string, bg: string) =>
  `data:image/svg+xml;utf8,${encodeURIComponent(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32"><rect width="32" height="32" rx="16" fill="${bg}"/><text x="16" y="21" text-anchor="middle" fill="#ffffff" font-family="system-ui,sans-serif" font-size="15" font-weight="600">${label}</text></svg>`)}`;
function fakeRepo(slug: string, description: string, opts: { private?: boolean; avatar?: string } = {}) {
  const [owner = "", name = ""] = slug.split("/");
  return {
    slug, name, owner,
    owner_avatar_url: opts.avatar ?? fakeRepoAvatar((owner[0] ?? "G").toUpperCase(), "#57606a"),
    private: opts.private === true,
    description,
    default_branch: "main",
    updated_at: new Date().toISOString(),
    html_url: `https://github.com/${slug}`,
  };
}
const octoAvatar = fakeRepoAvatar("O", "#2da44e");
const acmeAvatar = fakeRepoAvatar("A", "#0969da");
const googleAvatar = fakeRepoAvatar("G", "#4285f4");
const FAKE_BROKER_REPOS = [
  fakeRepo("octocat/hello-world", "Sample fake repository for local UI work", { avatar: octoAvatar }),
  fakeRepo("octocat/spoon-knife", "Forking and pull request test repository", { avatar: octoAvatar }),
  fakeRepo("acme/code-space", "Simulated workspace UI and pilot daemon", { avatar: acmeAvatar }),
  fakeRepo("acme/design-tokens", "Shared color and typography tokens", { avatar: acmeAvatar }),
  fakeRepo("acme/trace-viewer", "Offline trace visualization components", { avatar: acmeAvatar }),
  fakeRepo("acme/sample-private", "Private sample repository (simulated)", { private: true, avatar: acmeAvatar }),
  fakeRepo("acme/fail-clone", "Picking this simulates a failed clone", { avatar: acmeAvatar }),
];
const FAKE_SEARCHABLE_REPOS = [
  fakeRepo("google/perfetto", "Searchable only (simulated): tracing and performance tooling — pin me", { avatar: googleAvatar }),
  fakeRepo("acme/perfetto-samples", "Searchable only (simulated): sample traces and configs", { avatar: acmeAvatar }),
  fakeRepo("acme/external-trace-sdk", "Searchable only (simulated): external tracing SDK", { avatar: acmeAvatar }),
];
if (!GITHUB_ENABLED && process.env.MUSE_CODE_SPACE_FAKE_GIT_NAME === undefined && process.env.MUSE_CODE_SPACE_FAKE_GIT_EMAIL === undefined) {
  fakeGitIdentity = null;
}
function validGitAuthor(value: unknown): { name: string; email: string } | null {
  if (!value || typeof value !== "object") return null;
  const name = typeof (value as { name?: unknown }).name === "string" ? (value as { name: string }).name.trim() : "";
  const email = typeof (value as { email?: unknown }).email === "string" ? (value as { email: string }).email.trim().toLowerCase() : "";
  if (!name || name.length > 100 || /[\x00-\x1f\x7f<>]/.test(name)) return null;
  if (!email || email.length > 200 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return null;
  return { name, email };
}
const isReserved = (name: unknown) => ["muse", "jolly", assistant.name.toLowerCase()].includes(String(name ?? "").trim().replace(/^@/, "").toLowerCase());

const SPOTIFY_CONFIG_FILE = process.env.MUSE_CODE_SPACE_SPOTIFY_CONFIG
  ?? resolve(import.meta.dir, "..", ".dev", "spotify.json");
const realSpotify = createSpotifyClient({ configFile: SPOTIFY_CONFIG_FILE });
const FAKE_SPOTIFY_TRACKS = [
  { name: "Weightless", artists: ["Marconi Union"], uri: "spotify:track:fake1", duration_ms: 198_000 },
  { name: "Midnight City", artists: ["M83"], uri: "spotify:track:fake2", duration_ms: 243_000 },
  { name: "Avril 14th", artists: ["Aphex Twin"], uri: "spotify:track:fake3", duration_ms: 125_000 },
  { name: "Resonance", artists: ["HOME"], uri: "spotify:track:fake4", duration_ms: 212_000 },
];
const fakeSpotify = {
  connected: false,
  accountName: "Demo Listener",
  pendingState: null as string | null,
  isPlaying: false,
  contextUri: null as string | null,
  trackIndex: 0,
  volumePercent: 65,
};
function hydrateFromDevAppDb() {
  if (PORT !== 18793) return;
  const dbPath = resolve(import.meta.dir, "..", ".dev", "app.db");
  if (!existsSync(dbPath)) return;
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { Database } = require("bun:sqlite") as typeof import("bun:sqlite");
    const db = new Database(dbPath, { readonly: true });
    const rows = db
      .query("SELECT id, title, workspace_root, repo_slug, model_id, pilot_session_id, pilot_seq FROM sessions WHERE pilot_session_id IS NOT NULL")
      .all() as Array<{
      id: string;
      title: string;
      workspace_root: string | null;
      repo_slug: string | null;
      model_id: string | null;
      pilot_session_id: string;
      pilot_seq: number;
    }>;
    for (const row of rows) {
      if (row.pilot_seq > seq) seq = row.pilot_seq;
      const existing = sessions.get(row.pilot_session_id);
      if (!existing) {
        sessions.set(row.pilot_session_id, {
          id: row.pilot_session_id,
          appSessionId: row.id,
          title: row.title,
          name: row.title,
          workspaceRoot: row.workspace_root ?? undefined,
          repo: row.repo_slug ?? undefined,
          modelId: row.model_id || MODELS[0]!.modelId,
          events: [],
          openTurn: null,
          cancel: null,
          inputs: new Map(),
        });
      } else if (existing.name === "Companion" && row.title) {
        existing.title = row.title;
        existing.name = row.title;
      }
    }
    db.close();
  } catch {
    // Ignore if bun:sqlite or table is unavailable.
  }
}

loadState();
hydrateFromDevAppDb();
const wire: Array<{ at: string; dir: string; method: string; ms?: number; ok?: boolean; params?: string }> = [];

function saveState() {
  if (!STATE_FILE) return;
  const serializedFiles = [...sessionFiles.entries()].map(([id, map]) => [id, [...map.entries()]] as const);
  const data = { seq, assistant, toolOutputs: [...toolOutputs], sessionFiles: serializedFiles, sessions: [...sessions.values()].map(({ id, title, name, workspaceRoot, repo, appSessionId, initialTurnId, modelId, events }) => ({ id, title, name, workspaceRoot, repo, appSessionId, initialTurnId, modelId, events })) };
  writeFileSync(STATE_FILE, JSON.stringify(data));
}
function loadState() {
  if (!STATE_FILE || !existsSync(STATE_FILE)) return;
  const data = JSON.parse(readFileSync(STATE_FILE, "utf8")) as { seq: number; assistant?: typeof assistant; toolOutputs?: Array<[string, string]>; sessionFiles?: Array<[string, Array<[string, string]>]>; sessions: Array<Pick<Session, "id" | "title" | "name" | "workspaceRoot" | "repo" | "appSessionId" | "initialTurnId" | "modelId" | "events">> };
  seq = data.seq;
  if (data.assistant) {
    assistant.name = data.assistant.name;
    assistant.color = data.assistant.color;
    assistant.avatar_data_url = data.assistant.avatar_data_url != null && !validateAssistantAvatar(data.assistant.avatar_data_url)
      ? data.assistant.avatar_data_url : null;
    assistant.user_name = typeof data.assistant.user_name === "string" && data.assistant.user_name.trim() ? data.assistant.user_name.trim() : null;
  }
  for (const [id, output] of data.toolOutputs ?? []) toolOutputs.set(id, output);
  for (const [id, entries] of data.sessionFiles ?? []) sessionFiles.set(id, new Map(entries));
  for (const saved of data.sessions) {
    sessions.set(saved.id, { ...saved, openTurn: null, cancel: null, inputs: new Map() });
  }
  console.log(`[fake-pilot] restored ${sessions.size} sessions from ${STATE_FILE}`);
}

function push(session: Session, type: string, extra: Record<string, unknown> = {}, save = true) {
  session.events.push({ seq: ++seq, type, at: new Date().toISOString(), ...extra });
  if (save) saveState();
}
function logWire(method: string, params?: unknown) {
  wire.push({ at: new Date().toISOString(), dir: "→", method, ok: true, params: params ? JSON.stringify(params).slice(0, 300) : undefined });
  if (wire.length > 200) wire.shift();
}
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// Background workflows: runId -> timers + state (so cancel can stop them).
const workflows = new Map<string, { sessionId: string; timers: Timer[]; itemId: string; cancelled: boolean }>();

let nextFakePrNumber = (Math.floor(Date.now() / 1000) % 50_000) + 20;
function allocGlobalPrNumber(): number {
  const num = nextFakePrNumber;
  nextFakePrNumber += 1;
  return num;
}

// Simulated PR monitoring ("monitor-pr" / "monitor-prs" prompt keyword): the
// github_monitor_pr tool call starts it, then pr_monitor events update each
// monitored PR's transcript row — CI fails (with the monitor's injected turn),
// then the PR merges. Mirrors pilot/prMonitor.mjs payloads so the UI row can
// be exercised locally.
function startFakePrMonitor(
  session: Session,
  prNumbers: number[] = [6, 7],
  diffScale: "badge" | "medal" | "trophy" = "badge",
) {
  const slug = session.repo ?? "dreveman/muse-code-space";
  const [owner = "dreveman", repo = "muse-code-space"] = slug.split("/");
  const emit = (monitor: Record<string, unknown>) => push(session, "pr_monitor", { monitor });
  const monitorTurn = (text: string, reply: string) => {
    const hostTurn = crypto.randomUUID();
    session.openTurn = hostTurn;
    push(session, "host_turn_started", { turnId: hostTurn });
    push(session, "item", { item: { kind: "userMessage", text, status: "completed" } });
    push(session, "item", { item: { kind: "agentMessage", status: "completed", text: reply } });
    push(session, "turn_completed", { turnId: hostTurn, outcome: { status: "completed" } });
    if (session.openTurn === hostTurn) session.openTurn = null;
  };
  const baseAdditions = diffScale === "trophy" ? 50_000 : diffScale === "medal" ? 10_000 : 120;
  const baseFilesChanged = diffScale === "trophy" ? 500 : diffScale === "medal" ? 100 : 10;
  const monitors = prNumbers.map((num, idx) => ({
    id: crypto.randomUUID(),
    owner,
    repo,
    number: num,
    title: idx === 0
      ? "Number terminal tabs only when there is more than one"
      : `Follow-up stack change (#${num})`,
    url: `https://github.com/${slug}/pull/${num}`,
    approvals: idx === 0 ? 0 : 1,
    comments: idx === 0 ? 1 : 0,
    // Diff totals, mirroring pilot/prMonitor.mjs monitor rows, so companion
    // statistics can count lines when the fake PR merges.
    additions: baseAdditions + idx * 45,
    deletions: 30 + idx * 10,
    filesChanged: baseFilesChanged + idx * 2,
    startedAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  }));

  for (const base of monitors) {
    emit({ ...base, status: "monitoring", checks: { passed: 2, failed: 0, pending: 1, failing: [] }, changes: [] });
  }
  const first = monitors[0]!;
  setTimeout(() => {
    emit({
      ...first,
      updatedAt: new Date().toISOString(),
      status: "monitoring",
      checks: { passed: 2, failed: 1, pending: 0, failing: ["typecheck"] },
      changes: [{ at: new Date().toISOString(), text: "CI check failed: typecheck" }],
    });
    monitorTurn(
      `[GitHub PR monitor] ${slug}#${first.number}: CI check failed: typecheck. ${first.url}`,
      "I see the typecheck failure — taking a look now.",
    );
  }, 3000);
  setTimeout(() => {
    for (const base of monitors) {
      emit({
        ...base,
        updatedAt: new Date().toISOString(),
        status: "merged",
        checks: { passed: 3, failed: 0, pending: 0, failing: [] },
        changes: [
          ...(base.number === first.number ? [{ at: new Date().toISOString(), text: "CI check failed: typecheck" }] : []),
          { at: new Date().toISOString(), text: "All checks passed (3 checks)" },
          { at: new Date().toISOString(), text: "PR was merged" },
        ],
      });
    }
    monitorTurn(
      `[GitHub PR monitor] ${slug}#${first.number}: PR was merged. ${first.url}`,
      `All done — ${monitors.map((m) => `PR #${m.number}`).join(" and ")} merged and monitoring has ended.`,
    );
  }, 6500);
}

function startFakeWorkflow(session: Session, turnId: string) {
  const runId = `workflow-run-${crypto.randomUUID()}`;
  const itemId = crypto.randomUUID();
  const wf = { sessionId: session.id, timers: [] as Timer[], itemId, cancelled: false };
  workflows.set(runId, wf);
  const item = (status: string, children: unknown[], message?: string) => ({
    kind: "workflow", itemId, turnId, status, workflowRunId: runId, entryId: "Alpha Beta parallel",
    recordedAt: new Date().toISOString(), children, ...(message ? { message } : {}),
  });
  push(session, "item", { item: item("inProgress", []) });
  const later = (ms: number, run: () => void) => wf.timers.push(setTimeout(() => { if (!wf.cancelled) run(); }, ms));
  later(1500, () => push(session, "item", { item: item("inProgress", [
    // Like muse 1.4: a child is named only on its first ("scheduled") update.
    { childId: "child-alpha", attempt: 1, label: "alpha", status: "scheduled" },
    { childId: "child-beta", attempt: 1, label: "beta", status: "scheduled" },
  ]) }));
  later(2200, () => push(session, "item", { item: item("inProgress", [
    { childId: "child-alpha", attempt: 1, status: "started" },
    { childId: "child-beta", attempt: 1, status: "usage" },
  ]) }));
  later(3000, () => push(session, "item", { item: item("inProgress", [
    { childId: "child-alpha", attempt: 1, status: "terminal", terminal: "completed", durationMs: 1400 },
    { childId: "child-beta", attempt: 1, status: "started" },
  ]) }));
  later(4500, () => {
    const envelope = `<workflow-launch-reconciled>${JSON.stringify({ type: "workflow_launch_reconciled", final_summary: { status: "completed", summary: "ALPHA\nBETA" }, latest_failure: null })}</workflow-launch-reconciled>`;
    push(session, "item", { item: item("completed", [
      { childId: "child-alpha", attempt: 1, status: "terminal", terminal: "completed", durationMs: 1400 },
      { childId: "child-beta", attempt: 1, status: "terminal", terminal: "completed", durationMs: 2900 },
    ], envelope) });
    // Muse delivers the results by starting a turn itself.
    const hostTurn = crypto.randomUUID();
    session.openTurn = hostTurn;
    push(session, "host_turn_started", { turnId: hostTurn });
    wf.timers.push(setTimeout(() => {
      push(session, "item", { item: { kind: "agentMessage", status: "completed", text: "Both agents replied: **ALPHA BETA**" } });
      push(session, "turn_completed", { turnId: hostTurn, outcome: { status: "completed" } });
      if (session.openTurn === hostTurn) session.openTurn = null;
    }, 800));
  });
  return runId;
}

const SAMPLE_TS_LINES = [
  'import { useEffect, useMemo, useRef, useState } from "react";',
  'import type { Session, TranscriptEvent } from "./types";',
  "",
  "export interface TranscriptWindowProps {",
  "  session: Session;",
  "  events: readonly TranscriptEvent[];",
  "  showReasoning: boolean;",
  "  expandTools: boolean;",
  "  onSelectEvent?: (id: number) => void;",
  "}",
  "",
  "const DEFAULT_WINDOW_SIZE = 120;",
  "const OVERSCAN_ROWS = 16;",
  "",
  "export function computeVisibleSlice(total: number, scrollTop: number, rowHeight: number) {",
  "  const start = Math.max(0, Math.floor(scrollTop / Math.max(1, rowHeight)) - OVERSCAN_ROWS);",
  "  const end = Math.min(total, start + DEFAULT_WINDOW_SIZE + OVERSCAN_ROWS * 2);",
  "  return { start, end, hiddenAbove: start, hiddenBelow: Math.max(0, total - end) };",
  "}",
  "",
  "export function summarizeDurations(events: readonly TranscriptEvent[]): Map<string, number> {",
  "  const totals = new Map<string, number>();",
  "  for (const event of events) {",
  '    if (event.kind !== "tool" || !event.startedAt || !event.finishedAt) continue;',
  "    const elapsed = Math.max(0, Date.parse(event.finishedAt) - Date.parse(event.startedAt));",
  '    const toolName = event.content.split("·")[0]?.trim() || "tool";',
  "    totals.set(toolName, (totals.get(toolName) ?? 0) + elapsed);",
  "  }",
  "  return totals;",
  "}",
  "",
  "export function formatBytes(bytes: number): string {",
  '  if (bytes < 1024) return `${bytes} B`;',
  '  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;',
  '  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;',
  "}",
];

const SAMPLE_PY_LINES = [
  "from __future__ import annotations",
  "import dataclasses",
  "import json",
  "import time",
  "from typing import Iterable",
  "",
  "@dataclasses.dataclass(frozen=True)",
  "class RelayMetric:",
  "    method: str",
  "    path: str",
  "    status: int",
  "    duration_ms: float",
  "    request_bytes: int",
  "    response_bytes: int",
  "",
  "def summarize_metrics(entries: Iterable[RelayMetric]) -> dict[str, object]:",
  "    items = list(entries)",
  "    if not items:",
  '        return {"count": 0, "p50_ms": 0.0, "p95_ms": 0.0, "errors": 0}',
  "    durations = sorted(item.duration_ms for item in items)",
  "    errors = sum(1 for item in items if item.status >= 400)",
  "    p50 = durations[len(durations) // 2]",
  "    p95 = durations[min(len(durations) - 1, int(len(durations) * 0.95))]",
  '    return {"count": len(items), "p50_ms": round(p50, 2), "p95_ms": round(p95, 2), "errors": errors}',
];

const SAMPLE_CSS_LINES = [
  ".transcript-stream {",
  "  display: flex;",
  "  flex-direction: column;",
  "  gap: 0.75rem;",
  "  padding: 1rem 1.25rem 2.5rem;",
  "  contain: layout style;",
  "}",
  "",
  ".tool-row-card {",
  "  border: 1px solid var(--border-subtle);",
  "  border-radius: 0.5rem;",
  "  background: var(--surface-elevated);",
  "  transition: border-color 120ms ease, background-color 120ms ease;",
  "}",
  "",
  ".tool-row-card:hover {",
  "  border-color: var(--border-strong);",
  "}",
];

const SAMPLE_RS_LINES = [
  "use std::collections::BTreeMap;",
  "",
  "#[derive(Debug, Clone, PartialEq, Eq)]",
  "pub struct DiffSummary {",
  "    pub files: usize,",
  "    pub added: usize,",
  "    pub removed: usize,",
  "}",
  "",
  "pub fn summarize_hunks(lines: &[&str]) -> DiffSummary {",
  "    let mut added = 0usize;",
  "    let mut removed = 0usize;",
  "    for line in lines {",
  '        if line.starts_with(\'+\') && !line.starts_with("+++") {',
  "            added += 1;",
  '        } else if line.starts_with(\'-\') && !line.starts_with("---") {',
  "            removed += 1;",
  "        }",
  "    }",
  "    DiffSummary { files: 1, added, removed }",
  "}",
];

function rememberSessionFile(session: Session, path: string, content: string) {
  let files = sessionFiles.get(session.id);
  if (!files) {
    files = new Map<string, string>();
    sessionFiles.set(session.id, files);
  }
  files.set(path, content);
}

// Builds a sequence of realistic coding-session closures so we can generate
// transcripts of any length (e.g. `long-transcript 300` or `long-transcript 600 live`)
// that exercise every renderer in App.tsx: Markdown, Reasoning, Read/Write with
// Shiki syntax highlighting, structured Edit diffs, multi-file Search, Bash
// (short, long paginated, and failing), JSON tools, Agent messages, and Workflows.
function buildRealisticTranscriptClosures(session: Session, turnId: string, targetItems: number): Array<(save: boolean) => void> {
  const closures: Array<(save: boolean) => void> = [];
  const baseMs = Date.now() - targetItems * 4000;
  let clockOffset = 0;
  const nextIso = (advanceMs = 850) => {
    clockOffset += advanceMs;
    return new Date(baseMs + clockOffset).toISOString();
  };
  let round = 0;
  while (closures.length < targetItems) {
    const r = ++round;
    const mod = r % 6;

    const reasoningId = `reasoning-${turnId}-${r}`;
    const reasoningStart = nextIso(300);
    const reasoningEnd = nextIso(1200);
    closures.push((save) => {
      push(session, "item", {
        at: reasoningEnd,
        item: {
          kind: "reasoning",
          itemId: reasoningId,
          status: "completed",
          recordedAt: reasoningStart,
          summary: [
            `Investigating step **#${r}** in \`/home/hatch/workspace/code/client/src/App.tsx\` and checking how \`visibleTranscriptEvents\` interacts with tool rows and scroll anchoring.`,
            `We should verify the selector output, inspect the relevant module (\`round_${r}\`), and run the unit test suite before applying the patch.`,
          ],
        },
      }, save);
    });
    if (closures.length >= targetItems) break;

    const readItemId = `read-${turnId}-${r}`;
    const readVariant = r % 5;
    const readPath = readVariant === 0 ? `client/src/TranscriptWindow_${(r % 4) + 1}.tsx`
      : readVariant === 1 ? `pilot/metrics_${(r % 3) + 1}.py`
      : readVariant === 2 ? `client/src/transcript_${(r % 3) + 1}.css`
      : readVariant === 3 ? `src/diff_summary_${(r % 3) + 1}.rs`
      : `server/src/actions.ts`;
    const baseLines = readVariant === 0 ? SAMPLE_TS_LINES
      : readVariant === 1 ? SAMPLE_PY_LINES
      : readVariant === 2 ? SAMPLE_CSS_LINES
      : readVariant === 3 ? SAMPLE_RS_LINES
      : SAMPLE_TS_LINES;
    const startLine = readVariant === 4 ? 140 : 1;
    const numberedBody = baseLines.map((line, idx) => `${startLine + idx}|${line}`).join("\n");
    const readOutput = `Read text file \`${readPath}\`.\n${numberedBody}`;
    const readRefId = `output-${readItemId}`;
    toolOutputs.set(readRefId, readOutput);
    const readStart = nextIso(200);
    const readEnd = nextIso(450);
    closures.push((save) => {
      push(session, "item", {
        at: readEnd,
        item: {
          kind: "toolCall",
          itemId: readItemId,
          tool: "read_file",
          status: "inProgress",
          recordedAt: readStart,
          args: JSON.stringify({ path: readPath, ...(startLine > 1 ? { offset: startLine, limit: baseLines.length } : {}) }),
        },
      }, false);
      push(session, "item", {
        at: readEnd,
        item: {
          kind: "toolCall",
          itemId: readItemId,
          tool: "read_file",
          status: "completed",
          recordedAt: readEnd,
          args: JSON.stringify({ path: readPath, ...(startLine > 1 ? { offset: startLine, limit: baseLines.length } : {}) }),
          visibleOutput: readOutput,
          truncated: false,
          outputRef: { id: readRefId, byteLen: Buffer.byteLength(readOutput), availability: "available", mediaType: "text/plain" },
        },
      }, save);
    });
    if (closures.length >= targetItems) break;

    const searchItemId = `search-${turnId}-${r}`;
    const searchEmpty = r % 9 === 0;
    const searchPattern = searchEmpty ? `UNUSED_LEGACY_FLAG_${r}` : `computeVisibleSlice`;
    const searchOutput = searchEmpty ? "" : [
      `client/src/App.tsx-${100 + r}-  const follow = followTranscriptRef.current;`,
      `client/src/App.tsx:${101 + r}:  const slice = computeVisibleSlice(visibleTranscriptEvents.length, scrollTop, 44);`,
      `client/src/App.tsx-${102 + r}-  return slice.end > slice.start;`,
      `client/src/TranscriptWindow_${(r % 4) + 1}.tsx-18-export function computeVisibleSlice(total: number, scrollTop: number, rowHeight: number) {`,
      `client/src/TranscriptWindow_${(r % 4) + 1}.tsx:19:  const start = Math.max(0, Math.floor(scrollTop / Math.max(1, rowHeight)) - OVERSCAN_ROWS);`,
      `client/src/TranscriptWindow_${(r % 4) + 1}.tsx-20-  const end = Math.min(total, start + DEFAULT_WINDOW_SIZE + OVERSCAN_ROWS * 2);`,
      `client/src/scrollSnap.test.mjs-41-test("slice bounds stay clamped", () => {`,
      `client/src/scrollSnap.test.mjs:42:  const res = computeVisibleSlice(500, 1200, 40);`,
      `client/src/scrollSnap.test.mjs-43-  assert.equal(res.start >= 0, true);`,
    ].join("\n");
    const searchRefId = `output-${searchItemId}`;
    toolOutputs.set(searchRefId, searchOutput);
    const searchStart = nextIso(180);
    const searchEnd = nextIso(520);
    closures.push((save) => {
      push(session, "item", {
        at: searchStart,
        item: {
          kind: "toolCall",
          itemId: searchItemId,
          tool: "search",
          status: "inProgress",
          recordedAt: searchStart,
          args: JSON.stringify({ pattern: searchPattern, paths: ["client/src"], output_mode: "text", context_before: 1, context_after: 1 }),
        },
      }, false);
      push(session, "item", {
        at: searchEnd,
        item: {
          kind: "toolCall",
          itemId: searchItemId,
          tool: "search",
          status: "completed",
          recordedAt: searchEnd,
          args: JSON.stringify({ pattern: searchPattern, paths: ["client/src"], output_mode: "text", context_before: 1, context_after: 1 }),
          visibleOutput: searchOutput,
          truncated: false,
          outputRef: { id: searchRefId, byteLen: Buffer.byteLength(searchOutput), availability: "available", mediaType: "text/plain" },
        },
      }, save);
    });
    if (closures.length >= targetItems) break;

    const editItemId = `edit-${turnId}-${r}`;
    const editPath = `client/src/TranscriptWindow_${(r % 4) + 1}.tsx`;
    const patchObj = r % 2 === 0 ? {
      files: [{
        path: editPath,
        hunks: [{
          oldStart: 1,
          oldLines: 9,
          newStart: 1,
          newLines: 11,
          lines: [
            ' import { useEffect, useMemo, useRef, useState } from "react";',
            ' import type { Session, TranscriptEvent } from "./types";',
            " ",
            " export interface TranscriptWindowProps {",
            "   session: Session;",
            "   events: readonly TranscriptEvent[];",
            "-  showReasoning: boolean;",
            "+  showReasoning?: boolean;",
            "+  overscanRows?: number;",
            "+  measureRowHeight?: (index: number) => number;",
            "   expandTools: boolean;",
            " }",
          ],
        }],
      }],
    } : {
      files: [{
        path: editPath,
        hunks: [{
          oldStart: 15,
          oldLines: 5,
          newStart: 15,
          newLines: 7,
          lines: [
            "-const DEFAULT_WINDOW_SIZE = 120;",
            "-const OVERSCAN_ROWS = 16;",
            "+const DEFAULT_WINDOW_SIZE = 80;",
            "+const OVERSCAN_ROWS = 12;",
            "+const MIN_ROW_HEIGHT = 36;",
            " ",
            " export function computeVisibleSlice(total: number, scrollTop: number, rowHeight: number) {",
            "-  const start = Math.max(0, Math.floor(scrollTop / Math.max(1, rowHeight)) - OVERSCAN_ROWS);",
            "+  const clampedHeight = Math.max(MIN_ROW_HEIGHT, rowHeight);",
            "+  const start = Math.max(0, Math.floor(scrollTop / clampedHeight) - OVERSCAN_ROWS);",
          ],
        }],
      }],
    };
    const patchStr = JSON.stringify(patchObj);
    const patchRefId = `patch-${editItemId}`;
    const editOutRefId = `output-${editItemId}`;
    const editOutput = `Applied patch to ${editPath}`;
    toolOutputs.set(patchRefId, patchStr);
    toolOutputs.set(editOutRefId, editOutput);
    const editStart = nextIso(200);
    const editEnd = nextIso(650);
    closures.push((save) => {
      push(session, "item", {
        at: editStart,
        item: {
          kind: "toolCall",
          itemId: editItemId,
          tool: "edit_file",
          status: "inProgress",
          recordedAt: editStart,
          args: JSON.stringify({ path: editPath, find: "DEFAULT_WINDOW_SIZE", replace: "clampedHeight" }),
        },
      }, false);
      push(session, "item", {
        at: editEnd,
        item: {
          kind: "toolCall",
          itemId: editItemId,
          tool: "edit_file",
          status: "completed",
          recordedAt: editEnd,
          args: JSON.stringify({ path: editPath, find: "DEFAULT_WINDOW_SIZE", replace: "clampedHeight" }),
          patchRef: { id: patchRefId, kind: "tool_patch", byteLen: Buffer.byteLength(patchStr), availability: "available", mediaType: "application/json" },
          patchSummary: { files: 1, added: r % 2 === 0 ? 3 : 5, removed: r % 2 === 0 ? 1 : 3 },
          visibleOutput: editOutput,
          truncated: false,
          outputRef: { id: editOutRefId, byteLen: Buffer.byteLength(editOutput), availability: "available", mediaType: "text/plain" },
        },
      }, save);
    });
    if (closures.length >= targetItems) break;

    if (mod === 0 || mod === 3) {
      const writeItemId = `write-${turnId}-${r}`;
      const writePath = mod === 0
        ? `client/src/perf_helper_${(r % 5) + 1}.ts`
        : `client/src/perf_styles_${(r % 3) + 1}.css`;
      const writeContent = (mod === 0 ? SAMPLE_TS_LINES : SAMPLE_CSS_LINES).join("\n") + "\n";
      const byteLen = Buffer.byteLength(writeContent);
      const writeOutput = `wrote ${byteLen} bytes to ${writePath}`;
      const writeRefId = `output-${writeItemId}`;
      toolOutputs.set(writeRefId, writeOutput);
      rememberSessionFile(session, writePath, writeContent);
      const writeStart = nextIso(150);
      const writeEnd = nextIso(420);
      closures.push((save) => {
        push(session, "item", {
          at: writeStart,
          item: {
            kind: "toolCall",
            itemId: writeItemId,
            tool: "write_file",
            status: "inProgress",
            recordedAt: writeStart,
            args: JSON.stringify({ path: writePath, content: writeContent }),
          },
        }, false);
        push(session, "item", {
          at: writeEnd,
          item: {
            kind: "toolCall",
            itemId: writeItemId,
            tool: "write_file",
            status: "completed",
            recordedAt: writeEnd,
            args: JSON.stringify({ path: writePath, content: writeContent }),
            visibleOutput: writeOutput,
            truncated: false,
            outputRef: { id: writeRefId, byteLen: Buffer.byteLength(writeOutput), availability: "available", mediaType: "text/plain" },
          },
        }, save);
      });
      if (closures.length >= targetItems) break;
    }

    const bashItemId = `bash-${turnId}-${r}`;
    const isLongBash = mod === 2;
    const isFailedBash = mod === 5;
    const bashCmd = isFailedBash
      ? `bun x tsc --noEmit -p client/tsconfig.json && node --test client/src/perf_${r}.test.mjs`
      : isLongBash
        ? `node --test client/src/*.test.mjs server/src/*.test.mjs`
        : `bun run typecheck`;
    const bashDesc = isFailedBash
      ? `Run typecheck and perf_${r}.test.mjs`
      : isLongBash
        ? `Run full client and server unit test suite (batch #${r})`
        : `Typecheck client and server bundles`;
    const fullBashOutput = isLongBash
      ? Array.from({ length: 90 }, (_, idx) => `✔ test case #${idx + 1} in suite round_${r} (${12 + (idx % 19)}ms)`).join("\n")
      : isFailedBash
        ? `✖ failing assertion in client/src/perf_${r}.test.mjs:42\nAssertionError [ERR_ASSERTION]: Expected values to be strictly equal:\n+ actual - expected\n+ 128\n- 120`
        : `$ bun x tsc --noEmit -p client/tsconfig.json && bun x tsc --noEmit -p server/tsconfig.json\nChecked 64 files in 312ms. No errors found.`;
    const visibleBashOutput = isLongBash ? fullBashOutput.split("\n").slice(0, 18).join("\n") : fullBashOutput;
    const bashRefId = `output-${bashItemId}`;
    toolOutputs.set(bashRefId, fullBashOutput);
    const bashStart = nextIso(200);
    const bashEnd = nextIso(1450);
    closures.push((save) => {
      push(session, "item", {
        at: bashStart,
        item: {
          kind: "toolCall",
          itemId: bashItemId,
          tool: "bash",
          status: "inProgress",
          recordedAt: bashStart,
          args: JSON.stringify({ command: bashCmd, description: bashDesc }),
        },
      }, false);
      push(session, "item", {
        at: bashEnd,
        item: {
          kind: "toolCall",
          itemId: bashItemId,
          tool: "bash",
          status: isFailedBash ? "failed" : "completed",
          ...(isFailedBash ? { failureReason: "process exited with status 1" } : {}),
          recordedAt: bashEnd,
          args: JSON.stringify({ command: bashCmd, description: bashDesc }),
          visibleOutput: visibleBashOutput,
          truncated: isLongBash,
          outputRef: { id: bashRefId, byteLen: Buffer.byteLength(fullBashOutput), availability: "available", mediaType: "text/plain" },
        },
      }, save);
    });
    if (closures.length >= targetItems) break;

    if (mod === 1) {
      const msgAt = nextIso(400);
      const fromMuse = r % 12 === 1;
      const peerName = (session.name ?? session.title).trim().toLowerCase() === "pip" ? "juno" : "pip";
      closures.push((save) => {
        push(session, "agent_message", {
          at: msgAt,
          direction: "in",
          messageId: `msg-in-${turnId}-${r}`,
          from: fromMuse
            ? { kind: "muse", name: assistant.name, color: assistant.color, sessionId: null }
            : { kind: "agent", name: peerName, sessionId: `fake-${peerName}` },
          to: { kind: "agent", name: session.name ?? session.title, sessionId: session.id },
          text: fromMuse
            ? `Quick check-in on round #${r}: please make sure the scroll position stays pinned when new tool output arrives.`
            : `I finished checking the server schema in round #${r}. Ready for your client changes whenever you are!`,
          queued: false,
        }, save);
      });
      if (closures.length >= targetItems) break;
    } else if (mod === 4) {
      const sendToolId = `send-${turnId}-${r}`;
      const sendOut = "Delivered to juno.";
      const sendRef = `output-${sendToolId}`;
      toolOutputs.set(sendRef, sendOut);
      const sendAt = nextIso(350);
      closures.push((save) => {
        push(session, "item", {
          at: sendAt,
          item: {
            kind: "toolCall",
            itemId: sendToolId,
            tool: "mcp__code_space__send_message",
            status: "completed",
            recordedAt: sendAt,
            args: JSON.stringify({ to: "juno", text: `Round #${r} client benchmark numbers look solid.` }),
            visibleOutput: sendOut,
            truncated: false,
            outputRef: { id: sendRef, byteLen: Buffer.byteLength(sendOut), availability: "available", mediaType: "text/plain" },
          },
        }, false);
        push(session, "agent_message", {
          at: sendAt,
          direction: "out",
          messageId: `msg-out-${turnId}-${r}`,
          from: { kind: "agent", name: session.name ?? session.title, sessionId: session.id },
          to: { kind: "agent", name: "juno", sessionId: "fake-juno" },
          text: `Round #${r} client benchmark numbers look solid.`,
          queued: false,
        }, save);
      });
      if (closures.length >= targetItems) break;
    } else if (mod === 2) {
      const jsonItemId = `json-${turnId}-${r}`;
      const jsonPayload = JSON.stringify({
        ok: true,
        round: r,
        metrics: { renderMs: 4.2 + (r % 5), domNodes: 1420 + r * 18, memoHitRate: 0.94 },
        files: [`client/src/TranscriptWindow_${(r % 4) + 1}.tsx`, "client/src/App.tsx"],
      });
      const jsonRef = `output-${jsonItemId}`;
      toolOutputs.set(jsonRef, jsonPayload);
      const jsonAt = nextIso(320);
      closures.push((save) => {
        push(session, "item", {
          at: jsonAt,
          item: {
            kind: "toolCall",
            itemId: jsonItemId,
            tool: "inspect_perf_snapshot",
            status: "completed",
            recordedAt: jsonAt,
            args: JSON.stringify({ round: r, includeDomMetrics: true }),
            visibleOutput: jsonPayload,
            truncated: false,
            outputRef: { id: jsonRef, byteLen: Buffer.byteLength(jsonPayload), availability: "available", mediaType: "text/plain" },
          },
        }, save);
      });
      if (closures.length >= targetItems) break;
    } else if (mod === 5) {
      const wfItemId = `wf-${turnId}-${r}`;
      const wfRunId = `wf-run-${turnId}-${r}`;
      const wfAt = nextIso(2400);
      const envelope = `<workflow-launch-reconciled>${JSON.stringify({
        type: "workflow_launch_reconciled",
        final_summary: {
          status: "completed",
          summary: `Verified render profile across 3 subagents in round #${r}: no regressions detected.`,
        },
        latest_failure: null,
      })}</workflow-launch-reconciled>`;
      closures.push((save) => {
        push(session, "item", {
          at: wfAt,
          item: {
            kind: "workflow",
            itemId: wfItemId,
            turnId,
            status: "completed",
            workflowRunId: wfRunId,
            entryId: `Parallel verification #${r}`,
            recordedAt: wfAt,
            message: envelope,
            children: [
              { childId: `c1-${r}`, attempt: 1, label: "typecheck-worker", status: "terminal", terminal: "completed", durationMs: 1120 },
              { childId: `c2-${r}`, attempt: 1, label: "unit-test-worker", status: "terminal", terminal: "completed", durationMs: 2180 },
              { childId: `c3-${r}`, attempt: 1, label: "bundle-audit", status: "terminal", terminal: "completed", durationMs: 1640 },
            ],
          },
        }, save);
      });
      if (closures.length >= targetItems) break;
    }

    const msgAt = nextIso(900);
    const markdownReply = [
      `### Phase ${r}: Completed \`TranscriptWindow_${(r % 4) + 1}.tsx\` updates`,
      "",
      `I updated \`/home/hatch/workspace/code/${editPath}\` and verified the behavior against the test suite:`,
      "",
      `- **Windowed slice calculation:** clamped row height and adjusted \`OVERSCAN_ROWS\` for smoother scrolling.`,
      `- **Verification:** ran \`${bashDesc}\` and inspected ${searchEmpty ? "0 legacy references" : "3 matching call sites"}.`,
      `- **Next step:** continue profiling [Chrome DevTools Performance](https://developer.chrome.com/docs/devtools/performance) traces.`,
      "",
      "> Note: Finished tool rows stay memoized while active rows update their local elapsed timer.",
      "",
      "```ts",
      `const slice = computeVisibleSlice(events.length, scrollTop, ${36 + (r % 8)});`,
      `console.log("round ${r} visible range:", slice.start, slice.end);`,
      "```",
    ].join("\n");
    closures.push((save) => {
      push(session, "item", {
        at: msgAt,
        item: {
          kind: "agentMessage",
          status: "completed",
          recordedAt: msgAt,
          text: markdownReply,
        },
      }, save);
    });
  }
  return closures;
}

// Inventory of prompt triggers, rendered by the "help" trigger. Keep this
// in sync with the keyword regexes in runTurn when adding/changing a trigger.
const FAKE_TRIGGERS: Array<{ section: string; trigger: string; does: string }> = [
  { section: "Turn behaviour", trigger: "help / triggers / list-triggers", does: "Show this inventory as the agent's reply (no tool call)." },
  { section: "Turn behaviour", trigger: "(no keyword)", does: "Default script: a `bash` tool call (`echo hello`), then a **FAKE-OK** reply echoing your prompt." },
  { section: "Turn behaviour", trigger: "fail", does: "End with `turn_error` (simulated model failure) instead of an answer." },
  { section: "Turn behaviour", trigger: "slow", does: "Wait ~10s between steps (override with MUSE_CODE_SPACE_FAKE_PILOT_SLOW_STEP_MS) — exercise spinners and Stop/interrupt. Combines with other triggers." },
  { section: "Turn behaviour", trigger: "thinking", does: "Emit reasoning-summary revisions (empty → partial → completed) before the tool call. Raw reasoning text is never shown." },
  { section: "Turn behaviour", trigger: "ask", does: "Ask a user-input question the UI must answer before the turn ends, then reply with your pick." },
  { section: "Turn behaviour", trigger: "rich-ask / ask-rich", does: "Launch a multi-step `AskUserRichForm` wizard (embed scratchpad, choice, file, and text) before the turn ends." },
  { section: "Turn behaviour", trigger: "workflow", does: "Launch a fake workflow: the turn ends, two child agents progress in the background, then a host-started turn delivers the combined answer." },
  { section: "Turn behaviour", trigger: "markdown-table", does: "Reply with a GFM pipe table (left/centre/right alignment, inline formatting, escaped pipe, pipe in a code span) followed by a pipe-containing paragraph that must stay plain text." },
  { section: "Turn behaviour", trigger: "code-fence / markdown-code", does: "Reply with fenced code blocks: `bash`, `ts`, and `python` (syntax-highlighted), an unsupported tag and an untagged fence (both stay plain)." },
  { section: "Formatted tool output", trigger: "read-tool", does: "`read_file` of test.rs — plain numbered output (ALPHA/BETA/GAMMA)." },
  { section: "Formatted tool output", trigger: "read-ts-tool", does: "`read_file` of alpha.ts — numbered output with TypeScript syntax highlighting." },
  { section: "Formatted tool output", trigger: "read-md-tool", does: "`read_file` of notes.md — Markdown has no highlighting grammar, so the numbered file view stays plain." },
  { section: "Formatted tool output", trigger: "read-svg-tool", does: "`read_file` of diagram.svg — SVG source as numbered text (plain, no grammar); the file is also in the workspace, so the row's Open action renders it as an image." },
  { section: "Formatted tool output", trigger: "read-png-tool", does: "`read_file` of picture.png — binary image: the expanded tool row shows a thumbnail loaded from the workspace (click to open the image viewer); Show raw tool output still shows the text result. The PNG is written to the workspace for /files/read-image." },
  { section: "Formatted tool output", trigger: "write-tool", does: "`write_file` of test.rs (17 bytes) — shows the written content when the result confirms the byte count." },
  { section: "Formatted tool output", trigger: "write-ts-tool", does: "`write_file` of alpha.ts — TypeScript content with syntax highlighting." },
  { section: "Formatted tool output", trigger: "edit-diff", does: "`edit_file` of test.rs with a structured patch (1 file, +2/−1) from dev/fixtures/edit-patch.json — expanding loads the diff pane." },
  { section: "Formatted tool output", trigger: "search-tool", does: "`search` with 2 matches across 2 files, with one context line before/after each match." },
  { section: "Formatted tool output", trigger: "search-empty", does: "`search` with no matches (empty result)." },
  { section: "Formatted tool output", trigger: "search-bad", does: "`search` with an unrecognised result format — falls back to the raw transcript view." },
  { section: "Formatted tool output", trigger: "bash-nonzero", does: "`bash` that exits with status 7 — failed tool row (name turns red), output `PROBE_OUTPUT`." },
  { section: "Formatted tool output", trigger: "json-tool", does: "Unknown `mystery` tool with JSON output — syntax-coloured JSON in the transcript." },
  { section: "Formatted tool output", trigger: "long-tool / long tool", does: "Tool with 18 visible and 35 stored output lines — truncated preview; **Show all** pages the full stored output." },
  { section: "Formatted tool output", trigger: "list-agents-tool", does: "`mcp__code_space__list_agents` call listing you, other agents, and the Muse assistant." },
  { section: "Formatted tool output", trigger: "read-skill-tool", does: "`read_skill` of the bundled demo-review skill — the expanded row renders the skill body as Markdown with a name/scope/description summary and a line-count metric." },
  { section: "Formatted tool output", trigger: "write-todos-tool", does: "`write_todos` with a five-item plan covering every status — the expanded row renders a checklist (done struck through, active highlighted) with a 2/5 done metric and the active item as the row detail." },
  { section: "Messages, PRs & preview", trigger: "receive-message", does: "Incoming message **From Pip** (From Juno when you are Pip). Scripted transcript event; no sender task needed." },
  { section: "Messages, PRs & preview", trigger: "send-message-tool", does: "Outgoing **To Pip** message — the matching successful send_message tool row is hidden in normal view (visible with Show raw tool output)." },
  { section: "Messages, PRs & preview", trigger: "send-message-fail", does: "Failed send_message (\"Not delivered: offline\") — the tool row stays visible." },
  { section: "Messages, PRs & preview", trigger: "create-pr [N] / create-prs", does: "`github_create_pr` for one PR, N PRs (max 8), or 3 with `create-prs`." },
  { section: "Messages, PRs & preview", trigger: "monitor-pr / monitor-prs / pr-monitor", does: "`github_monitor_pr` for this session's created PRs (or #6, plus #7 for `monitor-prs`), then live Monitoring rows — CI fails, then the PRs merge." },
  { section: "Messages, PRs & preview", trigger: "start-preview [port] / preview-demo / preview-screenshot", does: "Start the built-in demo dev server for this session and reply with a clickable preview screenshot." },
  { section: "Messages, PRs & preview", trigger: "hmr-update", does: "Push a WebSocket HMR update (plus a fresh screenshot) to the running demo preview. Send `start-preview` first." },
  { section: "Messages, PRs & preview", trigger: "stop-preview", does: "Stop this session's demo preview server." },
  { section: "Messages, PRs & preview", trigger: "show-image / image-reply / test-image", does: "Write diagram.svg into the workspace and reply with it as an inline image." },
  { section: "Long transcripts", trigger: "long-transcript [N] [live] / benchmark / perf-transcript", does: "Generate N realistic transcript items (default 200, clamped 12–1500): reasoning, highlighted file reads/writes, edit diffs, searches, bash, messages, workflows, Markdown. Add `live`/`stream` to stream the tail; `slow` slows the tail." },
];

function fakeTriggerHelpText(): string {
  const sections: string[] = [];
  for (const { section } of FAKE_TRIGGERS) if (!sections.includes(section)) sections.push(section);
  const body = sections.map((section) =>
    `### ${section}\n\n` +
    FAKE_TRIGGERS.filter((t) => t.section === section).map((t) => `- \`${t.trigger}\` — ${t.does}`).join("\n"),
  ).join("\n\n");
  return `## Fake pilot triggers\n\nSend any of these as (or in) a prompt. Keywords match as whole words anywhere in the prompt, so triggers combine — e.g. \`thinking long-tool\`, or \`slow search-tool\`. If several tool triggers match, only the first tool in this order is shown: edit-diff → read → write → monitor-pr → create-pr → start-preview → list-agents → send-message → search → read-skill → write-todos → json-tool → bash (default).\n\n${body}\n\nNot a prompt trigger: picking a repo slug containing \`fail\` in the composer (e.g. \`dreveman/fail-clone\`) simulates a clone failure when a session starts.`;
}

async function runTurn(session: Session, text: string) {
  const turnId = crypto.randomUUID();
  session.openTurn = turnId;
  let cancelled = false;
  session.cancel = () => {
    cancelled = true;
  };
  const slowStepMs = Math.max(250, Number(process.env.MUSE_CODE_SPACE_FAKE_PILOT_SLOW_STEP_MS) || 10_000);
  const step = /\bslow\b/i.test(text) ? slowStepMs : 400;
  logWire("turn/start", { sessionId: session.id, text: text.slice(0, 80) });

  if (/\b(?:help|triggers|list-triggers)\b/i.test(text)) {
    void (async () => {
      push(session, "item", { item: { kind: "userMessage", text, status: "completed" } });
      await sleep(step);
      if (!cancelled) {
        push(session, "item", { item: { kind: "agentMessage", status: "completed", text: fakeTriggerHelpText() } });
        push(session, "turn_completed", { turnId, outcome: { status: "completed" } });
      } else {
        push(session, "turn_completed", { turnId, cancelled: true, outcome: { status: "cancelled" } });
      }
      if (session.openTurn === turnId) {
        session.openTurn = null;
        session.cancel = null;
      }
    })();
    return turnId;
  }

  const longTranscriptMatch = /\b(?:long-transcript|benchmark|perf-transcript)(?:[:\s]+(\d+))?\b/i.exec(text);
  if (longTranscriptMatch) {
    const requestedCount = longTranscriptMatch[1] ? Number(longTranscriptMatch[1]) : 200;
    const targetItems = Math.max(12, Math.min(1500, Number.isFinite(requestedCount) ? requestedCount : 200));
    const streamLiveTail = /\b(?:live|stream|slow)\b/i.test(text);
    const liveTailCount = streamLiveTail ? Math.min(20, Math.max(6, Math.floor(targetItems * 0.15))) : 0;
    const bulkCount = targetItems - liveTailCount;
    const liveDelayMs = /\bslow\b/i.test(text) ? Math.min(2000, slowStepMs) : 250;

    void (async () => {
      rememberSessionFile(session, "alpha.ts", SAMPLE_TS_LINES.join("\n") + "\n");
      rememberSessionFile(session, "test.rs", SAMPLE_RS_LINES.join("\n") + "\n");
      push(session, "item", { item: { kind: "userMessage", text, status: "completed" } }, false);
      const closures = buildRealisticTranscriptClosures(session, turnId, targetItems);
      for (let i = 0; i < bulkCount && i < closures.length; i++) {
        if (cancelled) break;
        closures[i]!(false);
      }
      saveState();

      for (let i = bulkCount; i < closures.length; i++) {
        if (cancelled) break;
        await sleep(liveDelayMs);
        if (cancelled) break;
        closures[i]!(true);
      }

      if (cancelled) {
        push(session, "turn_completed", { turnId, cancelled: true, outcome: { status: "cancelled" } });
      } else {
        push(session, "item", {
          item: {
            kind: "agentMessage",
            status: "completed",
            text: `## Benchmark transcript ready (${closures.length} items)\n\nGenerated **${closures.length}** realistic transcript events across reasoning, syntax-highlighted file reads/writes, structured edit diffs, multi-file searches, bash runs, peer/assistant messages, workflows, and Markdown replies.\n\n- Use **Expand tools by default** or click individual tool rows to profile tool views.\n- Send another message (e.g. \`slow\`, \`thinking\`, \`edit-diff\`, or \`long-transcript 100 live\`) to profile live streaming on top of this transcript.`,
          },
        }, false);
        push(session, "turn_completed", { turnId, outcome: { status: "completed" } }, true);
      }
      if (session.openTurn === turnId) {
        session.openTurn = null;
        session.cancel = null;
      }
    })();
    return turnId;
  }

  void (async () => {
    // Like the real pilot: both revisions of a tool call share its itemId and
    // carry recordedAt, which the app uses for the tool row's run time.
    const toolItemId = crypto.randomUUID();
    const outputRefId = `output-${toolItemId}`;
    const patchRefId = `patch-${toolItemId}`;
    const editDiff = /\bedit-diff\b/i.test(text);
    const readTsTool = /\bread-ts-tool\b/i.test(text);
    const readMdTool = /\bread-md-tool\b/i.test(text);
    const readSvgTool = /\bread-svg-tool\b/i.test(text);
    const readPngTool = /\bread-png-tool\b/i.test(text);
    const readTool = readTsTool || readMdTool || readSvgTool || readPngTool || /\bread-tool\b/i.test(text);
    // Sample contents for the read-* triggers. Markdown and SVG have no
    // syntax-highlighting grammar in the client (codeLanguage.ts), so their
    // numbered file views must stay plain; PNG is binary and gets no
    // numbered view at all.
    const mdReadContent = [
      "# Release notes",
      "",
      "Draft for **v2** — see the [changelog](https://example.com/changelog).",
      "",
      "- Added the new thing",
      "- Fixed the other thing",
      "",
      "Run `bun run dev` to try it.",
    ].join("\n");
    const svgReadContent = [
      `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 120 80" width="120" height="80">`,
      `  <rect width="120" height="80" rx="8" fill="#161b22"/>`,
      `  <circle cx="40" cy="40" r="18" fill="#58a6ff"/>`,
      `  <rect x="68" y="24" width="32" height="32" fill="#3fb950"/>`,
      `  <text x="60" y="72" text-anchor="middle" fill="#e6edf3" font-size="9">diagram.svg</text>`,
      `</svg>`,
    ].join("\n");
    // 64x48 blue/green checkerboard, 214 bytes.
    const pngReadBytes = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAEAAAAAwCAYAAAChS3wfAAAAnUlEQVR4nO3QsQ0CQRDAwOuMFgipkB6o7ungs9UswoFDS5bP631ddzw+z1t+3T86QPsN0AHab4AO0H4DdID2z/bAab8BOkD7DdAB2m+ADtB+A7YHTvsN0AHab4AO0H4DdID2G7A9cNpvgA7QfgN0gPYboAO034DtgdN+A3SA9hugA7TfAB2g/QZsD5z2G6ADtN8AHaD9BugA7f/9gC8EypPSgNJOkQAAAABJRU5ErkJggg==", "base64");
    const numberedRead = (path: string, content: string) =>
      `Read text file \`${path}\`.\n` + content.split("\n").map((line, i) => `${i + 1}|${line}`).join("\n");
    const readPath = readPngTool ? "picture.png" : readSvgTool ? "diagram.svg" : readMdTool ? "notes.md" : readTsTool ? "alpha.ts" : "test.rs";
    if (readMdTool) rememberSessionFile(session, readPath, mdReadContent + "\n");
    if (readSvgTool) rememberSessionFile(session, readPath, svgReadContent + "\n");
    if ((readSvgTool || readPngTool) && session.workspaceRoot) {
      // On disk too, as in a real workspace: the SVG read's Open action then
      // renders the image tab, and the PNG exists for /files/read-image.
      try {
        mkdirSync(session.workspaceRoot, { recursive: true });
        if (readSvgTool) writeFileSync(resolve(session.workspaceRoot, readPath), svgReadContent + "\n", "utf8");
        if (readPngTool) writeFileSync(resolve(session.workspaceRoot, readPath), pngReadBytes);
      } catch { /* the scripted read still works without a workspace file */ }
    }
    const writeTool = /\bwrite-(?:ts-)?tool\b/i.test(text);
    const writeTsTool = /\bwrite-ts-tool\b/i.test(text);
    const tsWriteContent = "const x: number = 3;\n";
    const writeTodosTool = /\bwrite-todos-tool\b/i.test(text);
    const todosArgs = {
      todos: [
        { text: "Inspect the current implementation", status: "completed" },
        { text: "Add the checklist formatter", status: "completed" },
        { text: "Verify in the preview tab", status: "in_progress" },
        { text: "Commit the change", status: "pending" },
        { text: "Write release notes", status: "cancelled" },
      ],
    };
    const readSkillTool = /\bread-skill-tool\b/i.test(text);
    const skillOutput = [
      "---",
      "name: demo-review",
      "description: Review a change for correctness and run the tests.",
      "---",
      "",
      "# Demo review",
      "",
      "A sample skill loaded by the fake pilot, so the transcript's skill view can be exercised locally.",
      "",
      "1. Inspect the diff before reading code.",
      "2. Run the focused tests, then the full suite.",
      "",
      "| Step | Check |",
      "| :--- | ---: |",
      "| 1 | Diff inspected |",
      "| 2 | Tests passing |",
      "",
      "Keep the summary short and factual.",
    ].join("\n");
    const jsonTool = /\bjson-tool\b/i.test(text);
    const listAgentsTool = /\blist-agents-tool\b/i.test(text);
    const earnTrophy = /\bearn-trophy\b/i.test(text);
    const earnMedal = /\bearn-medal\b/i.test(text);
    const monitorTool = /\b(?:monitor-prs?|pr-monitor|earn-badge|earn-medal|earn-trophy)\b/i.test(text);
    const diffScale: "badge" | "medal" | "trophy" = earnTrophy ? "trophy" : earnMedal ? "medal" : "badge";
    const startPreviewMatch = text.match(/\b(?:start-preview|preview-demo|preview-screenshot)(?:\s+(\d{4,5}))?\b/i);
    const hmrUpdateTool = /\bhmr-update\b/i.test(text);
    const stopPreviewTool = /\bstop-preview\b/i.test(text);
    const showImageTool = /\b(?:show-image|image-reply|test-image)\b/i.test(text);
    const markdownTable = /\bmarkdown-table\b/i.test(text);
    const markdownCode = /\b(?:code-fence|markdown-code)\b/i.test(text);
    if (showImageTool && session.workspaceRoot) {
      mkdirSync(session.workspaceRoot, { recursive: true });
      const sampleSvg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 560 220" width="560" height="220">
  <rect width="560" height="220" rx="12" fill="#11161d" stroke="#30363d" stroke-width="1.5"/>
  <text x="28" y="42" fill="#e6edf3" font-family="system-ui, -apple-system, sans-serif" font-size="16" font-weight="700">Workspace Image Render Test (diagram.svg)</text>
  <rect x="28" y="68" width="140" height="72" rx="10" fill="#161b22" stroke="#58a6ff" stroke-width="1.5"/>
  <text x="98" y="109" text-anchor="middle" fill="#58a6ff" font-family="ui-monospace, monospace" font-size="13" font-weight="600">Client UI</text>
  <path d="M168 104 H210" stroke="#8b949e" stroke-width="2"/>
  <rect x="210" y="68" width="140" height="72" rx="10" fill="#161b22" stroke="#3fb950" stroke-width="1.5"/>
  <text x="280" y="109" text-anchor="middle" fill="#3fb950" font-family="ui-monospace, monospace" font-size="13" font-weight="600">Space Actions</text>
  <path d="M350 104 H392" stroke="#8b949e" stroke-width="2"/>
  <rect x="392" y="68" width="140" height="72" rx="10" fill="#161b22" stroke="#d2a8ff" stroke-width="1.5"/>
  <text x="462" y="109" text-anchor="middle" fill="#d2a8ff" font-family="ui-monospace, monospace" font-size="13" font-weight="600">Pilot Host</text>
  <text x="28" y="182" fill="#8b949e" font-family="system-ui, -apple-system, sans-serif" font-size="12">Rendered inline from the session workspace via ![Architecture diagram](diagram.svg)</text>
</svg>`;
      writeFileSync(resolve(session.workspaceRoot, "diagram.svg"), sampleSvg, "utf8");
    }
    const demoPreview = startPreviewMatch
      ? await startDemoPreviewServer(
          session.id,
          startPreviewMatch[1] ? Number(startPreviewMatch[1]) : undefined,
        )
      : demoPreviews.get(session.id) ?? null;
    if (hmrUpdateTool && demoPreview) {
      demoPreview.broadcastHmr(`Updated via chat prompt at ${new Date().toLocaleTimeString()} (v${demoPreview.version + 1})`);
    }
    const previewShot =
      (startPreviewMatch || hmrUpdateTool) && demoPreview && session.workspaceRoot
        ? await capturePreviewScreenshot({
            workspaceRoot: session.workspaceRoot,
            port: demoPreview.port,
            path: "/",
            title: `Live preview v${demoPreview.version}`,
          })
        : null;
    if (stopPreviewTool && demoPreview) {
      await demoPreview.stop();
    }
    const createPrMatch = text.match(/\bcreate-prs?(?:\s+(\d+))?\b/i);
    const createPrTool = createPrMatch !== null;
    const createPrCount = createPrMatch?.[1] ? Math.min(8, Math.max(1, Number(createPrMatch[1]))) : /\bcreate-prs\b/i.test(text) ? 3 : 1;
    const allocPrNumber = () => allocGlobalPrNumber();
    const firstCreatedPrNumber = createPrTool ? allocPrNumber() : 6;
    const prRepoSlug = session.repo ?? "dreveman/muse-code-space";
    const monitoredPrNumbers = (() => {
      if (!monitorTool) return [6];
      const count = /\bmonitor-prs\b/i.test(text) ? 2 : 1;
      return Array.from({ length: count }, () => allocPrNumber());
    })();
    const userOnlyText = text.replace(/\n\n\[System:[\s\S]*$/i, "").trim();
    const assistantEscaped = assistant.name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const mentionAssistantRe = new RegExp(`@(?:${assistantEscaped}|muse)\\b`, "i");
    const mentionAssistant = mentionAssistantRe.test(userOnlyText);
    const mentionAssistantText = userOnlyText.replace(mentionAssistantRe, "").trim() || userOnlyText;
    const sendMessageTool = /\bsend-message-(?:tool|fail)\b/i.test(text) || mentionAssistant;
    const sendMessageFail = /\bsend-message-fail\b/i.test(text);
    const receiveMessage = /\breceive-message\b/i.test(text);
    const searchTool = /\bsearch-(?:tool|empty|bad)\b/i.test(text);
    const searchEmpty = /\bsearch-empty\b/i.test(text);
    const searchBad = /\bsearch-bad\b/i.test(text);
    const bashNonzero = /\bbash-nonzero\b/i.test(text);
    const longOutput = /\blong[ -]tool\b/i.test(text);
    const patchJson = editDiff ? readFileSync(new URL("./fixtures/edit-patch.json", import.meta.url), "utf8") : "";
    const fullOutput = editDiff ? "Applied patch to test.rs"
      : readTool ? (readPngTool ? "Read image file `picture.png`." : numberedRead(readPath, readSvgTool ? svgReadContent : readMdTool ? mdReadContent : readTsTool ? "const x: number = 3;\nconsole.log(x)" : "ALPHA\nBETA\nGAMMA"))
      : writeTool ? (writeTsTool ? `wrote ${Buffer.byteLength(tsWriteContent)} bytes to alpha.ts` : "wrote 17 bytes to test.rs")
      : monitorTool ? (
        `Now monitoring ${monitoredPrNumbers.length} PR(s). You will be notified automatically via an incoming message when something changes — continue with other work.\n\n` +
        "Current state:\n" +
        monitoredPrNumbers
          .map((num, idx) => `  #${num} — ${idx === 0 ? "OPEN · CI: 2 passed, 1 running · 1 comment" : "DRAFT · CI: 3 passed · 0 comments"} · ${prRepoSlug}`)
          .join("\n") +
        `\n\nActive subscriptions: ${monitoredPrNumbers.map((n) => `#${n}`).join(", ")}.`
      )
      : createPrTool ? (
        `Created PR #${firstCreatedPrNumber} Improve repository picker and Smart Log (#${firstCreatedPrNumber})\n` +
        `https://github.com/${prRepoSlug}/pull/${firstCreatedPrNumber}\n` +
        `pr-${firstCreatedPrNumber} → main`
      )
      : startPreviewMatch && demoPreview ? (
        previewShot?.ok && previewShot.text
          ? previewShot.text
          : `VITE v6.2.0  ready in 148 ms\n\n  ➜  Local:   http://127.0.0.1:${demoPreview.port}/\n  ➜  HMR:     ws://127.0.0.1:${demoPreview.port}/__hmr (vite-hmr)`
      )
      : hmrUpdateTool ? (
        demoPreview
          ? `Pushed WebSocket HMR update v${demoPreview.version} to http://127.0.0.1:${demoPreview.port}/` +
            (previewShot?.ok ? `\n\n${previewShot.markdown}` : "")
          : `No demo preview server is running. Send "start-preview" first.`
      )
      : stopPreviewTool ? (
        `Stopped demo preview server.`
      )
      : showImageTool ? (
        `wrote diagram.svg to workspace`
      )
      : listAgentsTool ? `You are "${session.name ?? "milo"}". You can message:\n- juno\n- pip (busy)\n- ${assistant.name} — your Muse assistant`
      : sendMessageTool ? (sendMessageFail ? "Not delivered: offline" : mentionAssistant ? `Delivered to ${assistant.name} (your Muse assistant).` : "Delivered to pip.")
      : writeTodosTool ? "Plan updated: 5 items, 2 completed, 1 in progress."
      : readSkillTool ? skillOutput
      : searchTool ? (searchBad ? "future search format" : searchEmpty ? "" : "alpha.txt-1-ALPHA before\nalpha.txt:2:MCS_SEARCH_PROBE first\nalpha.txt-3-ALPHA after\nbeta.txt-1-BETA before\nbeta.txt:2:MCS_SEARCH_PROBE second\nbeta.txt-3-BETA after")
      : jsonTool ? JSON.stringify({ ok: true, files: ["test.rs"], count: 2, nested: { ready: false } })
      : longOutput ? Array.from({ length: 35 }, (_, index) => `Tool output line ${index + 1}: ${"data ".repeat(6)}`).join("\n")
      : bashNonzero ? "PROBE_OUTPUT" : "hello\nfrom fake tool";
    toolOutputs.set(outputRefId, fullOutput);
    if (editDiff) toolOutputs.set(patchRefId, patchJson);
    const visibleOutput = longOutput ? fullOutput.split("\n").slice(0, 18).join("\n") : fullOutput;
    const toolItem = (status: string, patchReady = false) => ({
      kind: "toolCall", itemId: toolItemId, tool: editDiff ? "edit_file" : readTool ? "read_file" : writeTool ? "write_file" : monitorTool ? "mcp__code_space__github_monitor_pr" : createPrTool ? "mcp__code_space__github_create_pr" : startPreviewMatch ? "mcp__code_space__preview_screenshot" : listAgentsTool ? "mcp__code_space__list_agents" : sendMessageTool ? "mcp__code_space__send_message" : searchTool ? "search" : readSkillTool ? "read_skill" : writeTodosTool ? "write_todos" : jsonTool ? "mystery" : "bash", status,
      recordedAt: new Date().toISOString(), args: JSON.stringify(editDiff ? { path: "test.rs", find: "OLD", replace: "NEW" } : readTool ? { path: readPath } : writeTool ? (writeTsTool ? { path: "alpha.ts", content: tsWriteContent } : { path: "test.rs", content: "ALPHA\nBETA\nGAMMA\n" }) : monitorTool ? { action: "subscribe", pr_ids: monitoredPrNumbers.map((n) => `#${n}`) } : createPrTool ? { title: `Improve repository picker and Smart Log (#${firstCreatedPrNumber})`, head: `pr-${firstCreatedPrNumber}`, base: "main" } : startPreviewMatch && demoPreview ? { port: demoPreview.port, path: "/", title: `Live preview v${demoPreview.version}` } : listAgentsTool ? {} : sendMessageTool ? { to: mentionAssistant ? assistant.name : "pip", text: mentionAssistant ? mentionAssistantText : "Please run tests" } : searchTool ? { pattern: "MCS_SEARCH_PROBE", paths: ["."], output_mode: "text", context_before: 1, context_after: 1 } : readSkillTool ? { name: "bundled:demo-review" } : writeTodosTool ? todosArgs : jsonTool ? { query: "test" } : bashNonzero ? { command: "printf PROBE_OUTPUT; exit 7", description: "Check a failing command" } : { command: "echo hello" }),
      ...(status === "failed" ? { failureReason: "process exited with status 7" } : {}),
      ...(editDiff && (patchReady || status === "completed") ? {
        patchRef: { id: patchRefId, kind: "tool_patch", byteLen: Buffer.byteLength(patchJson), availability: "available", mediaType: "application/json" },
        patchSummary: { files: 1, added: 2, removed: 1 },
      } : {}),
      ...(status !== "inProgress" ? {
        visibleOutput, truncated: longOutput,
        outputRef: { id: outputRefId, byteLen: Buffer.byteLength(fullOutput), availability: "available", mediaType: "text/plain" },
      } : {}),
    });
    const steps: Array<() => Promise<void> | void> = [
      () => push(session, "item", { item: { kind: "userMessage", text, status: "completed" } }),
      ...(receiveMessage ? [() => {
        // A transcript preview, independent of whether the sender has a task.
        const senderName = (session.name ?? session.title).trim().toLowerCase() === "pip" ? "juno" : "pip";
        const sender = [...sessions.values()].find((item) => item.name?.toLowerCase() === senderName);
        push(session, "agent_message", {
          direction: "in", messageId: crypto.randomUUID(),
          from: { kind: "agent", name: senderName, sessionId: sender?.id ?? null },
          to: { kind: "agent", name: session.name ?? session.title, sessionId: session.id },
          text: "Could you review my changes and run the tests?", queued: false,
        });
      }] : []),
      () => push(session, "item", { item: toolItem("inProgress") }),
      ...(editDiff ? [() => push(session, "item", { item: toolItem("inProgress", true) })] : []),
      ...(sendMessageTool ? [() => {
        if (mentionAssistant && !sendMessageFail) {
          const messageId = crypto.randomUUID();
          const sender = { kind: "agent" as const, name: session.name ?? session.title, sessionId: session.id };
          museInbox.push({
            seq: (museInbox.at(-1)?.seq ?? 0) + 1,
            messageId,
            at: new Date().toISOString(),
            from: sender,
            text: mentionAssistantText,
          });
          push(session, "agent_message", {
            direction: "out",
            messageId,
            from: sender,
            to: { kind: "muse", name: assistant.name, color: assistant.color },
            text: mentionAssistantText,
            queued: false,
          });
        } else {
          push(session, "agent_message", {
            direction: "out", messageId: crypto.randomUUID(),
            from: { kind: "agent", name: session.name ?? session.title, sessionId: session.id },
            to: { kind: "agent", name: "pip", sessionId: "fake-pip" }, text: "Please run tests", queued: false,
          });
        }
      }] : []),
      () => push(session, "item", { item: toolItem(bashNonzero ? "failed" : "completed") }),
      ...(createPrTool && createPrCount > 1 ? [() => {
        for (let i = 1; i < createPrCount; i++) {
          const num = allocPrNumber();
          const createId = crypto.randomUUID();
          const createOut = `Created PR #${num} Follow-up stack change (#${num})\nhttps://github.com/${prRepoSlug}/pull/${num}\npr-${num} → pr-${num - 1}`;
          const createRef = `out-${crypto.randomUUID()}`;
          toolOutputs.set(createRef, createOut);
          push(session, "item", {
            item: {
              kind: "toolCall",
              itemId: createId,
              tool: "mcp__code_space__github_create_pr",
              status: "completed",
              recordedAt: new Date().toISOString(),
              args: JSON.stringify({ title: `Follow-up stack change (#${num})`, head: `pr-${num}`, base: `pr-${num - 1}` }),
              visibleOutput: createOut,
              truncated: false,
              outputRef: { id: createRef, byteLen: Buffer.byteLength(createOut), availability: "available", mediaType: "text/plain" },
            },
          });
        }
      }] : []),
      ...(monitorTool ? [() => {
        // Ensure tracked PR creation events exist when monitor-pr is used
        // standalone in a fresh session so merge statistics & accomplishments fire.
        for (const num of monitoredPrNumbers) {
          const createId = crypto.randomUUID();
          const createOut = `Created PR #${num} Number terminal tabs only when there is more than one (#${num})\nhttps://github.com/${prRepoSlug}/pull/${num}\npr-${num} → main`;
          const createRef = `out-${crypto.randomUUID()}`;
          toolOutputs.set(createRef, createOut);
          push(session, "item", {
            item: {
              kind: "toolCall",
              itemId: createId,
              tool: "mcp__code_space__github_create_pr",
              status: "completed",
              recordedAt: new Date().toISOString(),
              args: JSON.stringify({ title: `Number terminal tabs only when there is more than one (#${num})`, head: `pr-${num}`, base: "main" }),
              visibleOutput: createOut,
              truncated: false,
              outputRef: { id: createRef, byteLen: Buffer.byteLength(createOut), availability: "available", mediaType: "text/plain" },
            },
          });
        }
        startFakePrMonitor(session, monitoredPrNumbers, diffScale);
      }] : []),
    ];
    if (/\bthinking\b/i.test(text)) {
      const reasoningId = crypto.randomUUID();
      const reasoning = (status: string, summary: string[]) => ({
        kind: "reasoning", itemId: reasoningId, status, summary,
        // Deliberately never display/store raw reasoning.text in the app.
        text: "PRIVATE_RAW_REASONING_MUST_NOT_BE_SHOWN",
        recordedAt: new Date().toISOString(),
      });
      steps.splice(1, 0,
        () => push(session, "item", { item: reasoning("inProgress", []) }),
        () => push(session, "item", { item: reasoning("inProgress", ["Checking the project structure…"]) }),
        () => push(session, "item", { item: reasoning("completed", ["Checking the project structure…", "The next step is to run the tests."]) }),
      );
    }
    if (text.includes("<code-space-starter-instructions>")) {
      steps.push(async () => {
        const isTrip = /Trip Overview/i.test(text);
        const isShopping = /Dynamic Shopping List/i.test(text);
        const userInputId = `rich-${crypto.randomUUID()}`;
        const toolItemId = crypto.randomUUID();
        const title = isTrip
          ? "Design your Trip Overview"
          : isShopping
            ? "Design your Shopping List"
            : "Design your Space Game";
        const richQuestions = isTrip
          ? [
              {
                id: "trips",
                header: "Trips",
                question: "Which trips should your overview highlight first?",
                kind: "choice" as const,
                required: true,
                selection: { mode: "single" as const, minSelections: 1, maxSelections: 1 },
                options: [
                  { label: "Next upcoming trip", description: "Put my next trip front-and-center with a countdown and full booking timeline" },
                  { label: "All planned trips", description: "Show a trip switcher for all upcoming trips and weekend getaways" },
                  { label: "A trip I'm planning now", description: "Start with a specific destination I’m putting together" },
                ],
              },
              {
                id: "layout",
                header: "Layout",
                question: "What view gives you the most confidence while traveling?",
                kind: "choice" as const,
                required: true,
                selection: { mode: "single" as const, minSelections: 1, maxSelections: 1 },
                options: [
                  { label: "Day-by-day booking timeline", description: "Chronological timeline of flights, hotel check-ins, transfers, and dining" },
                  { label: "Boarding & check-in cards", description: "At-a-glance cards with confirmation codes, terminals, check-in times, and addresses" },
                  { label: "Timeline + readiness checklist", description: "Full booking timeline paired with a pre-trip checklist" },
                ],
              },
              {
                id: "details",
                header: "Details",
                question: "Any upcoming destination or preference to start with? (Optional — your Muse assistant will also populate bookings from your inbox.)",
                kind: "text" as const,
                required: false,
                placeholder: "e.g. Tokyo in May, window seats, or leave blank",
                selection: { mode: "single" as const, minSelections: 0, maxSelections: 1 },
                options: [],
              },
            ]
          : isShopping
            ? [
                {
                  id: "layout",
                  header: "Layout",
                  question: "How would you like your shopping view structured?",
                  kind: "choice" as const,
                  required: true,
                  selection: { mode: "single" as const, minSelections: 1, maxSelections: 1 },
                  options: [
                    { label: "Shopping list + live shipments", description: "Items to buy alongside a live tracker for packages on the way" },
                    { label: "Organized by store & category", description: "Grouped neatly by store or category (Groceries, Home, Tech, Wardrobe)" },
                    { label: "Priority board", description: "Columns for Need Now, Restock Soon, and Wishlist" },
                  ],
                },
                {
                  id: "sync",
                  header: "Assistant sync",
                  question: "How should your Muse assistant help keep it updated?",
                  kind: "choice" as const,
                  required: true,
                  selection: { mode: "single" as const, minSelections: 1, maxSelections: 1 },
                  options: [
                    { label: "Both shopping list & deliveries", description: "Add items I mention and automatically track orders from my email" },
                    { label: "Auto-track package deliveries", description: "Focus on pulling order confirmations, tracking links, and delivery ETAs" },
                    { label: "Remember brand & store preferences", description: "Keep my preferred brands, sizes, and favorite stores attached to each item" },
                  ],
                },
                {
                  id: "preferences",
                  header: "Preferences",
                  question: "Any favorite stores, recurring items, or personal preferences to start with? (Optional)",
                  kind: "text" as const,
                  required: false,
                  placeholder: "e.g. Whole Foods, oat milk, running shoes, or leave blank",
                  selection: { mode: "single" as const, minSelections: 0, maxSelections: 1 },
                  options: [],
                },
              ]
            : [
                {
                  id: "game",
                  header: "Game",
                  question: "What kind of game should we build?",
                  kind: "choice" as const,
                  required: true,
                  selection: { mode: "single" as const, minSelections: 1, maxSelections: 1 },
                  options: [
                    { label: "Muse Jump", description: "Fast endless runner (like the Chrome Dino game) where you jump and duck past obstacles" },
                    { label: "Muse Trivia Challenge", description: "Interactive trivia game with custom questions powered by your Muse assistant" },
                    { label: "Cosmic Catch", description: "Arcade game where you catch falling stars and power-ups while dodging hazards" },
                  ],
                },
                {
                  id: "style",
                  header: "Style",
                  question: "What visual vibe should it have?",
                  kind: "choice" as const,
                  required: true,
                  selection: { mode: "single" as const, minSelections: 1, maxSelections: 1 },
                  options: [
                    { label: "Retro Arcade", description: "Crisp arcade look with synth sound effects and high-score flair" },
                    { label: "Cozy & Playful", description: "Warm colors, smooth rounded cards, and cheerful animations" },
                    { label: "Neon Space", description: "Dark starfield backdrop with glowing neon accents" },
                  ],
                },
                {
                  id: "character",
                  header: "Character",
                  question: "Want to sketch your hero character or an obstacle on the Scratchpad? (Optional — skip if you’d like me to design it!)",
                  kind: "embed" as const,
                  required: false,
                  embed: { type: "scratchpad" },
                  selection: { mode: "single" as const, minSelections: 0, maxSelections: 1 },
                  options: [],
                },
              ];
        const toolArgs = JSON.stringify({ title, questions: richQuestions });
        push(session, "item", {
          item: {
            kind: "toolCall",
            itemId: toolItemId,
            tool: "mcp__code_space__AskUserRichForm",
            status: "inProgress",
            recordedAt: new Date().toISOString(),
            args: toolArgs,
          },
        });
        const answerJson = await new Promise<string>((resolve) => {
          const input: PendingInput = {
            userInputId,
            turnId,
            title,
            rich: true,
            questions: richQuestions,
            resolve,
          };
          session.inputs.set(userInputId, input);
          push(session, "user_input_requested", {
            userInputId,
            title,
            rich: true,
            questions: input.questions,
          });
        });
        push(session, "user_input_answered", { userInputId });
        push(session, "item", {
          item: {
            kind: "toolCall",
            itemId: toolItemId,
            tool: "mcp__code_space__AskUserRichForm",
            status: "completed",
            recordedAt: new Date().toISOString(),
            args: toolArgs,
            visibleOutput: answerJson,
          },
        });
        const demo = await startDemoPreviewServer(session.id);
        push(session, "preview_started", { port: demo.port });
        push(session, "item", {
          item: {
            kind: "agentMessage",
            status: "completed",
            text: `Awesome choices! I’ve built your **${title.replace(/^Design your /, "")}** and opened it in the **Preview** tab. Try it out and let me know if you’d like any changes, or tell me when it’s ready to publish to **@${assistant.name}**!`,
          },
        });
      });
    } else if (/\b(?:rich-ask|ask-rich)\b/i.test(text)) {
      steps.push(async () => {
        const userInputId = `rich-${crypto.randomUUID()}`;
        const toolItemId = crypto.randomUUID();
        const richQuestions = [
          {
            id: "image",
            header: "Reference image",
            question: "Provide an image or draw in the Scratchpad.",
            kind: "file",
            required: true,
            placeholder: "Optional notes about your image…",
            selection: { mode: "single", minSelections: 1, maxSelections: 1 },
            options: [],
          },
          {
            id: "style",
            header: "Visual style",
            question: "Which visual direction should we use?",
            kind: "choice",
            required: true,
            selection: { mode: "single", minSelections: 1, maxSelections: 1 },
            options: [
              { label: "Clean & minimal", description: "Generous whitespace and subtle borders" },
              { label: "Liquid Glass", description: "Translucent surfaces with directional rim highlights" },
              { label: "Bold editorial", description: "High-contrast typography and crisp dividers" },
            ],
          },
          {
            id: "notes",
            header: "Notes",
            question: "Any extra details or constraints?",
            kind: "text",
            required: false,
            placeholder: "Optional notes…",
            selection: { mode: "single", minSelections: 0, maxSelections: 1 },
            options: [],
          },
        ];
        const toolArgs = JSON.stringify({ title: "Design your component", questions: richQuestions });
        push(session, "item", {
          item: {
            kind: "toolCall",
            itemId: toolItemId,
            tool: "mcp__code_space__AskUserRichForm",
            status: "inProgress",
            recordedAt: new Date().toISOString(),
            args: toolArgs,
          },
        });
        const answerJson = await new Promise<string>((resolve) => {
          const input: PendingInput = {
            userInputId,
            turnId,
            title: "Design your component",
            rich: true,
            questions: richQuestions,
            resolve,
          };
          session.inputs.set(userInputId, input);
          push(session, "user_input_requested", {
            userInputId,
            title: "Design your component",
            rich: true,
            questions: input.questions,
          });
        });
        push(session, "user_input_answered", { userInputId });
        push(session, "item", {
          item: {
            kind: "toolCall",
            itemId: toolItemId,
            tool: "mcp__code_space__AskUserRichForm",
            status: "completed",
            recordedAt: new Date().toISOString(),
            args: toolArgs,
            visibleOutput: answerJson,
          },
        });
        const summaryLines = ["Received your `AskUserRichForm` response:"];
        try {
          const parsed = JSON.parse(answerJson) as {
            answered?: boolean;
            answers?: Record<string, unknown>;
          };
          for (const [qText, val] of Object.entries(parsed.answers ?? {})) {
            summaryLines.push(`- **${qText}**: ${typeof val === "string" ? val : JSON.stringify(val)}`);
          }
        } catch {
          summaryLines.push(answerJson);
        }
        push(session, "item", {
          item: {
            kind: "agentMessage",
            status: "completed",
            text: summaryLines.join("\n"),
          },
        });
      });
    } else if (/\bask\b/i.test(text)) {
      steps.push(async () => {
        const userInputId = crypto.randomUUID();
        const answer = await new Promise<string>((resolve) => {
          const input: PendingInput = {
            userInputId,
            turnId,
            questions: [{
              id: "q1",
              header: "Pick one",
              question: "Which option should the fake agent use?",
              selection: { mode: "single", minSelections: 1, maxSelections: 1 },
              options: [{ label: "Option A" }, { label: "Option B", description: "the other one" }],
            }],
            resolve,
          };
          session.inputs.set(userInputId, input);
          push(session, "user_input_requested", { userInputId, questions: input.questions });
        });
        push(session, "user_input_answered", { userInputId });
        push(session, "item", { item: { kind: "agentMessage", status: "completed", text: `You picked: ${answer}` } });
      });
    }
    if (/\bworkflow\b/i.test(text)) {
      steps.push(() => push(session, "item", { item: { kind: "toolCall", itemId: crypto.randomUUID(), tool: "workflow", status: "completed", recordedAt: new Date().toISOString(), args: JSON.stringify({ name: "Alpha Beta parallel" }) } }));
      steps.push(() => { startFakeWorkflow(session, turnId); });
      steps.push(() => push(session, "item", { item: { kind: "agentMessage", status: "completed", text: "Launched a workflow with two agents; results will follow." } }));
      steps.push(() => push(session, "turn_completed", { turnId, outcome: { status: "completed" } }));
    } else if (/\bfail\b/i.test(text) && !/\bpass or fail\b/i.test(text)) {
      steps.push(() => push(session, "turn_error", { error: "Fake pilot: simulated model failure." }));
    } else if ((startPreviewMatch || hmrUpdateTool) && demoPreview && previewShot?.ok) {
      steps.push(() =>
        push(session, "item", {
          item: {
            kind: "agentMessage",
            status: "completed",
            text:
              `Dev server is live at [http://127.0.0.1:${demoPreview.port}/](http://127.0.0.1:${demoPreview.port}/). Click the screenshot below to open the live Preview tab:\n\n` +
              previewShot.markdown,
          },
        }),
      );
      steps.push(() => push(session, "turn_completed", { turnId, outcome: { status: "completed" } }));
    } else if (showImageTool) {
      steps.push(() =>
        push(session, "item", {
          item: {
            kind: "agentMessage",
            status: "completed",
            text:
              "Here is the generated diagram from your workspace (`diagram.svg`):\n\n" +
              "![Architecture diagram](diagram.svg)",
          },
        }),
      );
      steps.push(() => push(session, "turn_completed", { turnId, outcome: { status: "completed" } }));
    } else if (markdownTable) {
      steps.push(() =>
        push(session, "item", {
          item: {
            kind: "agentMessage",
            status: "completed",
            text:
              "Here is a Markdown table with left, centre, and right alignment, inline formatting, an escaped pipe, and a pipe inside a code span:\n\n" +
              "| Tool | Formatter | Example |\n" +
              "| :--- | :---: | ---: |\n" +
              "| `bash` | Dedicated view | `a|b` |\n" +
              "| **search** | Dedicated view | one \\| two |\n" +
              "| mystery | None (generic) | [docs](https://example.com) |\n\n" +
              "A paragraph with a | pipe in it stays plain text, because the next line is not a delimiter row.\n" +
              "This line is still the same paragraph.",
          },
        }),
      );
      steps.push(() => push(session, "turn_completed", { turnId, outcome: { status: "completed" } }));
    } else if (markdownCode) {
      steps.push(() =>
        push(session, "item", {
          item: {
            kind: "agentMessage",
            status: "completed",
            text: [
              "Fenced code blocks with a supported language tag are syntax-highlighted. A `bash` block:",
              "",
              "```bash",
              'echo "hello"',
              "pwd",
              "```",
              "",
              "A `ts` block:",
              "",
              "```ts",
              "const answer: number = 42;",
              "console.log(answer);",
              "```",
              "",
              "A `python` block:",
              "",
              "```python",
              "def greet(name):",
              '    return f"hello {name}"',
              "```",
              "",
              "An unsupported tag stays a plain block:",
              "",
              "```made-up-lang",
              "this is not highlighted",
              "```",
              "",
              "And an untagged fence stays plain too:",
              "",
              "```",
              "plain code, no language",
              "```",
            ].join("\n"),
          },
        }),
      );
      steps.push(() => push(session, "turn_completed", { turnId, outcome: { status: "completed" } }));
    } else {
      steps.push(() =>
        push(session, "item", {
          item: { kind: "agentMessage", status: "completed", text: `**FAKE-OK** — echo of your prompt:\n\n> ${text.slice(0, 500)}` },
        }),
      );
      steps.push(() => push(session, "turn_completed", { turnId, outcome: { status: "completed" } }));
    }
    for (const run of steps) {
      if (cancelled) {
        push(session, "turn_completed", { turnId, cancelled: true, outcome: { status: "cancelled" } });
        break;
      }
      await sleep(step);
      if (cancelled) continue;
      await run();
    }
    if (session.openTurn === turnId) {
      session.openTurn = null;
      session.cancel = null;
    }
  })();
  return turnId;
}

const json = (status: number, body: unknown) => Response.json(body, { status });
const terminals = createTerminalManager({ log: (...args: unknown[]) => console.log("[fake-pilot]", ...args) });
const previewWs = createPreviewWsManager();

// Built-in demo dev server per session ("start-preview", "hmr-update", "stop-preview" prompt keywords).
interface DemoPreviewServer {
  port: number;
  server: HttpServer;
  sockets: Set<Duplex>;
  wsClients: Set<Duplex>;
  version: number;
  headline: string;
  broadcastHmr: (headline: string) => void;
  stop: () => Promise<void>;
}
const demoPreviews = new Map<string, DemoPreviewServer>();

function sendWsTextFrame(socket: Duplex, text: string) {
  const payload = Buffer.from(text, "utf8");
  const header =
    payload.length < 126
      ? Buffer.from([0x81, payload.length])
      : Buffer.from([0x81, 126, (payload.length >> 8) & 0xff, payload.length & 0xff]);
  try {
    socket.write(Buffer.concat([header, payload]));
  } catch {
    // ignore closed socket
  }
}

async function startDemoPreviewServer(sessionId: string, requestedPort?: number): Promise<DemoPreviewServer> {
  const existing = demoPreviews.get(sessionId);
  if (existing && (!requestedPort || existing.port === requestedPort)) {
    return existing;
  }
  if (existing) {
    await existing.stop();
  }
  const sockets = new Set<Duplex>();
  const wsClients = new Set<Duplex>();
  const state: DemoPreviewServer = {
    port: 0,
    server: null as unknown as HttpServer,
    sockets,
    wsClients,
    version: 1,
    headline: "Hello from Fake-Pilot Vite + HMR Preview (v1)",
    broadcastHmr(headline: string) {
      state.version += 1;
      state.headline = headline;
      const msg = JSON.stringify({
        type: "hmr-update",
        version: state.version,
        headline: state.headline,
        updatedAt: new Date().toLocaleTimeString(),
      });
      for (const ws of wsClients) {
        sendWsTextFrame(ws, msg);
      }
    },
    async stop() {
      demoPreviews.delete(sessionId);
      for (const s of sockets) {
        try { s.destroy(); } catch {}
      }
      await new Promise<void>((resolve) => state.server.close(() => resolve()));
    },
  };

  const server = createHttpServer((req, res) => {
    const reqUrl = new URL(req.url ?? "/", "http://127.0.0.1");
    if (reqUrl.pathname === "/style.css") {
      res.writeHead(200, { "content-type": "text/css; charset=utf-8" });
      res.end(`
        body { font-family: system-ui, -apple-system, sans-serif; margin: 0; padding: 28px; background: #0f141c; color: #e6edf3; }
        .card { max-width: 560px; padding: 20px 22px; border-radius: 12px; background: #161b22; border: 1px solid #30363d; box-shadow: 0 8px 24px rgba(0,0,0,.28); }
        h1 { font-size: 18px; margin: 0 0 8px; color: #58a6ff; }
        p { font-size: 13px; line-height: 1.5; color: #8b949e; margin: 8px 0; }
        .badge { display: inline-block; padding: 2px 8px; border-radius: 999px; font: 600 11px ui-monospace, monospace; background: rgba(46, 160, 67, 0.2); color: #3fb950; }
        .nav { display: flex; gap: 10px; margin-top: 16px; flex-wrap: wrap; }
        a, button { padding: 6px 12px; border-radius: 6px; border: 1px solid #30363d; background: #21262d; color: #c9d1d9; font: 500 12px system-ui; text-decoration: none; cursor: pointer; }
        a:hover, button:hover { background: #30363d; }
      `);
      return;
    }
    if (reqUrl.pathname === "/app.js") {
      res.writeHead(200, { "content-type": "application/javascript; charset=utf-8" });
      res.end(`
        const statusEl = document.getElementById("ws-status");
        const titleEl = document.getElementById("headline");
        const verEl = document.getElementById("ver");
        const proto = location.protocol === "https:" ? "wss:" : "ws:";
        const ws = new WebSocket(proto + "//" + location.host + "/__hmr", "vite-hmr");
        ws.addEventListener("open", () => {
          if (statusEl) statusEl.textContent = "HMR WebSocket connected (vite-hmr)";
        });
        ws.addEventListener("message", (ev) => {
          try {
            const msg = JSON.parse(ev.data);
            if (msg.type === "hmr-update") {
              if (titleEl) titleEl.textContent = msg.headline;
              if (verEl) verEl.textContent = "v" + msg.version + " · updated " + msg.updatedAt;
            }
          } catch {}
        });
        const btn = document.getElementById("hmr-btn");
        if (btn) {
          btn.addEventListener("click", () => {
            fetch("/__trigger-hmr", { method: "POST" });
          });
        }
      `);
      return;
    }
    if (reqUrl.pathname === "/__trigger-hmr" && req.method === "POST") {
      state.broadcastHmr(`Hot-reloaded via WebSocket HMR (v${state.version + 1})`);
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true, version: state.version }));
      return;
    }
    if (reqUrl.pathname === "/old") {
      res.writeHead(302, { location: "/about" });
      res.end();
      return;
    }
    if (reqUrl.pathname === "/about") {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(`<!doctype html><html><head><link rel="stylesheet" href="/style.css"></head><body>
        <div class="card">
          <span class="badge">Route: /about</span>
          <h1>About this Preview Server</h1>
          <p>Root-relative links, 302 redirects (<code>/old → /about</code>), CSS, and cookies stay scoped inside the session preview root.</p>
          <div class="nav"><a href="/">← Back to Home</a></div>
        </div>
      </body></html>`);
      return;
    }
    res.writeHead(200, {
      "content-type": "text/html; charset=utf-8",
      "set-cookie": "preview_demo=active; Path=/",
    });
    res.end(`<!doctype html><html><head><link rel="stylesheet" href="/style.css"><script type="module" src="/app.js"></script></head><body>
      <div class="card">
        <span class="badge" id="ws-status">Connecting HMR WebSocket…</span>
        <h1 id="headline">${state.headline}</h1>
        <p id="ver">v${state.version} · Port 127.0.0.1:${state.port}</p>
        <p>Try navigating to sub-routes, triggering a redirect, or pushing a live WebSocket HMR update without reloading the iframe:</p>
        <div class="nav">
          <button type="button" id="hmr-btn">⚡ Trigger WebSocket HMR Update</button>
          <a href="/about">About page (/about)</a>
          <a href="/old">302 Redirect (/old → /about)</a>
        </div>
      </div>
    </body></html>`);
  });

  server.on("connection", (socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
  });

  server.on("upgrade", (req, socket) => {
    sockets.add(socket);
    wsClients.add(socket);
    socket.on("close", () => {
      sockets.delete(socket);
      wsClients.delete(socket);
    });
    const key = req.headers["sec-websocket-key"] ?? "";
    const accept = createHash("sha1")
      .update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`)
      .digest("base64");
    const proto = req.headers["sec-websocket-protocol"];
    socket.write(
      "HTTP/1.1 101 Switching Protocols\r\n" +
        "Upgrade: websocket\r\n" +
        "Connection: Upgrade\r\n" +
        `Sec-WebSocket-Accept: ${accept}\r\n` +
        (proto ? `Sec-WebSocket-Protocol: ${String(proto).split(",")[0]!.trim()}\r\n` : "") +
        "\r\n",
    );
    sendWsTextFrame(socket, JSON.stringify({ type: "connected", version: state.version }));
  });

  state.server = server;
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(requestedPort ?? 0, "127.0.0.1", () => resolve());
  });
  const addr = server.address();
  state.port = typeof addr === "object" && addr ? addr.port : requestedPort ?? 5173;
  demoPreviews.set(sessionId, state);
  return state;
}

Bun.serve({
  hostname: "127.0.0.1",
  port: PORT,
  async fetch(req) {
    const url = new URL(req.url);
    const path = url.pathname;
    const body = req.method === "POST" ? await req.json().catch(() => ({})) : {};

    if (path === "/health") return json(200, { ok: true, fake: true, sessions: sessions.size, terminals: terminals.size(), relay: "up", ...(HOME ? { home: HOME } : {}) });
    if (path === "/terminals" || path.startsWith("/terminals/")) {
      let response: Response | null = null;
      try {
        await handleTerminalRoute(terminals, req.method, path, url, body, (status: number, obj: unknown) => {
          response = json(status, obj);
        });
      } catch (error) {
        const e = error as { message?: string; code?: string };
        return json(terminalErrorStatus(error), { error: String(e.message ?? error), code: e.code ?? "terminal_error" });
      }
      if (response) return response;
    }
    if (path === "/models") return json(200, { models: MODELS, profileId: null, providerId: "fake", source: "fake" });
    if (path === "/debug/wire") {
      if (req.method === "POST" && body.clear) wire.length = 0;
      return json(200, { enabled: true, entries: wire.slice(-100) });
    }
    if (path === "/debug/relay" && req.method === "GET") {
      return json(200, { enabled: true, status: "up", startedAt: "2026-10-07T11:59:00.000Z", lastSuccessAt: "2026-10-07T12:00:00.000Z", lastFailureAt: "2026-10-07T12:00:01.000Z", error: null,
        entries: [
          { id: 1, at: "2026-10-07T12:00:00.000Z", method: "POST", path: "/v1/responses", status: 200, durationMs: 145, requestBytes: 72, responseBytes: 104, stage: "complete", errorType: null },
          { id: 2, at: "2026-10-07T12:00:01.000Z", method: "POST", path: "/v1/responses", status: 502, durationMs: 22, requestBytes: 72, responseBytes: 0, stage: "proxy", errorType: "URLError" },
        ] });
    }
    const mToolOutput = path.match(/^\/sessions\/([^/]+)\/tools\/output$/);
    if (mToolOutput && req.method === "POST") {
      const session = sessions.get(decodeURIComponent(mToolOutput[1]!));
      const ref = typeof body.outputRef === "string" ? body.outputRef : "";
      const output = toolOutputs.get(ref);
      const belongs = session?.events.some((event) => {
        const item = event.item as { itemId?: string; outputRef?: { id?: string }; patchRef?: { id?: string } } | undefined;
        return item?.itemId === body.itemId && (item?.outputRef?.id === ref || item?.patchRef?.id === ref);
      });
      if (!belongs || output === undefined || !Number.isSafeInteger(body.offsetBytes) || body.offsetBytes < 0) {
        return json(404, { error: "tool output not found" });
      }
      const bytes = Buffer.from(output, "utf8");
      const chunk = bytes.subarray(body.offsetBytes, Math.min(bytes.length, body.offsetBytes + 256 * 1024));
      return json(200, { content: chunk.toString("utf8"), encoding: "utf8", byteLen: chunk.length,
        offsetBytes: body.offsetBytes, eof: body.offsetBytes + chunk.length >= bytes.length, mediaType: ref.startsWith("patch-") ? "application/json" : "text/plain" });
    }
    if (path === "/repos/clone-progress" && req.method === "GET") {
      const workspaceName = url.searchParams.get("workspaceName") ?? "";
      const progress = activeClones.get(workspaceName) ?? null;
      return json(200, progress
        ? { active: true, repo: progress.repo, phase: progress.phase, percent: progress.percent, transferred: progress.transferred }
        : { active: false, repo: null, phase: null, percent: null, transferred: null });
    }
    if (path === "/repos/search" && req.method === "GET") {
      if (!githubSetup.brokerDone) {
        return json(200, { enabled: false, repos: [] });
      }
      // Mirror pilot/repoSetup.mjs searchGitHubRepos: an exact owner/repo
      // resolves directly, anything else substring-searches slug and
      // description. Searchable-only repos rank first so `perfetto`
      // surfaces google/perfetto, which /repos never lists.
      const q = (url.searchParams.get("q") ?? "").trim().toLowerCase();
      if (!q) return json(200, { enabled: true, repos: [] });
      const all = [...FAKE_SEARCHABLE_REPOS, ...FAKE_BROKER_REPOS];
      const repos = q.includes("/")
        ? all.filter((repo) => repo.slug.toLowerCase() === q)
        : all.filter((repo) => repo.slug.toLowerCase().includes(q) || (repo.description ?? "").toLowerCase().includes(q));
      return json(200, { enabled: true, repos: repos.slice(0, 20) });
    }
    if (path === "/repos" && req.method === "GET") {
      if (!githubSetup.brokerDone) {
        return json(200, { enabled: false, repos: [] });
      }
      // Offline-safe sample list so the composer's repo picker can be exercised without network.
      return json(200, { enabled: true, repos: FAKE_BROKER_REPOS });
    }
    if (path === "/sessions" && req.method === "GET") {
      return json(200, [...sessions.values()].map((s) => ({ sessionId: s.id, title: s.title, name: s.name ?? null, modelId: s.modelId, status: s.openTurn ? "running" : "idle" })));
    }
    if (path === "/sessions" && req.method === "POST") {
      if (ADMIT_DELAY_MS > 0) await sleep(ADMIT_DELAY_MS);
      if (body.modelId && !MODELS.some((model) => model.modelId === body.modelId)) {
        return json(403, { error: "Model is not available.", code: "model_unavailable" });
      }
      const appSessionId = typeof body.workspaceName === "string" ? body.workspaceName : null;
      const existing = appSessionId ? [...sessions.values()].find((s) => s.appSessionId === appSessionId) : null;
      if (existing) {
        if (body.prompt && !existing.initialTurnId) {
          existing.initialTurnId = await runTurn(existing, String(body.prompt));
          saveState();
        }
        return json(200, { sessionId: existing.id, turnId: existing.initialTurnId ?? null, modelId: existing.modelId, name: existing.name ?? null });
      }
      const workspaceRoot = typeof body.workspaceRoot === "string" ? body.workspaceRoot : null;
      if (HOME && workspaceRoot && !workspaceRoot.startsWith(`${HOME}/`)) {
        return json(500, { error: `fake pilot: workspaceRoot ${workspaceRoot} is not under ${HOME}` });
      }
      // Repo pick (real pilot: pilot/repoSetup.mjs clones before starting).
      // Simulated: validated, a "fail" slug fails like a bad clone, any
      // other slug drops a marker into the workspace instead of cloning.
      const repo = body.repo === undefined || body.repo === null ? null : String(body.repo);
      if (repo !== null && !/^[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?\/[A-Za-z0-9._-]+$/.test(repo)) {
        return json(400, { error: "Pick a repository as owner/repo or a github.com URL.", code: "invalid_repo" });
      }
      if (body.gitAuthor !== undefined && body.gitAuthor !== null && !validGitAuthor(body.gitAuthor)) {
        return json(400, { error: "Provide a valid author name and email for this checkout.", code: "invalid_git_identity" });
      }
      if (body.gitAuthor != null && repo === null) {
        return json(400, { error: "A commit author override needs a picked repository.", code: "invalid_git_identity" });
      }
      if (repo !== null && repo.toLowerCase().includes("fail")) {
        return json(422, { error: `Could not clone ${repo}: simulated clone failure (fake pilot)`, code: "repo_clone_failed" });
      }
      if (repo !== null) {
        const cloneKey = appSessionId ?? workspaceRoot ?? repo;
        const steps: Array<{ phase: string; percent: number | null; transferred: string | null; delayMs: number }> = [
          { phase: "Enumerating objects", percent: null, transferred: null, delayMs: 450 },
          { phase: "Receiving objects", percent: 24, transferred: "6.40 MiB", delayMs: 650 },
          { phase: "Receiving objects", percent: 62, transferred: "16.80 MiB", delayMs: 650 },
          { phase: "Receiving objects", percent: 91, transferred: "24.50 MiB", delayMs: 550 },
          { phase: "Resolving deltas", percent: 100, transferred: "26.90 MiB", delayMs: 400 },
        ];
        try {
          for (const step of steps) {
            activeClones.set(cloneKey, { repo, phase: step.phase, percent: step.percent, transferred: step.transferred });
            await sleep(step.delayMs);
          }
        } finally {
          activeClones.delete(cloneKey);
        }
      }
      if (repo !== null && workspaceRoot) {
        try {
          mkdirSync(workspaceRoot, { recursive: true });
          writeFileSync(`${workspaceRoot}/FAKE-CLONE.md`, `Fake clone of ${repo} (fake pilot — no git ran).\n`);
        } catch { /* the marker is a testing aid; the session still starts */ }
      }
      const session: Session = {
        id: `fake-${crypto.randomUUID()}`,
        title: String(body.title ?? "untitled"),
        ...(typeof body.name === "string" && body.name ? { name: body.name } : {}),
        ...(typeof body.workspaceRoot === "string" ? { workspaceRoot: body.workspaceRoot } : {}),
        ...(repo !== null ? { repo } : {}),
        ...(appSessionId ? { appSessionId } : {}),
        soul: typeof body.soul === "string" && body.soul.trim() ? body.soul.trim().slice(0, 8000) : null,
        projectBriefing: typeof body.project_briefing === "string" && body.project_briefing.trim() ? body.project_briefing.trim().slice(0, 8000) : null,
        initialTurnId: null,
        modelId: String(body.modelId || (MODELS.find((m) => m.isDefault) ?? MODELS[0]!).modelId),
        events: [],
        openTurn: null,
        cancel: null,
        inputs: new Map(),
      };
      sessions.set(session.id, session);
      push(session, "session_started", {
        meta: {
          title: session.title,
          name: session.name ?? session.title,
          modelId: session.modelId,
          workspaceRoot: session.workspaceRoot ?? null,
          repo: session.repo ?? null,
          gitAuthor: validGitAuthor(body.gitAuthor) ?? fakeGitIdentity,
          appSessionId: session.appSessionId ?? null,
          soul: session.soul ?? null,
          projectBriefing: session.projectBriefing ?? null,
          createdAt: new Date().toISOString(),
        },
      });
      const turnId = body.prompt ? await runTurn(session, String(body.prompt)) : null;
      session.initialTurnId = turnId;
      saveState();
      return json(200, { sessionId: session.id, turnId, modelId: session.modelId, name: session.name ?? null });
    }

    if (path === "/github-setup") {
      if (req.method === "GET") return json(200, { brokerDone: githubSetup.brokerDone, appDone: githubSetup.appDone, brokerRequested: githubSetup.brokerRequested, appRequested: githubSetup.appRequested, appHelpRequested: githubSetup.appHelpRequested });
      if (req.method === "POST") {
        if (body.step === "broker") {
          // Ask the Muse assistant (via its inbox) to initiate the Secure
          // Vault addition, like the real pilot. Simulated completion: the
          // "assistant + user" finish the vault addition a few seconds
          // later and the broker step completes.
          if (!githubSetup.brokerDone && !githubSetup.brokerRequested) {
            githubSetup.brokerRequested = true;
            museInbox.push({
              seq: (museInbox.at(-1)?.seq ?? 0) + 1,
              messageId: crypto.randomUUID(),
              at: new Date().toISOString(),
              from: { kind: "code-space-ui", name: "Code Space" },
              text: "Please set up the Code Space GitHub broker (gh command support): initiate the Secure Vault addition of a custom API credential named custom.github-broker, then write the surrogate broker config and restart the broker as described in hooks/code-space-assistant-job.md, and let the user know here when the broker is working.",
            });
            setTimeout(() => {
              githubSetup.brokerDone = true;
              githubSetup.brokerRequested = false;
            }, 6000);
          }
          return json(200, { brokerDone: githubSetup.brokerDone, appDone: githubSetup.appDone, brokerRequested: githubSetup.brokerRequested });
        }
        if (body.step === "app") {
          const appId = typeof body.appId === "string" ? body.appId.trim() : "";
          const installationId = typeof body.installationId === "string" ? body.installationId.trim() : "";
          const privateKey = typeof body.privateKey === "string" ? body.privateKey : "";
          if (!/^\d+$/.test(appId) || !/^\d+$/.test(installationId)) {
            return json(400, { error: "App ID and installation ID must be numeric.", code: "invalid_github_app" });
          }
          if (!privateKey.includes("-----BEGIN") || !privateKey.includes("PRIVATE KEY-----") || !privateKey.includes("-----END")) {
            return json(400, { error: "That did not look like a PEM private key.", code: "invalid_github_app" });
          }
          // Simulated validation succeeds. Like the real pilot, the step
          // then waits for Muse to activate the broker credential; the
          // simulated activation lands a few seconds later and completes
          // both steps (an App credential also provisions the broker).
          if (!githubSetup.appRequested) {
            githubSetup.appRequested = true;
            museInbox.push({
              seq: (museInbox.at(-1)?.seq ?? 0) + 1,
              messageId: crypto.randomUUID(),
              at: new Date().toISOString(),
              from: { kind: "code-space-ui", name: "Code Space" },
              text: "Please activate the Code Space GitHub App broker credential I just entered in the repo picker: restart muse-code-space-github-broker.service (sudo if needed), verify https://127.0.0.1:443/__code_space/health answers ok, and let me know here when git access is working. If the restart or health check fails, tell me the exact failing step.",
            });
            setTimeout(() => {
              githubSetup.appDone = true;
              githubSetup.brokerDone = true;
              githubSetup.appRequested = false;
            }, 4000);
          }
          return json(200, { brokerDone: githubSetup.brokerDone, appDone: false, appRequested: true });
        }
        if (body.step === "app-help") {
          if (!githubSetup.appHelpRequested) {
            githubSetup.appHelpRequested = true;
            museInbox.push({
              seq: (museInbox.at(-1)?.seq ?? 0) + 1,
              messageId: crypto.randomUUID(),
              at: new Date().toISOString(),
              from: { kind: "code-space-ui", name: "Code Space" },
              text: "Please guide me through creating the GitHub App for Code Space (GitHub App step in the repo picker): the App settings, Contents + Pull requests permissions, generating the private key, installing it on selected repositories, and where to find the App ID and installation ID. Remind me not to paste the private key into this conversation — I will enter it in the Code Space dialog.",
            });
          }
          return json(200, { brokerDone: githubSetup.brokerDone, appDone: githubSetup.appDone, appHelpRequested: true });
        }
        return json(400, { error: "Unknown setup step.", code: "invalid_github_setup_step" });
      }
    }

    // Spotify companion music: supports both simulated local testing (enter
    // any short Client ID like "demo", or "paste" to exercise the manual
    // redirect-URL paste fallback) and real Spotify OAuth when a 32-hex
    // Spotify Client ID is provided.
    if (path === "/spotify/status" && req.method === "GET") {
      if (realSpotify.isConnected()) {
        return json(200, await realSpotify.status());
      }
      return json(200, {
        connected: fakeSpotify.connected,
        ...(fakeSpotify.connected ? { account_name: fakeSpotify.accountName } : {}),
      });
    }
    if (path.startsWith("/spotify/")) {
      try {
        if (path === "/spotify/setup/start" && req.method === "POST") {
          const clientId = typeof body.client_id === "string" ? body.client_id.trim() : "";
          const redirectUri = typeof body.redirect_uri === "string" ? body.redirect_uri.trim() : "";
          if (!clientId || !redirectUri) {
            return json(400, { error: "client_id and redirect_uri are required", code: "spotify_setup_invalid" });
          }
          if (/^[0-9a-f]{32}$/i.test(clientId)) {
            const started = await realSpotify.startSetup({ clientId, redirectUri });
            return json(200, started);
          }
          const state = `fake-spotify-${crypto.randomUUID()}`;
          fakeSpotify.pendingState = state;
          const sep = redirectUri.includes("?") ? "&" : "?";
          const authUrl = clientId.toLowerCase() === "paste"
            ? "#spotify-paste-demo"
            : `${redirectUri}${sep}code=fake-spotify-code&state=${encodeURIComponent(state)}`;
          return json(200, { auth_url: authUrl, state });
        }
        if (path === "/spotify/setup/complete" && req.method === "POST") {
          const code = typeof body.code === "string" ? body.code.trim() : "";
          const state = typeof body.state === "string" ? body.state.trim() : "";
          if (state.startsWith("fake-spotify-")) {
            if (!code && typeof body.access_token !== "string") {
              return json(400, { error: "Missing authorization code.", code: "spotify_setup_invalid" });
            }
            fakeSpotify.connected = true;
            fakeSpotify.pendingState = null;
            return json(200, { connected: true, account_name: fakeSpotify.accountName });
          }
          const completed = await realSpotify.completeSetup({
            code,
            state,
            accessToken: body.access_token,
            refreshToken: body.refresh_token,
            expiresIn: body.expires_in,
          });
          return json(200, completed);
        }
        if (path === "/spotify/token-refresh-params" && req.method === "GET") {
          if (realSpotify.isConnected()) {
            return json(200, realSpotify.tokenRefreshParams());
          }
          return json(200, { connected: fakeSpotify.connected, needs_refresh: false, client_id: null, refresh_token: null, expires_at: null });
        }
        if (path === "/spotify/token" && req.method === "POST") {
          if (realSpotify.isConnected()) {
            return json(200, await realSpotify.updateTokens({
              accessToken: body.access_token,
              refreshToken: body.refresh_token,
              expiresIn: body.expires_in,
            }));
          }
          return json(200, { ok: true, expires_at: Date.now() + 3_600_000 });
        }
        if (path === "/spotify/disconnect" && req.method === "POST") {
          fakeSpotify.connected = false;
          fakeSpotify.isPlaying = false;
          if (realSpotify.isConnected()) {
            await realSpotify.disconnect();
          }
          return json(200, { connected: false });
        }
        if (realSpotify.isConnected()) {
          if (path === "/spotify/devices" && req.method === "GET") return json(200, { devices: await realSpotify.devices() });
          if (path === "/spotify/playback" && req.method === "GET") return json(200, { playback: await realSpotify.playback() });
          if (path === "/spotify/play" && req.method === "POST") return json(200, await realSpotify.play({ contextUri: body.context_uri, deviceId: body.device_id }));
          if (path === "/spotify/pause" && req.method === "POST") return json(200, await realSpotify.pause());
          if (path === "/spotify/resume" && req.method === "POST") return json(200, await realSpotify.resume({ deviceId: body.device_id }));
          if (path === "/spotify/next" && req.method === "POST") return json(200, await realSpotify.next());
          if (path === "/spotify/previous" && req.method === "POST") return json(200, await realSpotify.previous());
          if (path === "/spotify/volume" && req.method === "POST") return json(200, await realSpotify.setVolume(body.volume_percent));
        }
        if (!fakeSpotify.connected) {
          return json(409, { error: "Spotify is not connected", code: "spotify_not_connected" });
        }
        const fakeDevice = { id: "fake-device-1", name: "This Computer (Fake)", type: "Computer", is_active: true, volume_percent: fakeSpotify.volumePercent };
        if (path === "/spotify/devices" && req.method === "GET") {
          return json(200, { devices: [fakeDevice] });
        }
        if (path === "/spotify/playback" && req.method === "GET") {
          const track = fakeSpotify.contextUri
            ? FAKE_SPOTIFY_TRACKS[fakeSpotify.trackIndex % FAKE_SPOTIFY_TRACKS.length]!
            : null;
          return json(200, {
            playback: {
              is_playing: fakeSpotify.isPlaying,
              progress_ms: fakeSpotify.isPlaying ? 42_000 : 0,
              track,
              device: fakeDevice,
              context_uri: fakeSpotify.contextUri,
            },
          });
        }
        if (path === "/spotify/play" && req.method === "POST") {
          fakeSpotify.isPlaying = true;
          fakeSpotify.contextUri = typeof body.context_uri === "string" ? body.context_uri : null;
          return json(200, { ok: true });
        }
        if (path === "/spotify/pause" && req.method === "POST") {
          fakeSpotify.isPlaying = false;
          return json(200, { ok: true });
        }
        if (path === "/spotify/resume" && req.method === "POST") {
          fakeSpotify.isPlaying = true;
          return json(200, { ok: true });
        }
        if (path === "/spotify/next" && req.method === "POST") {
          fakeSpotify.trackIndex = (fakeSpotify.trackIndex + 1) % FAKE_SPOTIFY_TRACKS.length;
          fakeSpotify.isPlaying = true;
          return json(200, { ok: true });
        }
        if (path === "/spotify/previous" && req.method === "POST") {
          fakeSpotify.trackIndex = (fakeSpotify.trackIndex - 1 + FAKE_SPOTIFY_TRACKS.length) % FAKE_SPOTIFY_TRACKS.length;
          fakeSpotify.isPlaying = true;
          return json(200, { ok: true });
        }
        if (path === "/spotify/volume" && req.method === "POST") {
          if (typeof body.volume_percent === "number") fakeSpotify.volumePercent = body.volume_percent;
          return json(200, { ok: true });
        }
        return json(404, { error: "Unknown Spotify route", code: "spotify_unknown_route" });
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        const isSetup = path.startsWith("/spotify/setup/");
        return json(isSetup ? 400 : 502, { error: message.slice(0, 300), code: isSetup ? "spotify_setup_invalid" : "spotify_error" });
      }
    }
    // Agent-to-agent messages, like the real pilot (deliverAgentMessage).
    if (path === "/git-identity") {
      if (req.method === "GET") return json(200, { identity: fakeGitIdentity });
      if (req.method === "POST") {
        if (body.identity === null || (body.name === null && body.email === null)) {
          fakeGitIdentity = null;
          return json(200, { identity: null });
        }
        const identity = validGitAuthor({ name: body.name ?? body.identity?.name, email: body.email ?? body.identity?.email });
        if (!identity) return json(400, { error: "Provide a valid author name and email.", code: "invalid_git_identity" });
        fakeGitIdentity = identity;
        return json(200, { identity });
      }
    }
    if (path === "/agents" && req.method === "GET") {
      return json(200, { agents: [...sessions.values()].filter((x) => x.name).map((x) => ({ name: x.name, sessionId: x.id, busy: !!x.openTurn, workspaceRoot: x.workspaceRoot ?? null })), assistant: { name: assistant.name, color: assistant.color } });
    }
    if (path === "/assistant") {
      if (req.method === "POST") {
        const next = { ...assistant };
        if (body.name !== undefined) {
          if (typeof body.name !== "string" || !/^[\p{L}\p{N}][\p{L}\p{N} _-]{0,39}$/u.test(body.name.trim())) return json(400, { error: "name must be 1–40 letters, digits, spaces, - or _" });
          if ([...sessions.values()].some((item) => item.name?.toLowerCase() === body.name.trim().toLowerCase())) return json(400, { error: "an agent already has that name" });
          next.name = body.name.trim();
        }
        if (body.color !== undefined) {
          if (typeof body.color !== "string" || !/^#[0-9a-f]{6}$/i.test(body.color)) return json(400, { error: "color must be #rrggbb" });
          next.color = body.color.toLowerCase();
        }
        if (body.user_name !== undefined) {
          if (body.user_name === null) next.user_name = null;
          else if (typeof body.user_name !== "string" || !/^[\p{L}\p{N}][\p{L}\p{N} _.'-]{0,39}$/u.test(body.user_name.trim())) return json(400, { error: "user_name must be 1-40 letters, digits, spaces, - or _" });
          else next.user_name = body.user_name.trim();
        }
        if (body.avatar_data_url !== undefined) {
          if (body.avatar_data_url !== null) {
            const error = validateAssistantAvatar(body.avatar_data_url);
            if (error) return json(400, { error });
          }
          next.avatar_data_url = body.avatar_data_url;
        }
        Object.assign(assistant, next);
        saveState();
      }
      return json(200, assistant);
    }
    if (path === "/messages/muse" && req.method === "GET") {
      const since = Number(url.searchParams.get("since") ?? 0);
      return json(200, { messages: museInbox.filter((m) => m.seq > since), latest: museInbox.at(-1)?.seq ?? since });
    }
    if (path === "/messages" && req.method === "POST") {
      const byName = (ref: string) => [...sessions.values()].find((x) => x.id === ref || x.name?.toLowerCase() === String(ref).replace(/^@/, "").toLowerCase());
      if (String(body.from ?? "").toLowerCase() !== "muse") {
        return json(403, { ok: false, code: "mcp_required", error: "agents must use the Code Space send_message MCP tool" });
      }
      const museRef = { kind: "muse", name: assistant.name, color: assistant.color, sessionId: null };
      const fromRef = museRef;
      const text = String(body.text ?? "").trim();
      if (!text) return json(400, { ok: false, code: "bad_request", error: "message text is empty" });
      const messageId = crypto.randomUUID();
      if (isReserved(body.to)) return json(400, { ok: false, code: "bad_request", error: "Muse can't message itself" });
      const target = byName(String(body.to));
      if (!target) return json(404, { ok: false, code: "unknown_agent", error: `no agent named "${body.to}"` });
      const toRef = { kind: "agent", name: target.name ?? target.id, sessionId: target.id };
      const queued = !!target.openTurn;
      push(target, "agent_message", { direction: "in", messageId, from: fromRef, to: toRef, text, queued });
      if (!target.openTurn) void runTurn(target, `Message from ${fromRef.name}: ${text}`);
      return json(200, { ok: true, messageId, to: toRef, queued });
    }

    const m = path.match(/^\/sessions\/([^/]+)(\/.*)?$/);
    if (!m) return json(404, { error: "not found" });
    if (req.method === "DELETE" && !m[2]) {
      const id = decodeURIComponent(m[1]!);
      const existing = sessions.get(id) ?? [...sessions.values()].find((s) => s.appSessionId === id);
      if (existing?.openTurn) return json(409, { ok: false, code: "turn_running", error: "a turn is running; stop it before deleting the session" });
      if (existing) sessions.delete(existing.id);
      const wsDir = existing?.workspaceRoot ?? url.searchParams.get("workspaceRoot");
      const baseHome = HOME ?? process.env.HOME;
      if (wsDir && baseHome) {
        const root = resolve(`${baseHome}/workspace/code`);
        const target = resolve(wsDir);
        const rel = relative(root, target);
        // Dev-only safety the real pilot does not need: when the fake pilot
        // runs inside a checkout that is itself a task workspace (the local
        // dev setup), deleting that task must not delete the checkout the
        // dev server and this pilot are running from.
        const isOwnCheckout = target === resolve(process.cwd());
        if (!isOwnCheckout && rel && !rel.startsWith("..") && !rel.includes("/") && !rel.includes("\\") && existsSync(target)) {
          try { rmSync(target, { recursive: true, force: true }); } catch { /* ignore in fake pilot */ }
        }
      }
      saveState();
      return json(200, { ok: true, sessionId: id, existed: !!existing });
    }
    const sessionId = decodeURIComponent(m[1]!);
    const sub = m[2] ?? "";
    let session = sessions.get(sessionId);
    if (!session && (sub === "/poll" || sub === "/turns" || sub === "/recover" || sub === "/compact")) {
      session = {
        id: sessionId,
        title: "Companion",
        name: "Companion",
        modelId: MODELS[0]!.modelId,
        events: [],
        openTurn: null,
        cancel: null,
        inputs: new Map(),
      };
      sessions.set(sessionId, session);
      saveState();
    }
    if (!session) return json(404, { error: "unknown session", code: "unknown_session" });

    if (sub === "/preview/ports" && req.method === "GET") {
      const wsDir = session.workspaceRoot ?? null;
      const checkPort = Number(url.searchParams.get("port") ?? 0);
      const [discoveredPorts, activeReachable] = await Promise.all([
        wsDir && existsSync(wsDir)
          ? discoverWorkspaceListeningPorts({ workspaceRoot: wsDir })
          : Promise.resolve([]),
        checkPort > 0 && isAllowedPreviewPort(checkPort)
          ? probeLocalPort(checkPort)
          : Promise.resolve(null),
      ]);
      const demo = demoPreviews.get(session.id);
      const ports = [...discoveredPorts];
      if (demo && !ports.some((p) => p.port === demo.port)) {
        ports.unshift({ port: demo.port, command: "vite", pid: process.pid });
      }
      return json(200, { ports, activeReachable });
    }
    if (sub === "/preview/request" && req.method === "POST") {
      const result = await proxyPreviewHttpRequest({
        port: Number(body.port),
        method: typeof body.method === "string" ? body.method : "GET",
        path: typeof body.path === "string" ? body.path : "/",
        headers: body.headers && typeof body.headers === "object" ? (body.headers as Record<string, string>) : {},
        bodyBase64: typeof body.bodyBase64 === "string" ? body.bodyBase64 : null,
        previewBasePath: typeof body.previewBasePath === "string" ? body.previewBasePath : "",
        sessionId: session.id,
      });
      return json(200, result);
    }
    if (sub === "/preview/ws" && req.method === "POST") {
      const cmd = body.cmd;
      if (cmd === "open") {
        return json(200, previewWs.open({
          sessionId: session.id,
          clientId: String(body.clientId ?? ""),
          port: Number(body.port),
          path: String(body.path ?? "/"),
          protocols: Array.isArray(body.protocols) ? (body.protocols as string[]) : [],
        }));
      }
      if (cmd === "send") {
        return json(200, previewWs.send({
          sessionId: session.id,
          clientId: String(body.clientId ?? ""),
          data: String(body.data ?? ""),
        }));
      }
      if (cmd === "poll") {
        return json(200, await previewWs.pollAsync({
          sessionId: session.id,
          since: body.since && typeof body.since === "object" ? (body.since as Record<string, number>) : {},
          waitMs: Number(body.waitMs ?? 0),
        }));
      }
      if (cmd === "close") {
        return json(200, previewWs.close({
          sessionId: session.id,
          clientId: String(body.clientId ?? ""),
        }));
      }
      return json(400, { error: "invalid preview ws command" });
    }

    if (sub === "/vcs-status" && req.method === "GET") {
      const wsDir = session.workspaceRoot ?? null;
      if (wsDir && existsSync(`${wsDir}/.git`)) {
        const status = await readGitVcsStatus({
          dir: wsDir,
          gitExec: (args: string[]) =>
            new Promise<string | null>((resolveExec) => {
              execFile("git", ["-C", wsDir, ...args], { timeout: 5000, maxBuffer: 2_000_000 }, (error, stdout) => {
                resolveExec(error ? null : String(stdout ?? ""));
              });
            }),
        });
        return json(200, status);
      }
      if (session.repo) {
        const now = Date.now();
        return json(200, {
          isGitCheckout: true,
          branch: "main",
          headSha: "7968c761b40f",
          uncommittedFileCount: 1,
          totalAdditions: 12,
          totalDeletions: 3,
          files: [{ path: "alpha.ts", status: "M", additions: 12, deletions: 3 }],
          smartlogCommits: [
            {
              hash: "7968c761b40f",
              parents: ["6b17a1b40f5c"],
              phase: "draft",
              isDot: true,
              title: "Refine repo picker UI and add clone progress bar",
              author: "David Reveman",
              date: new Date(now - 10 * 60_000).toISOString(),
              bookmarks: ["main"],
              remoteBookmarks: [],
            },
            {
              hash: "6b17a1b40f5c",
              parents: ["a012e84fa2ff"],
              phase: "draft",
              isDot: false,
              title: "Add repo picker for new companions",
              author: "David Reveman",
              date: new Date(now - 45 * 60_000).toISOString(),
              bookmarks: [],
              remoteBookmarks: [],
            },
            {
              hash: "a012e84fa2ff",
              parents: [],
              phase: "public",
              isDot: false,
              title: "Initial repository checkout",
              author: "David Reveman",
              date: new Date(now - 4 * 3600_000).toISOString(),
              bookmarks: [],
              remoteBookmarks: ["origin/main"],
            },
          ],
        });
      }
      return json(200, {
        isGitCheckout: false,
        branch: null,
        headSha: null,
        uncommittedFileCount: 0,
        totalAdditions: 0,
        totalDeletions: 0,
        files: [],
        smartlogCommits: [],
      });
    }

    if (sub === "/files/read" && req.method === "POST") {
      const requestedPath = typeof body.path === "string" ? body.path : "";
      const dynamicContent = sessionFiles.get(session.id)?.get(requestedPath);
      if (dynamicContent !== undefined) return json(200, { ok: true, path: requestedPath, content: dynamicContent });
      if (body.path === "alpha.ts" || body.path === "src/alpha.ts") return json(200, { ok: true, path: requestedPath, content: "const x: number = 3;\nconsole.log(x)\n" });
      if (body.path === "test.rs") return json(200, { ok: true, path: "test.rs", content: "ALPHA\nBETA\nGAMMA\n" });
      if (body.path === "notes.unknown") return json(200, { ok: true, path: "notes.unknown", content: "const x = 3;\n" });
      if (session.workspaceRoot && existsSync(session.workspaceRoot)) {
        const result = readWorkspaceFile(session.workspaceRoot, requestedPath);
        return json(result.ok ? 200 : ("code" in result ? Number(result.code) : 400), result);
      }
      return json(404, { error: "File not found in this agent's working directory." });
    }
    if (sub === "/files/read-image" && req.method === "POST") {
      const requestedPath = typeof body.path === "string" ? body.path : "";
      if (!session.workspaceRoot) return json(409, { error: "Companion working directory is unavailable." });
      const result = readWorkspaceImage(session.workspaceRoot, requestedPath);
      return json(result.ok ? 200 : ("code" in result ? Number(result.code) : 400), result);
    }
    if (sub === "/files/list" && req.method === "POST") {
      const requestedPath = typeof body.path === "string" ? body.path : "";
      if (session.workspaceRoot) {
        try {
          mkdirSync(session.workspaceRoot, { recursive: true });
          const seedReadme = resolve(session.workspaceRoot, "README.md");
          if (!existsSync(seedReadme)) {
            writeFileSync(seedReadme, "# Demo Workspace\n\nBrowse `src/` and `assets/` in the Files tab.\n", "utf8");
            writeFileSync(resolve(session.workspaceRoot, "test.rs"), "ALPHA\nBETA\nGAMMA\n", "utf8");
            mkdirSync(resolve(session.workspaceRoot, "src", "components"), { recursive: true });
            writeFileSync(resolve(session.workspaceRoot, "src", "alpha.ts"), "export const x: number = 3;\nconsole.log(x);\n", "utf8");
            writeFileSync(
              resolve(session.workspaceRoot, "src", "components", "Button.tsx"),
              "export function Button({ label }: { label: string }) {\n  return <button type=\"button\">{label}</button>;\n}\n",
              "utf8",
            );
            mkdirSync(resolve(session.workspaceRoot, "assets"), { recursive: true });
            writeFileSync(
              resolve(session.workspaceRoot, "assets", "diagram.svg"),
              `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 560 220" width="560" height="220">
  <rect width="560" height="220" rx="12" fill="#11161d" stroke="#30363d" stroke-width="1.5"/>
  <text x="28" y="42" fill="#e6edf3" font-family="system-ui, -apple-system, sans-serif" font-size="16" font-weight="700">Workspace Architecture (assets/diagram.svg)</text>
  <rect x="28" y="68" width="140" height="72" rx="10" fill="#161b22" stroke="#58a6ff" stroke-width="1.5"/>
  <text x="98" y="109" text-anchor="middle" fill="#58a6ff" font-family="ui-monospace, monospace" font-size="13" font-weight="600">Client UI</text>
  <path d="M168 104 H210" stroke="#8b949e" stroke-width="2"/>
  <rect x="210" y="68" width="140" height="72" rx="10" fill="#161b22" stroke="#3fb950" stroke-width="1.5"/>
  <text x="280" y="109" text-anchor="middle" fill="#3fb950" font-family="ui-monospace, monospace" font-size="13" font-weight="600">Space Actions</text>
  <path d="M350 104 H392" stroke="#8b949e" stroke-width="2"/>
  <rect x="392" y="68" width="140" height="72" rx="10" fill="#161b22" stroke="#d2a8ff" stroke-width="1.5"/>
  <text x="462" y="109" text-anchor="middle" fill="#d2a8ff" font-family="ui-monospace, monospace" font-size="13" font-weight="600">Pilot Host</text>
</svg>\n`,
              "utf8",
            );
            writeFileSync(
              resolve(session.workspaceRoot, "assets", "picture.png"),
              Buffer.from(
                "iVBORw0KGgoAAAANSUhEUgAAAEAAAAAwCAYAAAChS3wfAAAAnUlEQVR4nO3QsQ0CQRDAwOuMFgipkB6o7ungs9UswoFDS5bP631ddzw+z1t+3T86QPsN0AHab4AO0H4DdID2z/bAab8BOkD7DdAB2m+ADtB+A7YHTvsN0AHab4AO0H4DdID2G7A9cNpvgA7QfgN0gPYboAO034DtgdN+A3SA9hugA7TfAB2g/QZsD5z2G6ADtN8AHaD9BugA7f/9gC8EypPSgNJOkQAAAABJRU5ErkJggg==",
                "base64",
              ),
            );
          }
          const result = listWorkspaceDirectory(session.workspaceRoot, requestedPath);
          if (result.ok) return json(200, result);
        } catch { /* fallback below */ }
      }
      if (!requestedPath) {
        return json(200, {
          ok: true,
          path: "",
          entries: [
            { name: "alpha.ts", path: "alpha.ts", kind: "file", size: 36, isImage: false },
            { name: "test.rs", path: "test.rs", kind: "file", size: 17, isImage: false },
            { name: "notes.unknown", path: "notes.unknown", kind: "file", size: 12, isImage: false },
          ],
        });
      }
      return json(404, { error: "Directory not found in this agent's working directory." });
    }

    if (sub === "/poll") {
      const since = Number(url.searchParams.get("since") ?? 0);
      if (since > seq) seq = since;
      return json(200, {
        events: session.events.filter((e) => e.seq > since),
        latestSeq: Math.max(since, session.events.at(-1)?.seq ?? since),
        sessionId: session.id,
        backendSessionId: session.id,
        hasOpenTurn: session.openTurn !== null,
      });
    }
    if (sub === "/turns" && req.method === "POST") {
      if (ADMIT_DELAY_MS > 0) await sleep(ADMIT_DELAY_MS);
      if (session.openTurn) return json(409, { error: "turn already running" });
      const modelId = body.modelId === "pi-default"
        ? MODELS.find((model) => model.isDefault)?.modelId
        : String(body.modelId ?? session.modelId);
      if (!modelId || !MODELS.some((model) => model.modelId === modelId)) {
        return json(403, { error: "Model is not available.", code: "model_unavailable" });
      }
      const modelSwitched = modelId !== session.modelId;
      session.modelId = modelId;
      const turnId = await runTurn(session, String(body.text ?? ""));
      return json(200, { turnId, admitMs: 1, modelSwitched, modelId });
    }
    if (sub === "/turns/interrupt" && req.method === "POST") {
      const turnId = session.openTurn;
      session.cancel?.();
      return json(200, { ok: true, turnId });
    }
    if (sub === "/compact" && req.method === "POST") {
      if (session.openTurn) {
        return json(409, { error: "Cannot compact while a turn is running.", code: "turn_running" });
      }
      return json(200, { ok: true, status: "accepted" });
    }
    if (sub === "/git-author" && req.method === "POST") {
      if (body.identity === null || (body.name === null && body.email === null)) {
        session.gitAuthor = null;
        return json(200, { ok: true, identity: fakeGitIdentity });
      }
      const identity = validGitAuthor(body);
      if (!identity) return json(400, { error: "Provide a valid author name and email.", code: "invalid_git_identity" });
      session.gitAuthor = identity;
      return json(200, { ok: true, identity });
    }
    if (sub === "/recover" && req.method === "POST") return json(200, { sessionId: session.id, recovered: false });
    if (sub === "/briefing" && req.method === "POST") {
      session.projectBriefing = typeof body.briefing === "string" && body.briefing.trim() ? body.briefing.trim().slice(0, 8000) : null;
      saveState();
      return json(200, { ok: true });
    }
    if (sub === "/rename" && req.method === "POST") {
      const name = typeof body.name === "string" ? body.name.trim() : "";
      if (!name) return json(400, { error: "name required", code: "bad_request" });
      if (isReserved(name)) return json(409, { error: `"${name}" is reserved for the user's Muse assistant`, code: "reserved_name" });
      session.name = name;
      if (typeof body.soul === "string") session.soul = body.soul.trim() ? body.soul.trim().slice(0, 8000) : null;
      saveState();
      push(session, "name_changed", { name });
      return json(200, { name });
    }
    const agentRoute = sub.match(/^\/(workflows)\/([^/]+)\/(cancel)$/);
    if (agentRoute && req.method === "POST") {
      const target = decodeURIComponent(agentRoute[2]!);
      const wf = workflows.get(target);
      if (!wf) return json(409, { error: "unknown workflow run", code: "agent_control_rejected" });
      wf.cancelled = true;
      for (const timer of wf.timers) clearTimeout(timer);
      push(session, "item", { item: { kind: "workflow", itemId: wf.itemId, status: "cancelled", workflowRunId: target, entryId: "Alpha Beta parallel", recordedAt: new Date().toISOString(), message: "Cancelled by the user.", children: [
        { childId: "child-alpha", attempt: 1, label: "alpha", status: "cancelled" },
        { childId: "child-beta", attempt: 1, label: "beta", status: "cancelled" },
      ] } });
      return json(200, { ok: true });
    }
    if (sub === "/user-inputs" && req.method === "GET") {
      return json(200, {
        inputs: [...session.inputs.values()].map(({ resolve: _r, ...rest }) => ({ ...rest, autoResolutionMs: null })),
      });
    }
    if (sub === "/user-inputs/answer" && req.method === "POST") {
      const input = session.inputs.get(String(body.userInputId));
      if (!input) return json(404, { error: "unknown user input" });
      session.inputs.delete(input.userInputId);
      const answers = (body.answers ?? []) as Array<{
        questionId?: string;
        selectedLabel?: string;
        selectedLabels?: string[];
        freeText?: string;
        attachment?: { name?: string; mediaType?: string; base64Data?: string };
      }>;
      if (input.rich) {
        const wsDir = session.workspaceRoot;
        const answersMap: Record<string, unknown> = {};
        for (const ans of answers) {
          const qObj = input.questions.find((q) => q.id === ans.questionId);
          const qKey = qObj?.question || qObj?.header || String(ans.questionId ?? "question");
          let filePath: string | undefined;
          if (ans.attachment?.base64Data && wsDir) {
            try {
              const relDir = ".code-space/inputs";
              const absDir = resolve(wsDir, relDir);
              mkdirSync(absDir, { recursive: true });
              const safeId = String(ans.questionId ?? "sketch").replace(/[^A-Za-z0-9_-]/g, "_");
              const fileName = `${safeId}-${Date.now()}.png`;
              writeFileSync(resolve(absDir, fileName), Buffer.from(ans.attachment.base64Data, "base64"));
              filePath = `${relDir}/${fileName}`;
            } catch { /* best-effort */ }
          }
          if (filePath) {
            answersMap[qKey] = ans.freeText ? `${filePath} (${ans.freeText})` : filePath;
          } else if (ans.selectedLabel) {
            answersMap[qKey] = ans.selectedLabel;
          } else if (ans.selectedLabels && ans.selectedLabels.length > 0) {
            answersMap[qKey] = ans.selectedLabels;
          } else {
            answersMap[qKey] = ans.freeText ?? "";
          }
        }
        input.resolve(JSON.stringify({ answered: true, answers: answersMap }));
      } else {
        const first = answers[0];
        input.resolve(first?.selectedLabel || first?.selectedLabels?.join(", ") || first?.freeText || "(no answer)");
      }
      return json(200, { ok: true, userInputId: input.userInputId });
    }
    if (sub === "/user-inputs/cancel" && req.method === "POST") {
      const input = session.inputs.get(String(body.userInputId));
      if (input) {
        session.inputs.delete(input.userInputId);
        input.resolve("(cancelled)");
      }
      return json(200, { ok: true, userInputId: String(body.userInputId) });
    }
    return json(404, { error: `fake pilot: no route ${req.method} ${path}` });
  },
});

console.log(`[fake-pilot] listening on http://127.0.0.1:${PORT}`);
