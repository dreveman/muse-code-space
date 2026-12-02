# Muse Code Space

Code Space is a web interface for coding companions powered by the Pi harness.
Run tasks in parallel, keep their workspaces and conversations separate, and
choose from the models and providers configured in Pi. The optional Pi
assistant can coordinate companions and receive their messages.

## What you can do

- **Keep multiple agents in view.** See who's working, blocked, or done.
  Organize by project and set old agents aside without losing their history.
- **Hear when you're needed.** Your Muse assistant can notify you when a coding
  agent needs your personal attention to proceed. Step in for a question,
  decision, or blocker without watching every agent's output.
- **Coordinate instead of copy-pasting.** Ask Muse to direct work or message
  another agent with `@name`; agents exchange updates while you stay in charge.
- **Understand work at a glance.** Follow live transcripts, tool calls,
  searches, and diffs. Summaries and animal avatars help you recognize agents;
  raw output remains available when you need to investigate.
- **Stay close to the code.** Open an agent's terminal and written files beside
  the conversation. Inspect, copy, or download a file without interrupting it.
- **Pick up where you left off.** Continue conversations after a break or
  restart; each agent keeps its workspace, transcript, model and effort.
- **Work from desktop or phone.** Resizable panes fit a transcript and terminal
  side by side on desktop; smaller screens keep each view focused.

## Run locally with Pi

From this checkout, run `pi -e .`, then enter `/code-space start` in Pi and
open the URL it prints. Choose a companion and send a prompt. Built-in
companions use Pi’s configured default. Custom companions can pin a model.

This version starts fresh: it does not import or resume Muse sessions. It
uses a separate local database and does not delete old transcripts or workspaces.

See [Pi extension setup](docs/PI_EXTENSION.md) for prerequisites and configuration.

## More information

- [Pi extension setup](docs/PI_EXTENSION.md)
- [Muse VM installation and model credential setup](docs/INSTALL_GUIDE_FOR_MUSE_ASSISTENT.md)
- [Local development](docs/LOCAL_DEVELOPMENT.md)
- [Pilot and restart recovery](docs/PILOT.md)
- [Live testing](docs/LIVE_TESTING.md)
- [Publishing changes](docs/PUBLISHING.md)
