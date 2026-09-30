# Prime Agent (ACP) for bb

Run bb threads on [Prime Agent](https://github.com/PrimeIntellect-ai/prime-agent) (by Prime Intellect) through its native Agent Client Protocol (ACP) server.

## Features

- **Native ACP Provider:** Registers provider `acp-prime-agent` in bb IDE with official branding and theme support.
- **Explicit Installation:** the plugin never installs Prime Agent implicitly, and the first run downloads nothing. You install the binary once with `bb prime-agent install --yes`, which downloads and runs Prime Intellect's official installer script.
- **Model Catalog & Reasoning:** Dynamic model discovery (`prime-agent model list`), reasoning levels (`--thinking`), and model routing across OpenCode Zen, OpenRouter, and custom providers.
- **Prime Agent surfaces in bb:** RLM subagents render as delegation items (name, model, live token count); goals, harness refinements, compaction, and agent-to-agent messages surface as thread state and timeline items via the plugin's ACP dialect (see `dialect/prime-agent-dialect.js`). Autonomous continuation counters and gate failures surface as extension state plus timeline items; a session cwd mismatch is reported as a one-shot warning item.
- **Vendored bridge:** the SDK's `provider-bridge-acp.js` is vendored under `vendor/` with the dialect injected by `scripts/apply-dialect.py`, so rebuilds always carry it. After an SDK bump re-vendor:

  ```bash
  npm install @get-bb/plugin-sdk@<version>
  cp node_modules/@get-bb/plugin-sdk/dist/provider-bridge-acp.js vendor/
  python3 scripts/apply-dialect.py
  python3 scripts/apply-dialect.py --check
  ```

  `--check` exits with an error when the vendored file drifts from a fresh apply, for example when the SDK layout changed and the script's anchors no longer match.
- **CLI Commands:**
  - `bb prime-agent status` prints provider, launcher, and resolved binary status.
  - `bb prime-agent models` lists discovered models and marks the free ones.
  - `bb prime-agent install --yes` downloads and installs the official `prime-agent` binary.

## What the plugin runs

- Selecting the Prime Agent provider launches the locally installed `prime-agent` binary in ACP mode.
- Thread content is processed by Prime Intellect's Prime Agent (the vendor behind
  [app.primeintellect.ai](https://app.primeintellect.ai)); model traffic goes to the
  providers you configure (OpenCode Zen, OpenRouter, or a custom provider).
- The plugin itself makes no network calls from its own code. The only download is
  the explicit `bb prime-agent install --yes` command, which fetches
  <https://app.primeintellect.ai/prime-agent/install.sh> and runs it in a minimal
  environment (PATH and HOME only; the script receives no daemon secrets).

## Installation

### From a release tag

```bash
bb plugin install git:https://github.com/rawizhere/bb-plugin-prime-agent-acp.git@^0.1.9
```

### From Git

```bash
bb plugin install git:https://github.com/rawizhere/bb-plugin-prime-agent-acp.git
```

### Local Development

```bash
git clone https://github.com/rawizhere/bb-plugin-prime-agent-acp.git
cd bb-plugin-prime-agent-acp
npm install
bb plugin build
bb plugin install . --yes
```

## CLI Usage

```bash
# Check provider status
bb prime-agent status

# Install or update the prime-agent binary (explicit download, requires --yes)
bb prime-agent install --yes

# List available models
bb prime-agent models
```

## Attaching an existing prime-agent session to a bb thread (PRIME-25)

Work in prime-agent (terminal or TUI), then hand the session to a bb thread —
the agent keeps its full in-agent history and bb shows the past conversation
in the thread timeline.

```bash
# Attach to a NEW bb thread (branched copy of the session; any bb project)
bb prime-agent attach --session ~/.prime/agent/sessions/<id>.jsonl \
  --project <proj_id> [--title ...] [--prompt "..."]

# Attach to an EXISTING bb thread; applies on the thread's next turn
bb prime-agent attach --session <file-or-id> --thread <thread-id> [--prompt "..."]

# Same-session binding (no branched copy): the thread continues the exact
# session id; requires the thread to run in the session workspace. Stop
# using the session in prime-agent after a load attach.
bb prime-agent attach --session <file-or-id> --thread <thread-id> --mode load
```

Semantics and limits:

- Default mode is `fork`: the thread runs a branched copy (parentSession link)
  of the source session; the prime-agent session itself stays untouched.
- The thread workspace must match the session workspace (`sameCwd`), so for
  new threads the CLI spawns the thread in the session workspace as an
  unmanaged environment. Attaching to an existing bb thread in another
  worktree needs the foreign-cwd fork opt-in (`allowForeignCwd` in
  prime-agent's `session/fork`, sent by the bridge) — it must be present in
  the deployed prime-agent build.
- Inside prime-agent, run `/bb-attach` (installed to
  `~/.prime/agent/extensions/bb-attach.ts`) — it wraps this CLI with the
  current session file.
- `bb prime-agent install --yes` also installs that extension file when it is
  missing (an already-present file is never overwritten); marketplace
  installs ship only `dist/`, so copy `prime-agent-extension/bb-attach.ts`
  manually there.
- The pending attach lives in `<bb-data>/plugins/prime-agent-acp/bridge-data/
  pending-attach.json` for a limited time (10 min keyed, 90 s unkeyed) and is
  consumed by the first matching thread start/resume.


## Troubleshooting

### `403 Key limit exceeded` (OpenRouter)

This error comes from OpenRouter, not the plugin: your OpenRouter key hit its total usage limit. Replace the key or fund the workspace:

- In `~/.prime/agent/auth.json`, set the `openrouter.key` field to the new key, or
- set `OPENROUTER_API_KEY` in the environment bb starts from, or
- run `prime-agent` on this machine and add an OpenRouter key with `/login`.

### `No API key found for openrouter` (right after a `403`)

The key usually is still in `~/.prime/agent/auth.json`, but Prime Agent marks that exact key as stale in a long-running daemon after an auth failure, so later turns report it as missing. Fixes:

- Replace the key with a different value (the stale mark is tied to the old value, so a new value clears it immediately), or
- start a fresh bb thread (a fresh daemon has no stale mark), or
- pick a free non-OpenRouter model like `opencode/hy3-free` in the bb model picker.



Check current credential state in `~/.prime/agent/auth.json`, or by running `prime-agent` directly and using `/login`.
