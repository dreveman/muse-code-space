# Install Pi-backed Code Space on a Muse VM

The Muse assistant can still coordinate Code Space, but companion execution
now uses **Pi**. The pilot uses VM mode and does not install the Muse Code
CLI, Muse SDK, or old model credential relay. An installation can be healthy
with **zero** models: every companion stays unavailable until an eligible
provider and its Secure Vault credential are set up.

## 0. Install Pi from upstream

1. Download and install Pi from its upstream location — the Pi project
   (earendil-works/pi) at pi.dev. The official installer pins all
   dependencies and installs a managed Pi under `~/.pi/agent`:

   ```bash
   curl -fsSL https://pi.dev/install.sh | sh
   ```

   Pi requires Node.js 22.19 or newer (the installer can install Node if
   it is missing). Alternatively, with a suitable Node already present,
   install the same upstream package from npm (transitive dependencies
   are not pinned with this route):

   ```bash
   npm install -g --ignore-scripts @earendil-works/pi-coding-agent
   ```

   The build must have RPC support, including `get_available_models` and
   `agent_settled`, and the built-in MCP extension — the upstream release
   ships both. Update later with `pi update`. Install from upstream rather
   than an unofficial mirror or proxy.
2. The managed install's binary is `~/.pi/agent/bin/pi`, which is not on
   the pilot service user's PATH by default — set
   `MUSE_CODE_SPACE_PI_BIN` to its absolute path when running
   `pilot/install.sh`. Check `pi --version` and that Node.js 20+,
   Python 3, curl, and git are installed. Use the correct service
   account and HOME for this VM; do not copy another user's Pi profile
   or credentials onto it.
3. Use the same reviewed checkout revision on the builder and pilot hosts.
   Run only on the intended VM, with permission to install its systemd units:

   ```bash
   cd ~/workspace/github/dreveman/muse-code-space
   MUSE_CODE_SPACE_PI_BIN=~/.pi/agent/bin/pi pilot/install.sh
   ```

   The installer launches Pi pilot VM mode. With `--no-enable` use
   `node pilot.mjs --vm` for a manual launch; do not omit `--vm`. On an
   upgrade the installer preserves runtime state. Decommission a legacy
   Muse model relay separately with operator approval; the Pi pilot never
   uses it. There is no automatic migration of Muse sessions.

## 1. Offer provider credentials and connect model routes

The VM pilot starts with an empty model catalog. **At install time, offer
the owner credentials for every provider the installed Pi binary supports
in VM mode** (see the table below) — OpenAI, Anthropic (Claude), Google
(Gemini), and the other listed routes. The owner picks which providers to
connect; each connected provider is a separate Secure Vault credential, a
separate entry in the policy, and a separate provider block in
`models.json`. A provider the owner declines simply stays unavailable —
never connect a credential the owner did not choose, and never reuse the
old `api.meta.ai` route or `custom.meta-model-api` credential; the pilot
rejects that legacy setup. **Do not treat reachability as approval** for
any route not in this table: obtain its exact base URL, protocol, and
authorized authentication setup from the owner first.

VM mode permits only the `anthropic-messages`, `openai-completions`, and
`openai-responses` APIs. The installed Pi binary's provider catalog
(`pi-ai`'s provider data) is the source of truth for what Pi supports;
the routes below are the ones whose API Pi speaks in an allowed form:

| Provider | Policy/`models.json` ID | API | Base URL | Vault credential | Key placement |
| --- | --- | --- | --- | --- | --- |
| OpenAI | `vm-openai` | `openai-responses` | `https://api.openai.com/v1` | `custom.openai` | bearer header |
| Anthropic (Claude) | `vm-anthropic` | `anthropic-messages` | `https://api.anthropic.com` | `custom.anthropic` | `x-api-key` header |
| Google (Gemini, OpenAI-compatible endpoint) | `vm-google` | `openai-completions` | `https://generativelanguage.googleapis.com/v1beta/openai` | `custom.google` | bearer header |
| xAI (Grok) | `vm-xai` | `openai-responses` | `https://api.x.ai/v1` | `custom.xai` | bearer header |
| OpenRouter | `vm-openrouter` | `openai-completions` | `https://openrouter.ai/api/v1` | `custom.openrouter` | bearer header |
| DeepSeek | `vm-deepseek` | `openai-completions` | `https://api.deepseek.com` | `custom.deepseek` | bearer header |
| Groq | `vm-groq` | `openai-completions` | `https://api.groq.com/openai/v1` | `custom.groq` | bearer header |
| Together | `vm-together` | `openai-completions` | `https://api.together.ai/v1` | `custom.together` | bearer header |
| Fireworks | `vm-fireworks` | `openai-completions` | `https://api.fireworks.ai/inference/v1` | `custom.fireworks` | bearer header |
| Cerebras | `vm-cerebras` | `openai-completions` | `https://api.cerebras.ai/v1` | `custom.cerebras` | bearer header |
| Moonshot (Kimi) | `vm-moonshotai` | `openai-completions` | `https://api.moonshot.ai/v1` | `custom.moonshotai` | bearer header |
| MiniMax | `vm-minimax` | `anthropic-messages` | `https://api.minimax.io/anthropic` | `custom.minimax` | `x-api-key` header |
| Mistral (OpenAI-compatible endpoint) | `vm-mistral` | `openai-completions` | `https://api.mistral.ai/v1` | `custom.mistral` | bearer header |
| Hugging Face router | `vm-huggingface` | `openai-completions` | `https://router.huggingface.co/v1` | `custom.huggingface` | bearer header |
| NVIDIA | `vm-nvidia` | `openai-completions` | `https://integrate.api.nvidia.com/v1` | `custom.nvidia` | bearer header |

Notes on the table:

- Google's and Mistral's native Pi APIs (`google-generative-ai`,
  `mistral-conversations`) are **not** in the VM allowlist, so use their
  OpenAI-compatible endpoints as shown. If the allowlist ever grows, the
  native routes become preferable.
- Pi providers that cannot work in VM mode today — Amazon Bedrock, Google
  Vertex, and Azure (cloud IAM or per-resource endpoints and non-allowlisted
  APIs), GitHub Copilot and OpenAI Codex (OAuth account flows, not API
  keys), and Meta (`api.meta.ai` is hard-blocked by the pilot) — stay
  unavailable. Do not improvise transports for them.
- When a future Pi release adds providers, check each one's API in Pi's
  bundled provider data: if it is one of the three allowed APIs and it
  authenticates with a static API key at a fixed HTTPS base URL, add a row
  in the same shape; otherwise leave it unavailable.

For **each** provider the owner chooses:

1. In Secure Vault, have the user connect the custom API credential under
   the `custom.*` name from the table, scoped to the exact API host and
   using the listed key placement. Never ask the user to paste credentials
   in chat. Never write real credentials or `hsurr:` surrogates into Pi
   configuration, source, or logs. Check issuance by exit code only, as
   the pilot user:

   ```bash
   python3 ~/workspace/muse-code-space-pilot/check_pi_vm_credential.py custom.openai
   ```

2. Configure the **dedicated** Pi agent directory (one directory serves
   all providers). In its `models.json`, add the provider block with the
   `vm-` ID, base URL, and API from the table, explicit model IDs, and the
   credential transport: the pilot ships
   `pilot/fetch_pi_vm_credential.py` for exactly this — Pi runs it at
   request time via the `!command` form of `apiKey`, it prints the Vault
   surrogate for that one request, and nothing secret is ever written to
   disk or config:

   ```json
   "apiKey": "!python3 /home/hatch/workspace/muse-code-space-pilot/fetch_pi_vm_credential.py custom.openai"
   ```

   **Copy each model's full metadata from Pi's bundled catalog entry for
   that exact model ID** (`reasoning`, `input`, `contextWindow`,
   `maxTokens`) — a bare `{ "id": ... }` entry leaves Pi with tiny default
   limits and the model loops on truncated replies. Ambient Pi profiles
   and user-installed extensions are not used for VM companions.

   **List the provider's full chat catalog, not just the owner's default
   pick.** The pilot serves exactly what `models.json` lists: a model
   omitted here does not exist for the owner, and the companion model
   picker shows this list verbatim — a provider set up with one model
   offers that one model forever. Take every chat model from Pi's bundled
   catalog for the provider: in the installed Pi,
   `node_modules/@earendil-works/pi-ai/dist/providers/data/<provider>.json`,
   in the section keyed by the API the route uses. For routes reached
   through a provider's OpenAI-compatible endpoint (Google, Mistral),
   take the IDs and metadata from that provider's catalog section even
   though its key names the native API; the provider block's `api` and
   `baseUrl` still come from the table above. Put the owner's chosen
   default **first** — the first entry is the default new companions
   start with. Leave classifier/decision, image, audio, and embedding
   entries out of the chat list (classifier and image models are the
   separate codemode step below). Aggregators with very large catalogs
   (OpenRouter) are the exception: list a curated set the owner actually
   wants. Restricting a provider to a subset is fine when the owner asks
   for it; what must not happen is a one-model list by accident because
   setup stopped at the default.

   **Do not copy a catalog `contextWindow` blindly — check it against
   the companion session's real prompt size first.** Pi caps a turn's
   output at `contextWindow` minus the prompt, so a model whose declared
   window is below the session's fixed preamble gets an output budget of
   only a dozen or so tokens and every turn length-loops with truncated
   tool arguments. Check the current preamble in a pilot session's usage
   records before trusting any figure here (with the pilot's
   `--no-context-files` spawn flag it is ~5K tokens; a Dec 2026 install
   measured ~529K before that flag existed, when Pi still ingested
   ancestor AGENTS.md files — the incident behind this warning). The
   remaining trap: a catalog figure can be a pricing-tier boundary, not
   the served window — Pi 1.8.0 lists 272000 for the whole GPT-5.4–6.2
   non-pro line, but that is where its standard-pricing tier ends
   (`cost.tiers` switch above 272000 input tokens); gpt-6.2-sol served
   529K-token prompts all day at a declared 1050000, matching its
   pro/healthcare siblings. For such a family, declare the sibling-proven
   window (1050000 here). Whatever you declare, verify by running a
   disposable turn on each model before calling the catalog done, and
   warn the owner about any that cannot run.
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
         "id": "vm-openai",
         "api": "openai-responses",
         "baseUrl": "https://api.openai.com/v1",
         "credential": "custom.openai"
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
   appear. Then reload the Space so the client re-syncs its stored model
   catalog from the pilot — the companion picker reads the stored
   catalog, so a stale one-model catalog keeps showing one model even
   after the pilot serves the full list. Run a disposable turn to verify that the authorized route
   accepts the credential and actually serves a model; issuance/catalog
   discovery is not proof of inference. Revoke the test credential and
   confirm new turns are refused rather than falling back to another host.

   Two host gotchas, both already solved on a correctly installed VM —
   check them before debugging a provider that "should" work:

   - **TLS through the egress proxy.** Pi runs on Node, which does not
     read the host's system CA bundle. If the host reaches the internet
     through a TLS-intercepting egress proxy, provider calls fail with
     `SELF_SIGNED_CERT_IN_CHAIN` even though `curl` works. Point Node at
     the same CA bundle the host's own tools use via the pilot's
     host-local override file (loaded by the pilot unit):
     `NODE_EXTRA_CA_CERTS=<host CA bundle>` in
     `~/workspace/muse-code-space-pilot/pi.env` (mode 0600), then restart
     the pilot.
   - **App session status lags the pilot.** A finished turn shows as
     still running in the Space until the session's pilot events are
     synced (the `syncPilotEvents` action). Sync before concluding a
     turn is stuck.

### Optional: decision (classifier) and image models for `codemode`

Companions run with Pi's `codemode` tool enabled by default (including
`-e builtin:codemode` in VM mode). Because Pi's built-in decision
(`models.classify`) and image (`models.generateImages`) catalogs are keyed
to Pi's built-in provider IDs rather than custom `vm-*` aliases, a VM
`models.json` containing only `vm-*` blocks exposes zero classifier or
image models to `codemode`.

For any of the following providers the owner has approved, you may add a
minimal built-in provider entry in the same managed `models.json` using
that provider's approved request-time `apiKey` transport (for example
`!python3 …/fetch_pi_vm_credential.py custom.<name>`). The provider setup
dialog offers these providers alongside the chat routes (Typesafe is
decision-only; OpenAI and OpenRouter are dual — one credential serves both
their chat route and this block). When a setup prompt asks for one whose
credential is not connected yet, have the owner connect it in Secure Vault
first, then add the entry:

| Built-in provider ID | Vault credential | Host | Unlocks in `codemode` |
| --- | --- | --- | --- |
| `openai` | `custom.openai` | `https://api.openai.com/v1` | `openai/gpt-6-luna` (Decisions API) |
| `openrouter` | `custom.openrouter` | `https://openrouter.ai/api/v1` | OpenRouter decision models (`~typesafe/jev-latest`, `typesafe/jev-1.14`, `cloudflare/clef*`, `openai/gpt-6-luna-decisions`, `google/gemini-decision-1`, etc.) and image models |
| `typesafe` *(optional)* | `custom.typesafe` | `https://api.typesafe.ai/v1/` | `typesafe/jev-latest` |

Example additions inside `"providers"` in the managed `models.json` (only
include providers the owner chose to connect):

```json
"openai": {
  "apiKey": "!python3 /home/hatch/workspace/muse-code-space-pilot/fetch_pi_vm_credential.py custom.openai"
},
"openrouter": {
  "apiKey": "!python3 /home/hatch/workspace/muse-code-space-pilot/fetch_pi_vm_credential.py custom.openrouter"
}
```

Adding these entries does **not** weaken the VM chat model gate:
`pi-vm-policy.mjs` still restricts `/models` and chat turns strictly to
`vm-*` entries listed in `pi-model-policy.json`, so built-in chat models
remain hidden and refused while `codemode` can call `models.classify()` and
`models.generateImages()` on those owner-connected credentials. Never add a
built-in provider entry for a credential the owner did not connect.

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

### Optional: connect Google Drive, Docs and Slides

This is user setup, not an installer credential. The user should sign in to
[Google Cloud Console](https://console.cloud.google.com/) and do the following:

1. Create or select a Google Cloud project. Under **APIs & Services → Library**,
   enable **Google Drive API**, **Google Docs API**, and **Google Slides API**.
2. Under **Google Auth Platform**, configure the OAuth consent screen (branding,
   audience and contact information). For an External app, **publish the consent
   screen to Production** under **Audience**. Refresh tokens from an External
   app in **Testing** mode expire after **7 days**, so the user would need to
   reconnect weekly. Google may require additional verification for restricted
   scopes, and Workspace administrators may restrict which apps can connect.
3. Under **Data Access**, add the following OAuth scopes:
   - `https://www.googleapis.com/auth/drive`
   - `https://www.googleapis.com/auth/documents`
   - `https://www.googleapis.com/auth/presentations`

   Full Drive access is intentional: the narrower `drive.file` scope cannot
   find and read the user's existing files. Connect only if you want companions
   to have that read/write access.
4. Under **Clients**, create a **Web application** OAuth client. Add exactly
   `https://github.com/dreveman/muse-code-space` under **Authorized redirect URIs**
   (no trailing slash).
5. From the Code Space **Welcome** page, choose **Connect Google**. Paste the
   client ID and client secret **only** into that dialog — never into chat or
   the repository. Open **Authorize in Google**, approve all three permissions,
   and copy the final URL (or its authorization code) back into the dialog.
   Select **Complete setup**. Keep Code Space open until setup completes.

The pilot stores the client ID, client secret and refresh token in a host-local
`google.json` config at mode `0600`; access tokens are memory-only. Disconnect
from the Welcome page to clear the pilot's credentials. To also revoke the
app's authorization at Google, remove it from the Google Account's third-party
connections. If Google expires or revokes the grant, use **Reconnect Google**.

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
with ID `code-space-watchdog` and `poll_interval_secs: 15`. **Never edit a
file under `~/hooks/scripts/` without re-registering its hook with
`hooks.update` immediately after: a changed script makes every poll fail
admission ("The hook script changed") silently, so the watchdog — health
checks, identity sync, and the icon sync in step 6 — simply stops running
with no error to the user. Verify with `hooks.logs` that polls run clean
after any script change.** The worker handles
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
