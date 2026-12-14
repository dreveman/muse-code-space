import { integer, sqliteTable, text } from "drizzle-orm/sqlite-core";

export const sessions = sqliteTable("sessions", {
  id: text("id").primaryKey(),
  // Canonical agent identity; the session label lives in sessionSummary.
  title: text("title").notNull(),
  prompt: text("prompt").notNull(),
  workspaceRoot: text("workspace_root"),
  // Repo picked in the composer before the first message (`owner/repo`).
  // Stored so a queued first-prompt retry clones the same repo; the pilot
  // clones it into workspaceRoot before the session starts. Null: the
  // companion starts in a blank generated folder.
  repoSlug: text("repo_slug"),
  // Per-checkout commit author override picked with the repo; the pilot
  // writes it as repo-local git config after cloning. Null: the global
  // identity from the pilot's generated gitconfig applies.
  gitAuthorName: text("git_author_name"),
  gitAuthorEmail: text("git_author_email"),
  // Loopback port on the pilot host attached in the Preview tab.
  previewPort: integer("preview_port"),
  status: text("status", {
    enum: ["queued", "running", "succeeded", "failed", "stopped"],
  })
    .notNull()
    .default("queued"),
  // Legacy turn result / failure text. Not the assistant-authored session summary.
  summary: text("summary"),
  sessionSummary: text("session_summary"),
  startedAt: integer("started_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
  updatedAt: integer("updated_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
  // Increment on each visible agent/pilot output, including tool updates in
  // place. Only reaching the bottom advances the seen watermark.
  outputRevision: integer("output_revision").notNull().default(0),
  seenOutputRevision: integer("seen_output_revision").notNull().default(0),
  finishedAt: integer("finished_at", { mode: "timestamp_ms" }),
  archived: integer("archived", { mode: "boolean" }).notNull().default(false),
  archivedAt: integer("archived_at", { mode: "timestamp_ms" }),
  // Restoring an old agent moves it to Active without fabricating a new
  // prompt/reply in updatedAt. A pending question is Priority: Needs you.
  restoredAt: integer("restored_at", { mode: "timestamp_ms" }),
  needsUserInput: integer("needs_user_input", { mode: "boolean" }).notNull().default(false),
  pilotSessionId: text("pilot_session_id"),
  // No pilot id yet: the original prompt is durably queued. This is also a
  // bounded retry lease; if a worker dies mid-attempt, it expires.
  pilotRetryAt: integer("pilot_retry_at", { mode: "timestamp_ms" }),
  // Preserve whether the caller picked a model; null means use the pilot's
  // catalog default rather than our placeholder modelId.
  requestedModelId: text("requested_model_id"),
  pilotSeq: integer("pilot_seq").notNull().default(0),
  pilotBackendId: text("pilot_backend_id"),
  projectId: text("project_id").references(() => projects.id, { onDelete: "set null" }),
  modelId: text("model_id").notNull().default("muse-spark-1.3"),
  reasoningEffort: text("reasoning_effort", {
    enum: ["none", "minimal", "low", "medium", "high", "xhigh", "max", "ultra"],
  })
    .notNull()
    .default("high"),
});

// Built-ins live in the catalog; custom companions store their own model.
export const companionModelOverrides = sqliteTable("companion_model_overrides", {
  companionId: text("companion_id").primaryKey(),
  modelId: text("model_id").notNull(),
});

export const customCompanions = sqliteTable("custom_companions", {
  id: text("id").primaryKey(),
  name: text("name").notNull(),
  // Artwork donor: a catalog companion id whose image/animation set is borrowed,
  // or "custom" when iconDataUrl holds a user-uploaded single image.
  iconId: text("icon_id").notNull(),
  iconDataUrl: text("icon_data_url"),
  character: text("character").notNull().default(""),
  role: text("role").notNull().default(""),
  description: text("description").notNull().default(""),
  // JSON array of up to 3 skill labels. Descriptive card copy only.
  skills: text("skills").notNull().default("[]"),
  tradeOff: text("trade_off").notNull().default(""),
  // Personality text shown on the card and sent to the pilot at session
  // start/handoff so it shapes the conversation.
  soul: text("soul").notNull().default(""),
  modelId: text("model_id").notNull().default("muse-spark-1.3"),
  effort: text("effort").notNull().default("medium"),
  createdAt: integer("created_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
  updatedAt: integer("updated_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
});

export const projects = sqliteTable("projects", {
  id: text("id").primaryKey(),
  name: text("name").notNull(),
  description: text("description").notNull().default(""),
  // Hex color (#rrggbb) color-coding the project in pickers and lists.
  color: text("color").notNull().default("#8a8a8a"),
  // PROJECT.md agent briefing: goals, constraints, and working notes,
  // sent to agents as-is in the session briefing. Empty by default.
  briefing: text("briefing").notNull().default(""),
  createdAt: integer("created_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
  updatedAt: integer("updated_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
});

export const projectReferences = sqliteTable("project_references", {
  id: text("id").primaryKey(),
  projectId: text("project_id")
    .notNull()
    .references(() => projects.id, { onDelete: "cascade" }),
  label: text("label").notNull(),
  target: text("target").notNull(),
  createdAt: integer("created_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
});

export const codingModels = sqliteTable("coding_models", {
  id: text("id").primaryKey(),
  displayName: text("display_name").notNull(),
  sortOrder: integer("sort_order").notNull(),
  updatedAt: integer("updated_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
});

// Global, lifetime statistics per companion, incremented as work happens
// after tracking landed (never backfilled from transcripts). One row per
// companion (catalog id or custom_companions id).
export const companionStatistics = sqliteTable("companion_statistics", {
  companionId: text("companion_id").primaryKey(),
  linesAdded: integer("lines_added").notNull().default(0),
  linesRemoved: integer("lines_removed").notNull().default(0),
  filesChanged: integer("files_changed").notNull().default(0),
  toolCalls: integer("tool_calls").notNull().default(0),
  userTurns: integer("user_turns").notNull().default(0),
  runtimeMs: integer("runtime_ms").notNull().default(0),
  lastActiveAt: integer("last_active_at", { mode: "timestamp_ms" }),
  createdAt: integer("created_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
  updatedAt: integer("updated_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
});

// PRs created after statistics tracking landed. State and line counts are
// folded in from PR monitor snapshots; linesCounted makes the merge-time
// line increment happen exactly once.
export const companionTrackedPrs = sqliteTable("companion_tracked_prs", {
  // `${repo.toLowerCase()}#${number}`
  id: text("id").primaryKey(),
  companionId: text("companion_id").notNull(),
  repo: text("repo").notNull(),
  prNumber: integer("pr_number").notNull(),
  state: text("state", { enum: ["open", "merged", "closed"] }).notNull().default("open"),
  linesCounted: integer("lines_counted", { mode: "boolean" }).notNull().default(false),
  additions: integer("additions"),
  deletions: integer("deletions"),
  filesChanged: integer("files_changed"),
  createdAt: integer("created_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
  updatedAt: integer("updated_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
  mergedAt: integer("merged_at", { mode: "timestamp_ms" }),
});

// Sessions whose runtime has already been added to companion_statistics,
// so a session that ends, resumes, and ends again is never counted twice.
export const companionCountedSessions = sqliteTable("companion_counted_sessions", {
  sessionId: text("session_id").primaryKey(),
  companionId: text("companion_id").notNull(),
  countedAt: integer("counted_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
});

export const outputEvents = sqliteTable("output_events", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  sessionId: text("session_id")
    .notNull()
    .references(() => sessions.id, { onDelete: "cascade" }),
  kind: text("kind", { enum: ["stdout", "stderr", "system", "result", "user", "tool", "agents", "message", "thinking", "pr_monitor"] })
    .notNull()
    .default("stdout"),
  content: text("content").notNull(),
  // System notices and errors share a kind; severity is explicit so arbitrary
  // model/transport failures render red without guessing from their wording.
  systemIsError: integer("system_is_error", { mode: "boolean" }).notNull().default(false),
  createdAt: integer("created_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
  // Tool rows: the pilot item id (one row per tool call, updated in place
  // from inProgress to its terminal revision) and when it started/finished.
  itemId: text("item_id"),
  // Full visible tool arguments/output and an optional stored-output ref.
  // Existing tool rows remain readable with this column null.
  toolDetails: text("tool_details"),
  startedAt: integer("started_at", { mode: "timestamp_ms" }),
  finishedAt: integer("finished_at", { mode: "timestamp_ms" }),
});

// Durable UI navigation and setup state (singleton row id = "current") so
// switching out of the iOS WebView (e.g. to Safari for Spotify OAuth or to
// the Muse assistant) and returning restores the exact card/session/dialog.
export const uiState = sqliteTable("ui_state", {
  id: text("id").primaryKey(),
  selectedSessionId: text("selected_session_id"),
  selectedCompanionId: text("selected_companion_id"),
  mobileListOpen: integer("mobile_list_open", { mode: "boolean" }).notNull().default(true),
  detailsOpen: integer("details_open", { mode: "boolean" }).notNull().default(false),
  soulOpen: integer("soul_open", { mode: "boolean" }).notNull().default(false),
  spotifySetupOpen: integer("spotify_setup_open", { mode: "boolean" }).notNull().default(false),
  spotifyClientId: text("spotify_client_id"),
  spotifyStartedState: text("spotify_started_state"),
  updatedAt: integer("updated_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
});

