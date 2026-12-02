# Using Muse Code Space as a Pi Extension

The extension in `extensions/muse-code-space/` lets any regular `pi` coding-agent
session act as the live **Muse Assistant** for a host while serving the
**Muse Code Space** web interface directly from that host.

## Installation

Install directly from GitHub using Pi's package manager:

```bash
pi install git:github.com/dreveman/muse-code-space
```

Or install from a local checkout:

```bash
pi install .
```

Or load for a single session without adding to settings:

```bash
pi -e .
```

## What It Does

1. **Starts the Pilot & Web UI on demand (`/code-space start`):**
   - Stays idle on `session_start` by default so the extension can remain
     installed globally without spawning background processes until you want it.
   - Running `/code-space start` starts the Pi pilot and standalone web
     server, then prints the authenticated URL. Pi is both the assistant
     and the companion harness, with a separate worker process per companion.
     Use a current Pi with RPC and MCP support, at least one configured
     provider, and Bun plus the root app dependencies for the web server.
   - For an existing install, run `/code-space restart`. The Pi pilot uses
     fresh state and the extension opens `app-pi.db`; old Muse sessions and
     transcripts are neither loaded nor deleted.
   - Visiting that URL sets an `HttpOnly` cookie so your desktop or phone
     browser stays authenticated across reloads.
2. **Acts as the Muse Assistant (`@Jolly`):**
   - Registers your user name (`user_name`) and assistant name via
     `setAssistantIdentity`.
   - Polls `readMuseMessages` and brings companion messages or Web UI `@`
     mentions into the Pi session that most recently ran `/code-space start`
     or `/code-space restart`. Other Pi sessions (including `/code-space status`)
     do not claim the inbox. Run `/code-space start` in a new Pi session to
     move the assistant there without restarting the web service.
   - Automatically generates concise task summaries for newly started companion
     conversations.
3. **Registers `muse_code_space_*` Tools in Pi:**
   - `muse_code_space_status`
   - `muse_code_space_list_tasks`
   - `muse_code_space_read_task`
   - `muse_code_space_send_message`
   - `muse_code_space_start_task`
   - `muse_code_space_update_task`
   - `muse_code_space_set_identity`

## Environment Variables

| Variable | Default | Description |
| --- | --- | --- |
| `MUSE_CODE_SPACE_PORT` | `4173` | Port for the web interface |
| `MUSE_CODE_SPACE_HOST` | `::` | Bind address for the web server |
| `MUSE_CODE_SPACE_PUBLIC_HOST` | `os.hostname()` | Hostname used in printed Web UI URLs |
| `MUSE_CODE_SPACE_TLS_PEM` | *(unset)* | Optional combined cert+key PEM path for HTTPS |
| `MUSE_CODE_SPACE_TLS_CERT` / `MUSE_CODE_SPACE_TLS_KEY` | *(unset)* | Optional separate TLS certificate and key paths |
| `MUSE_CODE_SPACE_WEB_TOKEN` | *(auto-generated)* | Secret token required to access the Web UI |
| `MUSE_CODE_SPACE_ASSISTANT_NAME` | `Jolly` | Assistant name shown in `@` mentions |
| `MUSE_CODE_SPACE_ASSISTANT_COLOR` | `#d0e4fc` | Assistant `#rrggbb` theme color |
| `MUSE_CODE_SPACE_ASSISTANT_AVATAR` | *(unset)* | Path to `.png`/`.jpg`/`.webp` avatar image |
| `MUSE_CODE_SPACE_ASSISTANT_PROFILE` | *(unset)* | Optional JSON file with `{name, color, avatar_path, user_name}` |
| `MUSE_CODE_SPACE_USER_NAME` | `$USER` | User name shown in the Welcome Card greeting |
| `MUSE_CODE_SPACE_AUTO_START` | `false` | Set `true` to auto-start pilot/web on `session_start` |

## Passing Environment Variables to the Pilot and Pi

The pilot passes its environment to companion Pi processes. Use Pi’s normal
model configuration and provider authentication. `MUSE_CODE_SPACE_PI_BIN`
selects a specific executable; otherwise the pilot uses `pi` on PATH. You can
supply overrides in three ways:

1. **Inline via `/code-space start` or `/code-space env` (persisted across sessions):**
   ```text
   /code-space start MUSE_CODE_SPACE_PI_BIN=/path/to/pi
   ```
   or:
   ```text
   /code-space env MUSE_CODE_SPACE_PI_BIN=/path/to/pi
   /code-space restart
   ```
   These are saved to `~/.local/share/muse-code-space/pilot.env` (use
   `/code-space env KEY=` to remove a key).
2. **Via `~/.config/muse-code-space/env` or `~/.local/share/muse-code-space/pilot.env`:**
   Add `KEY=VALUE` lines to either file; the extension loads both before
   spawning `pilot/pilot.mjs` and automatically syncs the pilot's `/models`
   catalog into the Web UI.
3. **Via the shell environment before starting `pi`:**
   `pilot/pilot.mjs` inherits `process.env` from the `pi` process.
