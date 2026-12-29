# AGENTS.md

Instructions for coding agents (Qoder, Claude Code, Codex, Cursor, Antigravity, and DeepSeek Harness) operating in `dsh-agent-qoder-cloud-agents`.

---

## 1. End-to-End Autonomous Runbook (Clone → Modify → Verify → Install → Start)

Follow these steps in order when asked to set up, customize, upgrade, or launch this project:

### Step 1: Environment & Credential Pre-Flight

```bash
node -v                                   # Must satisfy ^24.22.3 || >=26.13.1
npm install                               # Install workspace & peer dependencies
npm run build                             # Compile TypeScript -> lib/
node ./lib/bin.js doctor --require-pat    # Verify `dsh` CLI and Qoder PAT presence
```

- **Missing or incompatible `dsh` CLI** (exit code 1). Check that `dsh --version` in `PATH` satisfies `engines.dsh` in [package.json](./package.json) (`>=0.3.0-rc.1 <=0.3.0-rc.4 || >=0.4.0-rc.1 <0.5.0-0`). Ask before installing globally unless the user requested a global installation.
- **Missing PAT** (`exit code 2`): **STOP immediately and ask the user** to add `QODER_CLOUD_AGENTS_PAT=pt-<token>` to `~/.dsh/.env` (`chmod 600 ~/.dsh/.env`).
  - Never invent placeholder tokens.
  - Never print, log, or commit secret token values from `~/.dsh/.env` or environment variables.

### Step 2: Scoped Code or Bundle Changes (If Requested)

- Keep changes minimal and scoped to the responsible module (see Section 3).
- When adding or modifying behavior, add or update unit/integration tests in `tests/`.

### Step 3: Mandatory Verification Gate

Every code, config, or documentation change MUST pass all four checks before installation or commit:

```bash
npm run check:naming
npm run typecheck
npm test
npm run build
```

### Step 4: Non-Blocking Install, Restart & Readiness Verification

- **CRITICAL**: **Never run `qoder-harness web` inside an automated agent turn.** `web` runs in the foreground and blocks indefinitely.
- Always use the idempotent background daemon lifecycle commands:

```bash
# Compiles sources, packs tarball into ~/.dsh/plugins/dsh-agent-qoder-cloud-agents.tgz,
# installs into isolated profile `qoder-web`, gracefully restarts any prior `qoder-web`
# daemon, polls http://127.0.0.1:3080 until HTTP ready, and exits 0:
node ./lib/bin.js up --port 3080

# Confirm live PID, URL, and log file path:
node ./lib/bin.js status --port 3080
```

- If port `3080` is occupied by an unrelated non-`dsh` service, `up` exits `1` without killing that foreign process; retry with an explicit free port (for example `--port 3081`) and report the chosen URL.
- Stop the background service with `node ./lib/bin.js down`. If the state file is missing, specify `--port` for a non-default port. A listener alone does not establish ownership. Verify its PID and profile before taking any further action.

---

## 2. Architecture & Non-Negotiable Invariants

1. **Strict Naming Policy (Enforced by `scripts/check-naming.mjs`)**
   - Never use the 3-letter abbreviation formed by the initials of Qoder Cloud Agents (in any letter case, standalone or underscore/hyphen-delimited) anywhere in source files, comments, docs, SVG text, filenames, environment variables, or commit messages.
   - Always write **`Qoder Cloud Agents`**, **`qoder-cloud-agents`**, or **`QODER_CLOUD_AGENTS_`**.
2. **Zero Upstream Fork (`cordis.patch.yml`)**
   - Do not vendor or mutate `@deepseek-ai/*` packages. Use declarative row overrides in [`cordis.patch.yml`](./cordis.patch.yml).
   - Keep `ptc-runtime` and `subagent-fork-in-process` on the host. DSH Web disables host-level compaction, workflow and fork tools and mounts them per preset. Preserve the original preset declarations and native model adapters.
3. **Qoder session and tool policy**
   - The base cloud agent MUST keep `agent_toolset_20260401: { enabled: false }` on a `{"type": "self_hosted"}` environment so zero cloud containers are spawned by default.
   - By default, `qoder-local` sends host tools as `custom` definitions to Qoder (`self_hosted`), while `qoder-chat` enables only Qoder's `WebSearch` and `WebFetch`. Only when the user explicitly triggers Local -> Cloud Handoff (`/handoff cloud` / `☁️ 转云端继续`) does `qoder-local` switch its bound session to a managed `cloud` environment with `agent_toolset_20260401` enabled (`always_allow`) and zero host `custom` tools until `/handoff local` switches back.
   - `qoder-cloud-workspace` (`Qoder 云同步工作区`) mounts a per-user `AgenticStorage` pool (`dsh-workspaces`, `stg_*`) under isolated workspace prefixes (`workspaces/<key>/`) at `/mnt/buckets/workspace` inside cloud sandboxes, coordinates `1 User : M Workspaces : N Sessions` via FIFO write leases + `1.5s` VFS write-back barrier + `31s` warm-sandbox `DirCacheTime` coherence barrier, and performs zero-sandbox `ETag + SHA-256` bidirectional sync (`*.qoder-cloud-conflict`). Explicitly bound cloud workspaces (`_bindings.json`) display teal `☁️` cloud icons, auto-select `qoder-cloud-workspace` on new sessions, and suppress `/handoff cloud`. When the user enables `hostBrowserEnabled` (`🌐 挂载本机浏览器` / `/browser mount on`) and/or `hostComputerUseEnabled` (`🖥️ 挂载电脑操作` / `/cua mount on`), the cloud workspace session sends hybrid `[agent_toolset_20260401 (enabled), ...selectedHostTools]` (`local_browser`, `cua_run_code`) and preloads DSH's `computer-use:dsh-cua` API reference + `computer-use` runtime skill rules so code executes in `/mnt/buckets/workspace` while host browser and desktop Computer Use callbacks execute on the local machine; when disabled (default), `customTools` is `[]` for laptop-closed autonomy.
   - Native DSH presets use the selected DSH adapter without creating Qoder sessions.
   - Session creation MUST follow the 3-step wire contract in [`src/client.ts`](./src/client.ts):
     1. `POST /sessions` with `agent: baseAgentId` and `environment_id` (server rejects `agent_with_overrides` on `POST /sessions`);
     2. `POST /sessions/{id}` with `agent: { model, system, tools }`;
     3. `POST /sessions/{id}/events` with `user.message` (or `user.custom_tool_result`).
4. **Reserved Tool Name Codec (`local__*`)**
   - [`SERVER_RESERVED_BUILTIN_NAMES`](./src/tools-bridge.ts) lists reserved names case-insensitively, including `advisor`, `videogen` and `video_gen`. The codec also escapes the reserved `mcp__` prefix and literal `local__` prefixes to preserve round trips.
   - Always encode outbound custom tool definitions via `encodeWireToolName` (`read` -> `local__read`, `mcp__x` -> `local__mcp__x`) in [`src/tools-bridge.ts`](./src/tools-bridge.ts) and decode inbound `agent.custom_tool_use` names via `decodeWireToolName` in [`src/event-projector.ts`](./src/event-projector.ts).
   - If a tool call references an unknown or unloaded local tool, return `user.custom_tool_result` with `is_error: true` so the cloud session never deadlocks in `requires_action`.

---

## 3. Repository Module Map

| Path | Responsibility |
|---|---|
| `cordis.patch.yml` | Replace the default agent loop, register `qoder-local`, `qoder-cloud-workspace`, and `qoder-chat`, and retain native DSH adapters |
| `src/index.ts` | `QoderCloudAgentLoop` factory, credential discovery, cloud workspace Typert service registration, agent creation and restoration |
| `src/agent.ts`, `src/inbox.ts`, `src/assistant-stream.ts` | `QoderCloudAgent` steps, Local <-> Cloud handoff & Cloud Synchronized Workspace turn orchestration, queued input, streaming, tool execution and cancellation |
| `src/agentic-storage.ts`, `src/cloud-workspace-sync.ts`, `src/cloud-workspace-catalog.ts`, `src/cloud-workspace-skills.ts`, `src/cloud-workspace-remote-spec.ts`, `src/workspace-command.ts` | Zero-sandbox Agentic Storage HTTP client, `ETag + SHA-256` 3-way bidirectional sync, multi-session FIFO write-lease coordinator, zero-sandbox online file explorer/editor (`If-Match` optimistic concurrency + mounted mirror write-through), cloud workspace `AGENTS.md` & global `Skills` bridge, remote cloud workspace browser/creator & prefix binding, Typert RPC spec, and `/workspace` command |
| `src/handoff-workspace.ts`, `src/handoff-state.ts`, `src/handoff-command.ts` | Dirty workspace snapshot packager, Python 3 cloud delta exporter, SHA-256 3-way conflict-safe applier, handoff projection and `/handoff` command |
| `src/preset-routing.ts`, `src/preset-model.ts` | Provider eligibility, model selection and native route restoration |
| `src/model-picker.ts`, `src/web.ts`, `src/credits.ts` | Per-session model filtering, cloud workspace picker modal & `☁️` sidebar/hero icons, Web handoff/sync pills and per-remote-session cumulative Qoder Credits |
| `src/client.ts` | Qoder Cloud Agents SDK adapter (`self_hosted` environment, base agent cache, session create/update/stream/cancel) |
| `src/tools-bridge.ts` | `ctx.tools` -> `custom` tool schema conversion, `local__*` wire name codec, SHA-256 hot-update fingerprint |
| `src/event-projector.ts` | `event_deltas` streaming reconciliation, final event deduplication, `custom_tool_use` & `status_idle` projection |
| `src/managed-content.ts` | Image and file handling for user input and tool results |
| `src/local-browser-tool.ts`, `src/browser-command.ts` | Native WebSocket CDP host office-network Browser Use engine (`local_browser` tool, persistent `~/.dsh/qoder-browser-profile` SSO login window + external CDP attach, `tools/pre-execute` domain approval & metadata/cookie exfiltration guardrails) and `/browser` slash command |
| `src/local-cua.ts` | Native DeepSeek Harness `@deepseek-ai/dsh-cua` Computer Use bridge (`cua_run_code` / `cua` hybrid cloud workspace mounting, `computer-use:dsh-cua` API & skill prompt injection, OS permission & vision model diagnostics, held-input cleanup on cancel/error, and `/cua` slash command) |
| `src/runtime-context.ts` | Runtime context snapshots and `inspectRemoteSessionLineage` fork isolation |
| `src/remote-delivery.ts` | Durable remote session bindings, pending tool results and receipt reconciliation |
| `src/model-catalog.ts` | Remote `/models` catalog sync + offline fallback model entries |
| `src/bin.ts` | `qoder-harness` CLI (`up`, `status`, `down`, `web`, `install`, `doctor`) |
| `locale/zh.json`, `locale/en.json` | Plugin metadata display strings for Web & Desktop UI |
| `docs/images/*.svg` | Editorial SVG architecture and sequence diagrams referenced by `README.md` |
| `tests/*.test.ts` | Unit tests for codec/projector/CLI and real Cordis + `dsh --dump-config` integration tests |
