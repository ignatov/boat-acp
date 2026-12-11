# boat-acp

An [Agent Client Protocol (ACP)](https://agentclientprotocol.com/) bridge for [Boat](https://boat.dev) cloud sandboxes.

Run coding agents (`Claude Code`, `Codex`, `pi`, `OpenCode`, `Prime Agent`, `Kimi Code`, `Mistral Vibe`, `Antigravity`) inside persistent cloud VMs on Boat while streaming replies, unpacked tool outputs, screenshots, and live cost directly into **JetBrains Air** (or any ACP-compatible client).

## Features

- **Fire-and-forget cloud execution:** the coding agent runs inside the Boat VM, not on your laptop. Closing Air or sleeping your machine leaves the sandbox working; reopening the session replays history via `session/load` and re-attaches live if a turn is still running.
- **Clean live streaming:** streams model text deltas (`agent_message_chunk`), unpacks Boat tool envelopes (`bash_output`, `file_content`, `file_write`) into readable `tool_call` / `tool_call_update` blocks with file `locations`, and supports pasting screenshots (`promptCapabilities.image: true` → uploaded to `~/attachments/`).
- **Native linked pickers in Air:** switch **Agent** (`Claude Code`, `Codex`, `pi`, `OpenCode`, `Prime Agent`, `Kimi Code`, `Mistral Vibe`, `Antigravity`), **Model** (dynamically filtered for the selected agent, with `✓` on connected credentials), **Reasoning** effort, **Machine Size** (`small` / `default` / `large` / `xlarge`), and **Snapshot** mid-session while keeping conversation memory.
- **Discover all cloud sandboxes (`session/list`):** lists both local Air sessions and live Boat sandboxes (including ones started from CLI or GitHub Actions) so you can open and stream any of them directly.
- **Live cost tracking (`usage_update`):** reports combined Boat VM + AI usage cost after each turn.
- **In-dialog onboarding & GitHub repo setup (`/setup`):** on the first turn in a GitHub repo (or via `/setup`), checks connected AI providers and Boat Environment GitHub access. If Boat's GitHub App is installed and the current `owner/repo` is not yet attached, offers a 1-click native permission dialog in Air to attach it automatically (`addEnvironmentRepo`), or shows a direct link to Boat Dashboard.
- **Project-aware git workflow & auto-clone:** detects local repository/branch from `cwd`, automatically clones `origin` (and checks out your local branch) into `~/<repo>` when starting a fresh VM without a snapshot (`BOAT_AUTO_CLONE=1`), shares workspace context on first turn, and provides `/push` and `/pull [apply]` to sync patches between your local checkout and the cloud VM.
- **Lifecycle, fork, rename, archive & auto-stop (`session/fork`, `session/set_title`, `session/archive`, `session/delete`, `BOAT_IDLE_TTL`):**
  - Forking a session in Air (`session/fork` or `/fork`) calls `boat fork` to clone the VM disk **and** conversation memory into a second parallel VM — ideal for trying two approaches side-by-side.
  - Renaming a session in Air (`session/set_title`) synchronously renames the Boat sandbox (`PATCH /sandboxes/{id}`).
  - Archiving a session in Air (`session/archive` or `/archive`) immediately stops & snapshots the Boat VM (zero billing while stopped; disk snapshot kept 14 days). Unarchiving (`session/unarchive`) brings it back and resumes seamlessly on the next prompt.
  - Deleting a session in Air (`session/delete` or `/delete`) permanently deletes the Boat VM and cleans up local state.
  - After every completed turn, `boat-acp` sets a server-side idle auto-stop TTL (`BOAT_IDLE_TTL`, default 15 min) via Boat's API so finished containers automatically stop & snapshot even if Air is closed or your laptop sleeps.
- **Steering, cancellation & automatic recovery across all harnesses:**
  - Sending a message while a turn is running steers it (`boat steer`); Stop cancels only that conversation (`boat interrupt`).
  - If an inner harness dies after idle (e.g. `ACP connection closed`), `boat-acp` resets the conversation and retries automatically in the **same sandbox** (keeping all files on disk).
  - If a sandbox becomes `degraded`/unreachable, `boat-acp` runs `recover()` and retries; if deleted/expired (`404` / `snapshot_data_expired`), it provisions a fresh one automatically.

## Prerequisites

1. **Node.js 22+**
2. **Boat CLI logged in** (`boat login`), or a `BOAT_API_KEY` environment variable.
   - `boat-acp` automatically reads your existing `boat` CLI session config (`~/Library/Application Support/ascii/boat/config.json` on macOS, `~/.config/ascii/boat/config.json` on Linux).
3. At least one AI provider configured on [Boat Dashboard → Agents](https://boat.dev/dashboard?tab=agents) (for agent prompts; `/exec` and `/desktop` work even without an AI provider).

## Configure in JetBrains Air

### Option 1 — Zero-clone via `npx` (recommended)

Add this to `~/.jetbrains/acp.json`:

```json
{
  "agent_servers": {
    "Boat Cloud": {
      "command": "npx",
      "args": ["-y", "github:ignatov/boat-acp"],
      "env": {
        "BOAT_TYPE": "large"
      }
    }
  }
}
```

### Option 2 — Local clone

```bash
git clone https://github.com/ignatov/boat-acp.git
cd boat-acp
npm install
```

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
| `/setup` | Check Boat auth, connected AI providers, and GitHub repo access (offers 1-click repo attach when GitHub App is installed) |
| `/agent <id> [model]` | Switch coding agent harness (and optional model) mid-conversation while preserving thread memory |
| `/status` | Show attached sandbox ID, active agent, local repo, state, size, conversation ID, SSH command, and cost |
| `/exec <cmd>` | Run a shell command in the cloud sandbox with live-streamed output |
| `/desktop` | Get a clickable browser URL to the sandbox's Linux desktop |
| `/push` | Push local uncommitted `git diff HEAD` into the sandbox repository (`~/<repo>`) |
| `/pull [apply]` | Pull git diff from the sandbox repository as a local patch (pass `apply` to run `git apply` locally) |
| `/fork` | Fork the current sandbox (disk + conversation memory) into a second parallel VM |
| `/new` | Start a fresh agent conversation in the same sandbox (keeps files on disk) |
| `/attach <bx_id>` | Attach the current chat to an existing Boat sandbox (replays history & streams live) |
| `/stop` | Stop and snapshot the current sandbox |
| `/archive` | Stop & snapshot the sandbox and archive the session (same as Air's Archive action) |
| `/delete` | Permanently delete the sandbox and remove the session (same as Air's Delete action) |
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
| `BOAT_TTL` | `3600` | Active auto-stop TTL in seconds (extended while turns run) |
| `BOAT_IDLE_TTL` | `900` | Server-side auto-stop TTL in seconds applied after a turn finishes (set `0` to disable shrinking) |
| `BOAT_AUTO_CLONE` | `1` | Auto-clone local git `origin` + branch into `~/<repo>` when creating a fresh VM without a snapshot (set `0` to disable) |
| `BOAT_ENVIRONMENT` | account default | Named Boat environment to attach to new sandboxes |
| `BOAT_SHOW_ALL_MODELS` | `0` | Set to `1` to show all Boat harnesses/models even if their credentials are not connected yet |
| `BOAT_ACP_STATE_FILE` | `~/.boat-acp/sessions.json` | Local session-to-sandbox mapping file |

## Development & Tests

```bash
npm test
```

To also run the live smoke test against your Boat account:

```bash
BOAT_LIVE_TEST=1 npm test
```

### ACP TCK Conformance

`boat-acp` is tested in CI against the official [ACP Test Compatibility Kit (`agentclientprotocol/acp-tck`)](https://github.com/agentclientprotocol/acp-tck) using `test/mock-boat-server.mjs` and achieves `VERDICT: CONFORMANT` (**39/39 MANDATORY**, **9/9 advertised CAPABILITY**, **21/22 ADVISORY**; the sole advisory miss is `ACP-SESSION-004` because local client stdio MCP servers cannot run inside a remote cloud VM).

```bash
MOCK_BOAT_PORT=19878 node test/mock-boat-server.mjs &
uvx --from git+https://github.com/agentclientprotocol/acp-tck acp-tck \
  --agent-env BOAT_API_URL=http://127.0.0.1:19878 \
  --agent-env BOAT_API_KEY=boat_mock \
  -- node src/index.mjs
```

## License

Apache-2.0 — see [LICENSE](LICENSE).
