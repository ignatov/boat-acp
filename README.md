# boat-acp

An [Agent Client Protocol (ACP)](https://agentclientprotocol.com/) bridge for [Boat](https://boat.dev) cloud sandboxes.

Run coding agents (`Claude Code`, `Codex`, `pi`, `OpenCode`, `Prime Agent`, `Kimi Code`, `Mistral Vibe`, `Antigravity`) inside persistent cloud VMs on Boat while streaming replies and tool calls directly into **JetBrains Air** (or any ACP-compatible client).

## Features

- **Fire-and-forget cloud execution:** the coding agent runs inside the Boat VM, not on your laptop. Closing Air or sleeping your machine leaves the sandbox working; reopening the session replays history via `session/load` and re-attaches live if a turn is still running.
- **Live streaming:** streams model text deltas (`agent_message_chunk`) and tool calls/results (`tool_call` / `tool_call_update`) over ACP.
- **Native linked pickers in Air:** switch **Agent** (`Claude Code`, `Codex`, `pi`, `OpenCode`, `Prime Agent`, `Kimi Code`, `Mistral Vibe`, `Antigravity`), **Model** (dynamically filtered for the selected agent, with `✓` on connected credentials), **Reasoning** effort, **Machine Size** (`small` / `default` / `large` / `xlarge`), and **Snapshot** mid-session while keeping conversation memory.
- **Lazy provisioning & auto-resume:** opening a session costs nothing; the VM boots on the first prompt and resumes automatically if it was stopped/archived.
- **Steering & cancellation:** sending a message while a turn is running steers the active turn (`boat steer`); clicking Stop cancels only that conversation (`boat interrupt`).
- **Automatic recovery across all harnesses:**
  - If an inner harness process dies after idle (e.g. `ACP connection closed` or a broken session), `boat-acp` resets the conversation and retries automatically in the **same sandbox** (keeping all files on disk).
  - If the sandbox becomes `degraded` / unreachable, `boat-acp` runs `recover()` and retries.
  - If a sandbox was deleted or its snapshot expired (`404` / `snapshot_data_expired`), `boat-acp` provisions a fresh one automatically.

## Prerequisites

1. **Node.js 22+**
2. **Boat CLI logged in** (`boat login`), or a `BOAT_API_KEY` environment variable.
   - `boat-acp` automatically reads your existing `boat` CLI session config (`~/Library/Application Support/ascii/boat/config.json` on macOS, `~/.config/ascii/boat/config.json` on Linux).
3. At least one AI provider configured on [Boat Dashboard → Agents](https://boat.dev/dashboard?tab=agents) (for agent prompts; `/exec` works even without an AI provider).

## Install

```bash
git clone https://github.com/ignatov/boat-acp.git
cd boat-acp
npm install
```

## Configure in JetBrains Air

Add an entry to `~/.jetbrains/acp.json`:

```json
{
  "agent_servers": {
    "Boat Cloud": {
      "command": "node",
      "args": ["/path/to/boat-acp/src/index.mjs"],
      "env": {
        "BOAT_SNAPSHOT": "none",
        "BOAT_TYPE": "large"
      }
    }
  }
}
```

Restart JetBrains Air and pick **Boat Cloud** when creating a new session.

## Slash Commands

Available directly inside the chat:

| Command | Description |
| --- | --- |
| `/agent <id> [model]` | Switch coding agent harness (and optional model) mid-conversation while preserving thread memory |
| `/status` | Show attached sandbox ID, active agent, state, size, conversation ID, SSH command, and cost |
| `/exec <cmd>` | Run a shell command in the cloud sandbox with live-streamed output |
| `/new` | Start a fresh agent conversation in the same sandbox (keeps files on disk) |
| `/attach <bx_id>` | Attach the current chat to an existing Boat sandbox (replays history & streams live) |
| `/stop` | Stop and snapshot the current sandbox |
| `/recover` | Recover an unresponsive sandbox (restarts agent/machine, keeps disk) |
| `/snapshot <name>` | Save the current sandbox as a named Boat snapshot |
| `/list` | List active Boat sandboxes |

## Environment Variables

| Variable | Default | Description |
| --- | --- | --- |
| `BOAT_API_KEY` | from `boat` CLI config | Boat API bearer token (`boat_...`) |
| `BOAT_API_URL` | `https://boat.dev` | Boat API base URL |
| `BOAT_ORG` | from `boat` CLI config | Organization billing scope |
| `BOAT_SNAPSHOT` | `none` | Default saved snapshot to boot new sandboxes from |
| `BOAT_TYPE` | `large` | Default VM size (`small`, `default`, `large`, `xlarge`) |
| `BOAT_PROVIDER` / `BOAT_MODEL` | `default` | Default harness and model (or `BOAT_MODEL_CHOICE=provider/model`) |
| `BOAT_REASONING_EFFORT` | `default` | Default reasoning effort (`low`, `medium`, `high`, `xhigh`, `max`) |
| `BOAT_TTL` | `3600` | Auto-stop TTL in seconds |
| `BOAT_ENVIRONMENT` | account default | Named Boat environment to attach to new sandboxes |
| `BOAT_ACP_STATE_FILE` | `~/.boat-acp/sessions.json` | Local session-to-sandbox mapping file |

## Development & Tests

```bash
npm test
```

To also run the live smoke test against your Boat account:

```bash
BOAT_LIVE_TEST=1 npm test
```

## License

Apache-2.0 — see [LICENSE](LICENSE).
