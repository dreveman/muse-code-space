# Code Space pilot

The pilot exposes the existing localhost HTTP API and starts one Pi RPC
process per active companion. Pi owns model/provider configuration, credentials,
context and session storage. The pilot has no npm dependencies and does not
start Muse or a model credential relay.

## Run or install

- Local standalone app: see [Pi extension setup](PI_EXTENSION.md).
- Pilot alone: run `node pilot/pilot.mjs` with a recent Node.js and `pi` on
  PATH. Set `MUSE_CODE_SPACE_PI_BIN` to select a specific executable. Optional
  overrides: `MUSE_CODE_SPACE_PILOT_PORT` (default 18791),
  `MUSE_CODE_SPACE_PILOT_STATE_DIR`, and `MUSE_CODE_SPACE_WORKSPACES`.
- Muse VM deployment: follow [the VM installation guide](INSTALL_GUIDE_FOR_MUSE_ASSISTENT.md).
  `pilot/install.sh [--runtime=DIR] [--no-enable] [--no-cron]` deploys the
  pilot in `--vm` mode; install Pi from upstream (pi.dev) first. Optional
  host-local runtime overrides belong in `pi.env` (mode 0600). Do not use
  the systemd installer for a local extension test. The Pi pilot does not
  stop or remove a previously installed Muse relay.
- `--vm` (or `MUSE_CODE_SPACE_VM_MODE=1` for a standalone test) only lists
  models whose provider ID, exact base URL, and API match the VM allowlist
  and for which Secure Vault issuance can be verified. Without the policy
  or eligible credentials, the pilot is healthy with an empty `/models`
  response. App starts are rejected before allocating a workspace. Existing
  companion turns recheck model eligibility before inference.
- VM credential transport: `pilot/fetch_pi_vm_credential.py` prints a
  Secure Vault surrogate for one `custom.*` credential. The managed
  `models.json` references it as the provider's
  `apiKey: "!python3 …/fetch_pi_vm_credential.py custom.<name>"`, so Pi
  fetches the surrogate at request time; nothing secret is stored in Pi
  configuration. `check_pi_vm_credential.py` is the exit-code-only
  issuance check. The install guide's provider table lists every route
  this supports (OpenAI, Anthropic, Google's OpenAI-compatible endpoint,
  and the other allowlisted-API providers) and the ones it cannot
  (Bedrock/Vertex/Azure IAM, OAuth account providers, `api.meta.ai`).

## Sessions and models

- `GET /models` reads Pi's available models and returns provider-qualified
  IDs, so identical model IDs from different providers remain distinct. The
  built-in personas leave the model to Pi; a custom companion can pin a listed model.
- Pi state lives under `<state>/pi-v1/`. It is separate from old Muse
  state, which is neither loaded nor deleted. Active workers open the Pi
  session by stable ID and workspace. After a restart, the pilot restores
  event cursors at boot and opens Pi sessions lazily on the next turn.
- Polling and SSE expose sequenced transcript events. Prompt admission is
  separate from completion; `agent_settled` closes a turn after retries and
  compaction. Interrupts use Pi's abort. In-flight work is not automatically
  replayed on restart. Code Space provides its messaging and optional GitHub
  tools through a session-scoped Pi MCP registration.
- The companion extension supplies `AskUserQuestion` independently of global
  Pi packages. One call can ask multiple questions, give options with
  descriptions and text previews, constrain multi-select, or accept free
  text. Code Space shows the existing question card and records the answers
  in the transcript. Skipping does not imply consent.
- Confirmed Pi writes appear in Owned files. The transcript shows the
  submitted body when small enough to retain, and fetches applied edit
  patches from the tool result on demand. Text reads retain source line
  numbers; complete skill reads have a Markdown view. Recognized Pi `grep`
  results use the search view when that tool is available.
- The companion's `write_todos` tool adds a checklist snapshot to the
  transcript. It does not launch or track subagents.
- Companions launch with Pi's `codemode` tool enabled by default (`--tools +codemode`,
  plus `-e builtin:codemode` in VM mode). Nested tool and classifier model
  calls made inside a `codemode` script are folded into the parent `codemode`
  transcript entry rather than duplicated as top-level tool rows. On a Muse
  VM, `models.classify()` and `models.generateImages()` only see providers
  keyed to Pi's built-in provider IDs (`openai`, `openrouter`, `typesafe`);
  adding minimal `apiKey` entries for those owner-connected credentials in
  the managed `models.json` unlocks them for `codemode` while keeping chat
  models restricted to `vm-*` policy entries (see
  [the VM installation guide](INSTALL_GUIDE_FOR_MUSE_ASSISTENT.md#optional-decision-classifier-and-image-models-for-codemode)).
- A file tab reads the current workspace file, not historical tool output.
  Both file reads and paginated tool output stay scoped to their session.

## Repo picker (clone before the first turn)

The composer's repo row (above a new companion's first prompt) offers the
repos the broker credential can see via `GET /repos` (user/PAT repos from
`/user/repos`, GitHub App installs from `/installation/repositories`), plus
a pasted `owner/repo` or github.com URL. The pick rides `POST /sessions` as
`repo`; the pilot clones it into the companion's fresh workspace
(`pilot/repoSetup.mjs`) before starting the session, through the broker
gitconfig when GitHub is provisioned and plain https otherwise. No pick
keeps the blank generated workspace. A retry that finds the same repo
already cloned reuses it; any other content in the workspace is refused.
The app stores the slug on the session (`sessions.repo_slug`, migration
0025) so queued first-prompt retries clone the same repo.

### Commit author (global + per-checkout)

Sessions commit with a configured author, in three layers (standard git
precedence applies — repo-local beats global):

1. **Global**: the broker setup script optionally prompts for an author
   name/email and writes `git-identity.json` in the pilot runtime dir.
   The pilot merges it into the generated session gitconfig's `[user]`
   section at startup and on change (`GET`/`POST /git-identity` on the
   pilot, `getGitIdentity`/`setGitIdentity` actions). Adjust it by
   re-running setup, editing that JSON, saving from the composer's repo
   picker ("Save as global author"), or `git config --global` in a
   session terminal — the installer preserves a hand-set `[user]` when
   regenerating the gitconfig, and the identity file, when present,
   wins over it.
2. **Per checkout**: the conversation's repo dropdown (manage menu)
   shows a single **Author** row below Workspace and Remote. Editing it
   (`setSessionGitAuthor`) stores the pair on the session (migration
   0027) and the pilot's `POST /sessions/:id/git-author` writes it as
   repo-local `user.name` / `user.email` in the checkout (clearing both
   inputs unsets it and reverts to the global author), so it applies to agent commits and
   terminals in that checkout only. The create-time `gitAuthor` field
   on `POST /sessions` remains for API callers; the repo select dialog
   intentionally has no author fields.
3. The effective author rides the `session_started` meta as `gitAuthor`.

Commits are always local `git commit` — the GitHub tools never create
commits through the API (`github_create_pr` requires an already-pushed
branch).

## Prompt attachments

Use the composer’s **Attach files** picker to send documents, archives, source
files or other attachments with a prompt, or send attachments without any text.
The limit is 8 files, 10 MiB per file, and 16 MiB total per prompt. PNG, JPEG,
GIF and WebP keep the existing image preview and native Pi image input. Other
files are saved byte-for-byte in the companion’s workspace under
`.code-space/prompt-attachments/`. The companion gets their workspace-relative
paths in the prompt and can open them with its file tools or shell. This does
not imply built-in extraction for every format. The transcript shows filenames,
and the staged files remain with the workspace rather than being committed to Git.

## Supervision

Manage a systemd installation through systemctl; otherwise use the Pi
extension or a foreground pilot. Run one supervisor per port. The optional
GitHub broker is independent of Pi provider credentials.

## GitHub broker

`pilot/github_broker.py` (stdlib-only, port `MUSE_CODE_SPACE_GITHUB_BROKER_PORT`,
default 443 on loopback) gives spawned sessions GitHub access without any real
credential in the session, mirroring the relay pattern. Sessions reach it two
ways, both wired only into spawned-session environments by the pilot
(`GIT_CONFIG_GLOBAL`, `GH_CONFIG_DIR`, `GIT_TERMINAL_PROMPT=0`, `SSL_CERT_FILE`
in `museServeEnv` / terminal extras, only when install generated the files):

- **git:** the generated `$RUNTIME/gitconfig` rewrites `https://github.com/`
  to the broker (with broker-scoped `sslCAInfo` and a sentinel credential
  helper). The host's `~/.gitconfig` is never touched.
- **`gh`:** the generated `$RUNTIME/gh-config` sets `api_host` to the broker
  with a sentinel token. `gh` forces https for `api_host`, so the broker
  serves TLS with the install-generated loopback cert; sessions trust it via
  the generated CA bundle (system roots + broker cert). The broker listens
  on 443 by default because some `gh` commands (`gh pr create`) reject an
  `api_host` containing a port; an unprivileged `MUSE_CODE_SPACE_GITHUB_BROKER_PORT`
  override still works for git and `gh api`, with that one caveat.

The broker strips incoming `Authorization` and attaches its own credential
per request (Basic `x-access-token:` for git paths, Bearer for API paths),
forwards only to `github.com` / `api.github.com`, streams bodies in chunks,
and keeps relay-style bounded diagnostics. Credential backing is selected
by the host-local `~/.config/muse-code-space-pilot/github-broker.json`
(chmod 600): on this platform, a `dynamic_credentials` surrogate from the
custom Secure Vault entry `custom.github-broker` (Secure Vault has no
read-back, so the config holds only the entry name, never a secret;
surrogates attach as Bearer on every surface, since the egress exchange
only rewrites Bearer placements; note GitHub rejects Bearer for git
transport, so surrogate mode covers `gh`/API only and the broker refuses
git paths in that mode with an explicit message). GitHub App (RS256 JWT via the `openssl`
CLI, in-memory installation-token cache) and fine-grained PAT file modes
remain for hosts where an operator can write that file securely out of
band. Pilot `/health`
reports `github_broker` beside `relay` (informational; never flips `ok`),
and the watchdog recovers the broker unit like the other two. With the
broker down, git/gh fail fast against loopback — the sentinel is never sent
to real GitHub. Verify with `python3 -m unittest pilot/test_github_broker.py`.
