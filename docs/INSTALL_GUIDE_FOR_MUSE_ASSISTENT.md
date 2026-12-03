# Install Pi-backed Code Space on a Muse VM

The Muse assistant can still coordinate Code Space, but companion execution
now uses **Pi**. The pilot uses VM mode and does not install the Muse Code
CLI, Muse SDK, or old model credential relay. An installation can be healthy
with **zero** models: every companion stays unavailable until an eligible
provider and its Secure Vault credential are set up.

## 0. Provision Pi through the platform

1. Ask the VM operator for a platform-approved Pi build with RPC support,
   including `get_available_models` and `agent_settled`, and the built-in MCP
   extension. Prefer the VM image or an operator-provided signed/pinned
   package. The Meta developer-machine command `feature install pi` is only
   appropriate if the VM owner confirms it is supported and allowed on this
   VM. Do not use an unapproved public installer, mirror, or proxy to work
   around a denied install. If no approved build is available, stop here.
2. Put the approved executable on the pilot service user's PATH, or set
   `MUSE_CODE_SPACE_PI_BIN` to its absolute path. Check `pi --version` and
   that Node.js 20+, Python 3, curl, and git are installed. Use the correct
   service account and HOME for this VM; do not copy another user's Pi
   profile or credentials onto it.
3. Use the same reviewed checkout revision on the builder and pilot hosts.
   Run only on the intended VM, with permission to install its systemd units:

   ```bash
   cd ~/workspace/github/dreveman/muse-code-space
   pilot/install.sh
   ```

   The installer launches Pi pilot VM mode. With `--no-enable` use
   `node pilot.mjs --vm` for a manual launch; do not omit `--vm`. On an
   upgrade the installer preserves runtime state. Decommission a legacy
   Muse model relay separately with operator approval; the Pi pilot never
   uses it. There is no automatic migration of Muse sessions.

## 1. Approve an endpoint and connect a model credential

**Do not treat reachability as approval.** Obtain the exact model API base
URL, protocol, and authorized authentication setup from the Muse/Hatch
owner. Use the platform-approved inference route. Do not try direct public
provider hosts, disable Sentinel, or reuse the old `api.meta.ai` route or
`custom.meta-model-api` credential; the pilot rejects that legacy setup.
No model endpoint is allowlisted by default.

1. In Secure Vault, have the user connect a custom API credential for the
   **approved** route, under its designated `custom.*` name. The connector
   must be scoped to the exact domain and use the placement approved for
   that route. Never ask the user to paste credentials in chat. Never write
   real credentials or `hsurr:` surrogates into Pi configuration, source, or
   logs. Check issuance by exit code only, as the pilot user:

   ```bash
   python3 ~/workspace/muse-code-space-pilot/check_pi_vm_credential.py custom.YOUR_APPROVED_CREDENTIAL
   ```

2. Configure a **dedicated** Pi agent directory for the approved model route.
   Use a custom provider ID starting with `vm-` and explicit model IDs in
   `models.json`. The provider needs the VM owner's approved credential
   transport; issuance alone is not a transport and Code Space does not
   install a new external relay or pass raw Vault material to Pi. Follow
   the platform's instructions for their supported auth wiring. If there
   is no approved Pi-compatible transport yet, keep the catalog empty.
   Only standard `anthropic-messages`, `openai-completions`, and
   `openai-responses` are currently permitted in VM mode. Ambient Pi
   profiles and user-installed extensions are not used for VM companions.
3. The authorized operator writes `pi-model-policy.json` next to the
   runtime's `state/` directory. Keep the policy and its dedicated Pi
   directory protected from untrusted companion or project changes. This
   is a configuration allowlist, not a substitute for VM egress isolation.
   This example uses placeholders; it is **not** an approved route:

   ```json
   {
     "version": 1,
     "agentDir": "/absolute/operator-managed/path/to/pi-vm-agent",
     "providers": [
       {
         "id": "vm-approved-provider",
         "api": "openai-responses",
         "baseUrl": "https://approved-endpoint.invalid/v1",
         "credential": "custom.YOUR_APPROVED_CREDENTIAL"
       }
     ]
   }
   ```

   A missing/malformed policy, unverified credential, unlisted provider,
   or mismatched base URL/API means no access. URLs match exactly after
   normalizing the trailing slash; no wildcard hosts, credentials, query
   parameters, or fragments. HTTP is accepted only for an explicitly
   approved local loopback gateway; external routes must be HTTPS.
   Restart the VM pilot after changing its managed Pi profile.
4. Check `curl -fsS http://127.0.0.1:18791/models` as an operator. Before
   setup it must return `{"models":[]}` and the Space should mark every
   companion unavailable. After setup, only the approved model IDs should
   appear. Run a disposable turn to verify that the authorized route
   accepts the credential and actually serves a model; issuance/catalog
   discovery is not proof of inference. Revoke the test credential and
   confirm new turns are refused rather than falling back to another host.

GitHub is separate and optional. Use the approved credential flow and the
[GitHub broker setup](PILOT.md#github-broker) if requested. No GitHub
credential changes model availability.

## 2. Install or update the web artifact (builder host)

The artifact's catalog slug is a **deploy-time variable**: the platform
generates it when the artifact is created, and the `create` API accepts no
slug parameter. The builder adopts source from
`~/workspace/ts-spaces/<slug>/` — the directory name must match the
artifact's slug.

The git checkout lives at `~/workspace/github/dreveman/muse-code-space`
and is never modified by installation. For the web artifact, the installer
stages a **snapshot** of the checkout at the slug-matched path. The repo
carries `space.json.template` (with a `__ARTIFACT_SLUG__` placeholder);
the installer generates the real `space.json` in the snapshot (not in the
git checkout).

When the pilot VM is a different host, use a checkout of the same
repository there for `pilot/install.sh`; never transfer pilot state,
`auth.json`, `.dev/app.db`, or other local data between hosts.

1. Check if a snapshot already exists at `~/workspace/ts-spaces/<slug>/`
   with a generated `space.json` whose slug matches an artifact in the
   catalog. If so, use the edit workflow with that slug to update it from
   a fresh snapshot (re-copy from the git checkout first). Do not
   delete/recreate an existing artifact just to update it.
   **Before staging any update, record the current data counts** through
   the artifact's own actions/inspect views (never sqlite against
   `app.db`): the `listSessions` total (Active + Past) and the
   `listProjects` count. Write both numbers down; step 5 compares against
   them, and a drop means the update failed (see below).
2. If no snapshot exists (first install, or the old artifact was deleted):
   a. Create a **fullstack TypeScript web Space** with display name
      "Code Space". The platform will generate the slug; **capture it from
      the create response**. `icon_subject` is required by the API — pass a
      short factual description (e.g. "A private app for supervising headless
      coding-agent sessions."). The platform will generate an icon from it,
      which you will replace with the repo's `icon.webp` after the final
      build (see step 5).
   b. Stage a snapshot of the web artifact source at the slug-matched path
      and generate `space.json`. Only the files the web build needs —
      not `docs/` (human documentation) or `pilot/` (backend installed
      separately via `pilot/install.sh`). Use the repo's staging script:
      ```bash
      ~/workspace/github/dreveman/muse-code-space/web/stage-snapshot.sh <generated-slug>
      ```
      The script clears the bootstrap files the artifact system created
      (retrying once if the system is still writing), extracts a git archive
      of the web-build files, and generates `space.json` from the template.
      On updates it first backs up the existing `app.db` (SQLite online
      backup, WAL-safe) to `~/workspace/ts-spaces/.data-backups/` and
      restores it into the fresh snapshot, printing both lines
      (`backed up existing app database to …`, `restored app database
      from …`). **Verify both lines appear in its output.** If the
      database exists but cannot be backed up, the script aborts before
      clearing anything — resolve that failure; never work around it by
      clearing the directory manually. Keep the printed backup path with
      your step-1 counts for the step-5 comparison and any rollback.
      Note: `icon.webp` is intentionally excluded from the snapshot. The
      runtime owns the icon file on builder-created artifacts and restores
      its own generated icon before and after each build, deleting any
      `icon.*` you stage. The repo's icon is copied in after the final
      build (step 6).
      The git checkout at `~/workspace/github/dreveman/muse-code-space`
      is untouched; verify with `git status` there.
   c. Now use the edit workflow with the generated slug to build from the
      snapshot: the snapshot directory name, the generated `space.json`
      slug, and the catalog slug all match, so the builder will adopt the
      source.
3. Follow the current artifacts skill's **plan → build → audit → submit** flow.
   It is the only publishing path. Apply all pending `drizzle/` migrations
   while preserving the managed DB across edits. Never touch `.space-build/`
   manually. `bun run typecheck`, Node tests and `bun run test:restart` verify
   source locally but do not publish.
4. The app's server defaults `MUSE_CODE_SPACE_PILOT_URL` to
   `http://127.0.0.1:18791`, which matches the standard pilot install. Never
   publish auth tokens, runtime state or public pilot routes. The browser
   talks to app actions, not directly to the pilot.
5. After audit/submit confirms success, reload the Space and verify `listModels`.
   If no approved provider is configured, verify that companions are unavailable.
   Once the model gate is satisfied, verify creation of a disposable agent,
   a completed turn, continuation, a terminal,
   `list_agents` / `send_message`, transcript persistence across restart, and
   an agent-written file opened in its tab. Do not interpret an absent old
   app DB as an instruction to import or delete pilot orphans automatically.
   **Then compare the data counts against step 1:** `listSessions` total
   and `listProjects` count must be at least what you recorded (they may
   legitimately grow while you worked). Any drop means the update lost
   data — treat the update as failed even if every health check is green
   (they exercise the pilot, whose state lives elsewhere): copy the
   backup printed by `stage-snapshot.sh` over the snapshot's `app.db`
   (whole-file restore only, never row edits), rebuild through the edit
   workflow, reload, and compare again before reporting success.

   **Phone-width hover controls are not a defect.** At phone width, "Open
   scratchpad", "Open web preview", and "Open terminal" are revealed on
   hover (opacity 0 until then) by design, and each is also reachable from
   the menu — do not flag them as unreachable in verification or in an
   audit follow-up. "Scroll to bottom of conversation" is not hover-gated
   at all. If a future audit lists any of these, treat it as a false
   positive; any real change belongs upstream, not as a local snapshot
   deviation.
6. The watchdog hook (step 3 in "Code Space watchdog hook" below) automatically
   keeps the artifact's icon in sync with the repo's `icon.webp`. The sidebar
   icon comes from `~/workspace/ts-spaces/<slug>/icon.webp` (checked by
   content, max 8 MiB; WebP/PNG draw uncropped, JPEG crops to a circle). The
   runtime owns this file on builder-created artifacts and restores its
   generated copy before/after each build — the watchdog detects the mismatch
   within 15 seconds and copies the repo's icon over. Reload the app to see
   it (the daemon doesn't watch `ts-spaces/` for changes).

If an artifact action or build fails, report the exact step and retain all
state. Do not say "published" until the builder confirms a successful submit.

## 3. Operate the user's Muse assistant alongside Code Space agents

The user's Muse assistant is **not** a Code Space agent. The watchdog worker
reads its own live assistant name and avatar (plus the user's own name
`user_name` that the assistant uses to refer to the user), preserves the color
already saved on the pilot, and synchronizes the complete identity through
`setAssistantIdentity({name, color, avatar_data_url, user_name})`, then uses
artifact actions `listAgents`, `sendAgentMessage` and `readMuseMessages` (with
the returned `latest` sequence as the next `since`). During installation or
update verification, call `setAssistantIdentity({name, color, avatar_data_url,
user_name})` immediately so the user's name is populated on the Welcome Card
without waiting for a later background poll. Do not impersonate an agent or send
through a shell fallback; Code Space agents use their required
`mcp__code_space__send_message` tool. `Muse` and `Jolly` are reserved routing
aliases for the assistant. Names shown in the UI may be capitalized without
changing their canonical routing values.

### Session summaries and assistant avatar

The API uses **agent/session**; companion/task/conversation are UI terms.
Use the exact action names with `artifact.invoke_action`:

- `listSessions({limit?})` and `getSession({id, event_limit?})` discover
  sessions and read the conversation. `title` is the assigned agent's name.
- `setSessionSummary({id, summary})` sets the session's single short label
  (up to 240 characters after whitespace normalization), grounded in the
  transcript. `null` or blank clears it. The UI's Rename task edits this same
  field, so a later Muse update replaces a manual edit and vice versa.
  Reads return `session_summary`; without one the UI uses the initial prompt.
  This does not change activity, turn status, or unread markers. The legacy
  run-result `summary` is separate.
- `assignAgent({id, agent_id})` assigns an available fixed-roster agent to an
  idle session while keeping its history, summary, workspace, and project.
- `createSession({session_id, title?, prompt, workspaceRoot, project_id?})`
  starts a fixed-roster agent by canonical name (`title`); omission chooses
  the first free agent. The server applies model/effort. `continueSession`
  and `sendInput` also use the assigned configuration, without overrides.
- `listAgents()` is the messaging directory. `sendAgentMessage({to, text})`
  addresses an agent by **name**, not the app session ID. Read replies with
  `readMuseMessages({since})` and use its returned `latest` for the next read.
- `getAssistantIdentity()` returns `name`, `color`, nullable
  `avatar_data_url`, and nullable `user_name` alongside `ok/error`.
  `setAssistantIdentity({name?, color?, avatar_data_url?, user_name?})`
  configures Muse's own identity and the user's name. Omission keeps
  the current values; `null` clears the avatar or the user name. The
  assistant provides `user_name` (the user's own name) through this same
  call when it knows it; until then it reads back as `null`. Supply a static PNG/JPEG/WebP data
  URL, no larger than 256 KiB or 512px per side. It persists with the pilot's
  identity, and incoming Muse messages show it beside the text. The Muse
  logo is the fallback. Do not copy image bytes into messages or summaries.

Agent names, model/effort, SOUL, ratings and animations come from the fixed
roster. Do not generate or assign per-session artwork. The former
`setAgentSummary`, `renameSession`, `setAgentPreferences`, `setAgentIcons`,
`getAgentIcons`, and `assignCompanion` actions have been removed.

**Existing scheduled assistant job.** Update the existing job's instructions
so each run reads `<repo>/hooks/code-space-assistant-job.md` and performs one pass
for its configured artifact. Preserve its current schedule and inbox cursor.
That prompt requires all three duties: complete identity sync **including the
avatar**, inbox processing with `readMuseMessages`, and missing summaries with
`setSessionSummary`. The worker checks its own live identity on every invocation,
even when it woke for messages or summaries with no identity issue. Setting only
the assistant name/color is not a complete sync when its live identity has an
avatar. An unavailable image must be reported as incomplete while preserving
the current avatar.

Inspect the actual saved job prompt in Muse after updating it; changing this
repository does not update an already registered cron job or hook. Do not
create a duplicate job. During configuration verification, check identity
readback and action compatibility without sending messages or overwriting
existing summaries.

**Code Space watchdog hook.** Copy `<repo>/hooks/code-space-watchdog.sh` and
`<repo>/hooks/code-space-watchdog-state.py` together to `~/hooks/scripts/`, make
the shell script executable, and update the existing `hooks.add` hook
with ID `code-space-watchdog` and `poll_interval_secs: 15`. The worker handles
infrastructure health issues and `sessions_needing_summary` by reading each
session through `getSession` and setting a concise `setSessionSummary`.
Use the shared job prompt for that worker too. The shell hook now checks
saved identity drift and incoming messages through read-only pilot routes,
independently of summary discovery. Set `MUSE_CODE_SPACE_ARTIFACT_SLUG` to this
artifact's slug. No profile JSON file is required: the worker is the default
identity source and must never ask the user to supply or maintain one. Existing
installs can retain `MUSE_CODE_SPACE_ASSISTANT_PROFILE` as an optional override;
when configured, its original file-based behavior remains unchanged. The modes,
configuration, and worker acknowledgement commands are in `<repo>/hooks/README.md`.
The poller cannot see live worker-side changes while idle. A worker that finds
live drift during other work can claim a lease with `inspect --worker-identity`,
then re-confirm drift before using it. The shell poller never passes that flag.
An unavailable avatar source stays incomplete without blocking other work;
an explicitly absent live avatar is synchronized as `avatar_data_url: null`.
Only the worker advances handled-message cursors or acknowledges complete
name/color/avatar synchronization. There is no per-agent icon assignment work.
Keep one inbox consumer; do not add a second cron job for these new checks.
Test with `hooks.dry_run`, then
`hooks.enable`. An absent summary is normal; no summary is generated by the
app itself. Keep all metadata writes in artifact actions.

### Day-to-day verification and recovery

- In Code Space, use the hamburger menu's **Debug → Show relay log** to see
  safe model-connection statuses, duration and failure stage without shell
  access. If it shows a proxy, credential or upstream error, investigate
  that stage; neither a reachable relay nor `/health` proves a model call
  succeeds. You can also check `GET /health`, systemd and logs if you have
  VM access. A new agent showing **Connecting…** retains its first prompt;
  do not create duplicates to work around it.
- New agent workspaces default to `~/workspace/code/<12-hex-token>`, separate
  from the Hatch artifact's `~/workspace/ts-spaces/` source. Existing agents
  keep their saved paths; custom workspaces remain allowed.
- Existing agent workspaces and transcripts persist across pilot/app restart.
  Never wipe `~/workspace/muse-code-space-pilot/state`, `.dev/`, or the
  artifact DB to "fix" a blank list. Distinguish a fresh app DB from missing
  pilot state.
- Archived sessions remain in Past and can be restored; deletion is explicit
  and permanent. Do not automatically delete old sessions or orphan state.
- Use app actions for metadata and messages; install new pilot source with
  `pilot/install.sh` and publish app changes via the builder separately.
- If an image is rejected, inspect its format, dimensions, static format and byte size; retry only the metadata action, not the
  agent's turn.
