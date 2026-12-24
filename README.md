# dsh-agent-qoder-cloud-agents

本插件为 DeepSeek Harness（`dsh`）添加两个使用 **Qoder Cloud Agents** 推理的预设。DSH 原版预设使用原生模型接口，支持 DeepSeek 和用户在 DSH 中配置的其他供应商。

新建会话时，在发送第一条消息前从预设菜单选择模式。

- **Qoder 本地工作区**（`qoder-local`，默认）在本机执行终端命令、读写文件和调用 MCP 等工具，沿用 DSH 的权限审批。
- **Qoder Chat**（`qoder-chat`）仅允许 Qoder 原生的 `WebSearch` 和 `WebFetch`。助手可以搜索和读取公开网页，无法调用本机工具、MCP、Skills 或子代理。联网查询由 Qoder 处理，无需为 Chat 另配 DeepSeek 搜索凭据。
- **原版 Chat**（`chat`）沿用 DSH 自带的提示词、网页工具和上下文压缩插件。联网搜索取决于 DSH 的搜索服务配置。
- **Standard、PTC、Minimal、Cordis** 各自保留原版预设的工具配置。

输入框的模型菜单和 `/model` 都按当前会话的预设筛选。两个 Qoder 预设只显示 Qoder 模型。原版预设只显示 DSH 已配置且有可用模型的其他供应商。未配置时，列表为空，输入框菜单提示“暂无可用模型”。在设置中配置供应商后即可选择相应模型。切换预设不会改变其他会话的列表。

两个 Qoder 预设的模型菜单和 `/model` 会在模型名后显示 `/models` 返回的 Credits 参考倍率（`price_factor`），例如 **Auto · 0.3×**。倍率为零时显示 **0×**，缺失或无效时只显示模型名。Auto 回退到其他档位时使用该档位的倍率。

输入框下方显示云端返回的会话累计用量，例如 **0.42 Credits**。每次收到 `session.usage` 时，用最新的 `total_credits` 覆盖上次读数。刷新或恢复会话会保留读数，分叉会话从自己的首个快照开始显示。云端未提供 token 计数时，插件不估算也不补零，轮次、步数和耗时仍由 DSH 统计。升级前已写入历史记录的零值不会被改写。

| 与上游 `dsh` 解耦方式 | 云端沙箱冷启动开销 | 工具与 MCP 执行位置 | 原生 UI / 审批 / Hook 兼容度 | 本机网络要求 |
| :---: | :---: | :---: | :---: | :---: |
| **零源码 Fork**（`cordis.patch.yml` 叠合） | **0 ms**（`self_hosted` 免容器） | Qoder 本地工作区在本机执行，Qoder Chat 由 Qoder 执行网页工具 | **100% 原生复用** | **仅需 HTTPS 出向 + SSE**（免公网入站） |

### DSH 0.3 兼容范围

当前支持 `>=0.3.0-rc.1 <=0.3.0-rc.4`。宿主与它自带的 Web 组件保持同版，插件可在这四个 RC 之间复用。启动器读取 `package.json` 的 `engines.dsh`，DSH 开发依赖及插件自带的 `dsh-brand`、`dsh-util-values` 仍固定在 `0.3.0-rc.2`。旧版 0.2 缺少本插件依赖的 SessionData 和 SessionStore 接口。后续 RC 和正式版需要单独验证。迁移背景见[升级方案和回滚说明](./docs/dsh-0.3.0-rc.2-upgrade-plan.md)。

`doctor`、`install`、`up`、`web` 和无参数启动都会先检查 `dsh --version`。版本不兼容时，启动器报告实际版本和支持范围，在安装或启动前退出。构建时 `tsdown` 将版本检查所需的 `semver` 打入 CLI，使用已构建的 CLI 无需另装该依赖。

恢复未记录预设的原生会话时，插件保留已保存的原生模型。恢复过程中显式指定的新原生模型优先于历史选择。如果 Web 为它挂载了默认 Qoder 预设，插件会在发布前切回标准模式。直接分叉也执行这项检查。已明确选择预设的会话仍受该预设的供应商限制。

与旧版并行时，请在独立运行目录安装新版 CLI，用独立的 `DSH_HOME` 和 profile，避免两个守护进程写入同一份插件、凭据和会话记录。下例假定新版 CLI、pnpm 和 Node.js 已进入 PATH，且已在新目录安全配置个人令牌。

```bash
export DSH_HOME="$HOME/.dsh-next"
node ./lib/bin.js doctor --require-pat
node ./lib/bin.js up --profile qoder-next --port 3180 --no-open
node ./lib/bin.js status --profile qoder-next --port 3180
node ./lib/bin.js down --profile qoder-next --port 3180
```

以上为本地生命周期命令，最后一条会停止新版。通过 HTTPS 代理部署时，要在启动时传入 `--public-url` 和 `--trusted-host`。代理应转发外部 Host、原始 Origin、根路径 POST 和 WebSocket，启用 Secure Cookie。登录链接、设备配对和二维码会授予本机操作权限，勿公开分享。浏览器登录凭据和 Qoder 个人令牌分开管理。

Qoder 的 Auto 优先使用目录中的自动档位或默认模型，缺少时依次选用 Standard、轻量档位或当前最低倍率的非机密可用模型，并在菜单显示实际档位；已保存的旧模型在当前账号不可用时也会自动回退到可用模型。模型目录不可用时的 Auto 占位项不保证推理可用。取消一次模型选择不会中断其他调用方的目录加载。检测到凭据或网关变更并切换客户端后，旧请求的结果不再写入目录。

### 图片与附件

两个 Qoder 模式都可以在输入框粘贴、拖入或选择 PNG、JPEG、WebP 和 GIF，支持纯图片和多图配文字。模型目录的 `is_vl` 决定是否启用图片输入，缺少该字段时读取 SDK 的 `capabilities.image_input.supported`。没有明确视觉能力的模型只接受文字。

- Qoder Chat 仅发送所附图片的预览和说明，不提供本机路径或本地工具。Qoder 本地工作区还可通过 `read_image` 等工具回传图片，普通文件沿用 DSH 的只读副本引用。
- DSH 会校验并规范化图片。发送时，插件把小图以 Base64 放进消息，单张请求图片超过 2 MiB 或累计内联编码将超过 10 MiB 时，使用 Qoder Files API 上传并发送 `file_id`。重复引用同一张内联图片也计入累计大小。自定义传输层不支持上传时，超过内联上限的输入会被拒绝。每次输入最多 60 张、总计 32 MiB，还需符合本机 DSH 限制。云端文件按服务端策略保留，插件不会自动删除。
- 本机会话记录保留附件引用。普通续聊不重复上传旧图。分叉纯 Qoder 历史时，仍保留的图片会随历史重新发送给新会话。请只附加允许分享给 Qoder 的内容。

### 一句话交给 Agent（下载 → 按需二开 → 安装 → 后台启动验收）

仓库内置 [`AGENTS.md`](./AGENTS.md)、[`CLAUDE.md`](./CLAUDE.md) 与 [`llms.txt`](./llms.txt) 自举规范，并配套非阻塞守护命令 `qoder-harness up`。将下面这段话直接发给你的 Coding Agent（Qoder、Claude Code、Codex、Cursor 等）即可全自动完成闭环：

```text
克隆或更新 https://github.com/QoderAI/dsh-agent-qoder-cloud-agents.git，严格遵循仓库内 AGENTS.md 完成环境与凭据自检、【在此填写你的定制改动需求，或留空直接部署】，跑通全部校验后执行 node ./lib/bin.js up --port 3080 完成覆盖安装、后台平滑重启与 HTTP 探活验收，最后把可访问地址与运行状态发我。
```

---

## 一、总体架构与模块职责

![dsh-agent-qoder-cloud-agents 系统分层与手脑分离总体架构](./docs/images/architecture-overview.svg)

上图及工具回环说明以默认的本地工作区为例。两个 Qoder 预设将用户消息和提示词发给 Qoder，原版预设将推理请求发给 DSH 中选定的模型供应商。使用本地工具的预设还可能发送工作目录、分叉历史和工具输出。请先核对可共享的内容和工具权限。

1. **本地交互与会话宿主层（复用 `@deepseek-ai/dsh-base` 与 Web / Desktop 前端壳）**
   - 本机 `127.0.0.1` Web 版（独立 `qoder-web` Profile）与桌面客户端共享同一套单用户本地 Cordis 宿主进程。
   - 完整保留 `dsh-session` 本地 JSONL 事件账本、`ui-tool` 工具卡片、`ui-jobs` 后台任务面板、`ui-model-selection` 模型选择器、进程重启会话恢复与历史节点分叉（Fork）。
2. **内核驱动与协议桥接层（本仓库 `dsh-agent-qoder-cloud-agents`）**
   - 通过 `ctx.agents.setFactory` 注册统一工厂，按预设选择推理服务。原版预设通过 DSH 原生模型接口推理，无需创建 Qoder 云端会话。
   - 本地工作区将宿主当前激活的 `ctx.tools` 桥接为 Qoder Cloud Agents 客户端 `type: "custom"` 工具契约，负责保留工具名双向映射、SHA-256 指纹步间热更、SSE `event_deltas` 增量流对齐与游标断线续连。
3. **云端控制面 × 本机执行面（手脑分离边界）**
   - 两个 Qoder 预设共用 `self_hosted` 环境，无需托管容器或额外 Worker。基础 Agent 关闭所有云端内置工具。仅 `qoder-chat` 会话用 `enabled_tools` 明确启用 `WebSearch` 和 `WebFetch`，不注册客户端 `custom` 工具。
   - **双手（本机工作区直接执行面）**：当云端模型发出 `agent.custom_tool_use` 并进入 `requires_action` 挂起态时，由本机 `ctx.tools.execute` 直接操作用户当前工作目录（`cwd`）、本机终端、Git 仓库、`stdio` / 内网 MCP 服务，并完整经过 `dsh-sandbox-policy` 越界拦截与 `ui-approval` 弹窗审批。

### 核心源码模块对照

| 文件路径 | 核心职责 |
|---|---|
| [`cordis.patch.yml`](./cordis.patch.yml) | 关闭默认 `agent-loop`，保留 DeepSeek 账号与模型适配器，注册默认工作区 `qoder-local` 与聊天预设 `qoder-chat` |
| [`src/index.ts`](./src/index.ts) | Cordis 插件入口：解析多源凭据、装配内核服务与模型目录提供方、将默认预设指向 `qoder-local` |
| [`src/model-picker.ts`](./src/model-picker.ts) 和 [`src/preset-model.ts`](./src/preset-model.ts) | 前端按会话过滤模型目录，后端按相同规则校验模型选择 |
| [`src/agent.ts`](./src/agent.ts) | `QoderCloudAgent` 管理回合生命周期、步间热更、工具并发执行、取消联动与 `/goal` 续跑 |
| [`src/client.ts`](./src/client.ts) | Qoder Cloud Agents 网关客户端：管理 `self_hosted` 环境与基座 Agent 缓存、三段式会话创建、热更新与 SSE 游标重连 |
| [`src/tools-bridge.ts`](./src/tools-bridge.ts) | 工具契约桥接器：JSON Schema 归一化、保留工具名 `local__*` 双向编解码、`(model, systemPrompt, tools)` SHA-256 指纹计算 |
| [`src/event-projector.ts`](./src/event-projector.ts) | 事件流投影器：对齐 `event_deltas` 思考状态、正文增量流与终态事件去重，解析 `custom_tool_use` 与 `status_idle` |
| [`src/runtime-context.ts`](./src/runtime-context.ts) | 更新运行时上下文，用 `inspectRemoteSessionLineage` 识别可复用的云端会话和分叉历史 |
| [`src/remote-delivery.ts`](./src/remote-delivery.ts) | 持久化本地与云端会话的绑定关系，恢复待发送的工具结果并核对回执 |
| [`src/managed-content.ts`](./src/managed-content.ts) | 处理用户输入和工具结果中的附件，校验图片数量与大小 |
| [`src/model-catalog.ts`](./src/model-catalog.ts) | 模型目录同步：按需拉取 `/models` 接口映射为 `dsh` 模型选择器条目，内置离线回退目录（`auto` 等） |
| [`src/bin.ts`](./src/bin.ts) | `qoder-harness` 运维 CLI：提供 `up / status / down` 非阻塞后台守护、`doctor` 自检、`install` 安装与 `web` 前台启动 |
| [`AGENTS.md`](./AGENTS.md) / [`llms.txt`](./llms.txt) | Agent 自举规范与红线清单：供各类 Coding Agent 自动执行「下载 → 改动 → 校验 → 覆盖安装 → 探活启动」 |

---

## 二、单轮对话、本地 Custom Tool 回环与动态热更新

![单轮对话、本地 Custom Tool 回环与动态热更新时序](./docs/images/turn-tool-lifecycle.svg)

### 关键协议与工程细节

1. **三段式会话初始化与 SHA-256 指纹步间热更**
   - 新建云端会话依次执行 `POST /sessions`（绑定 `agent: baseAgentId` 与 `self_hosted` 环境）→ `POST /sessions/{id}`（写入当前 `model`、`system` 与预设允许的工具列表）→ 确认 SSE 已连接 → `POST /sessions/{id}/events`（投递 `user.message`）。
   - 每个推理 Step 开始前先触发 `agent/pre-step` 瀑布流收集最新 `ctx.systemPrompt` 与 `ctx.tools`，计算 SHA-256 指纹；仅当指纹变化（例如进出 `dsh-plan-mode`、`AGENTS.md` 变更、动态启用 Skill 或切换模型档位）时才调用 `POST /sessions/{id}` 原地热更，避免冗余请求。
2. **保留工具名与 `mcp__*` 双向透明编解码**
   - 客户端 `custom` 工具不能使用 Qoder Cloud Agents 的保留名或 `mcp__` 前缀。保留名不区分大小写，包括 `bash`、`read`、`WebSearch`、`VideoGen`、`video_gen` 和 `advisor` 等，完整列表见 [`SERVER_RESERVED_BUILTIN_NAMES`](./src/tools-bridge.ts)。
   - [`src/tools-bridge.ts`](./src/tools-bridge.ts) 在出向注册时自动将冲突名称编码为 `local__<name>`（如 `read` → `local__read`、`mcp__git__status` → `local__mcp__git__status`，非冲突名称如 `exit_plan_mode`、`todo_write`、`subagent` 保持原样）；[`src/event-projector.ts`](./src/event-projector.ts) 在收到 `agent.custom_tool_use` 时自动剥离 `local__` 前缀还原真实名称，使 `dsh` 原生工具与 UI 渲染卡片零感知运行。
3. **崩溃恢复、历史分叉（Fork）与防死锁兜底**
   - **断点续接**。创建远端会话后立即记录绑定。SSE 中断时按最后一个完整事件或发送回执续订。游标被拒绝时，从发送回执起补查历史，等到新事件才恢复订阅。无法安全定位或重试耗尽时报告错误。已投递的云端步骤失败后，插件不会自动重发输入或空等下一轮回复。
   - **分叉隔离**。Qoder 分叉使用独立云端会话。只有存在继承事件和可验证的 Qoder 回复、且没有其他供应商回复时，才附带分叉点之前的历史。绑定后首发中断时，插件先核对云端用户消息，确认尚未发送才补上历史。无法核实时停止发送。
   - **工具结果**。本机工具要求结束回合时，插件记录停止意图，回传结果后取消云端回合。恢复时先核对回执，缺少整批回执时沿用原幂等键重发，部分送达时暂停。已卸载工具的调用会收到错误结果。用户点击停止时，插件中止本机操作并请求云端取消。

---

## 三、与上游 DeepSeek Harness 的解耦机制与升级 SOP

本仓库**不复制、不修改 `@deepseek-ai/dsh` 任何源码**，仅通过 `peerDependencies` 依赖官方契约接口，并利用 `dsh` 原生 Bundle 叠合机制（[`cordis.patch.yml`](./cordis.patch.yml)）完成内核替换：

- **原生推理服务**沿用 `dsh-base` 中的 `deepseek-account`、`llm-deepseek` 与 `llm-deepseek-account`，分别提供账号服务、API 密钥推理和账号推理。
- **宿主层**停用默认 `agent-loop`、`session-title-llm` 和 `session-telemetry-otel`。沿用 DSH Web 的设置，宿主不统一加载 `compaction-basic`、`command-compact`、`tool-result-pruner`、`workflow-ptc`、`tool-workflow` 和 `tool-subagent-fork`，保留 `ptc-runtime` 与 `subagent-fork-in-process` 服务。
- **预设层**由各预设分别加载所需能力。原版 Standard 保留长对话压缩、`/compact`、工具结果裁剪、工作流和子代理分叉。原版 PTC 保留压缩并使用 `tool-registry-ptc`，按上游配置停用 `workflow-ptc` 和 `tool-workflow`。两个 Qoder 预设由云端管理长对话上下文。

### 上游 `dsh` 发版升级四步 SOP

在已支持范围内升级时无需调整插件依赖。要扩大范围，先核对候选版本的会话、预设和工具接口，在测试分支同步调整 `engines.dsh`、DSH 对等依赖和 CLI 边界测试，并在各目标版本验证安装、双路对话、无预设历史恢复和分叉。

```bash
# 1. 在独立目录切换到候选 dsh，确认版本并安装插件开发依赖
dsh --version
npm install

# 2. 运行命名红线检查、TypeScript 契约类型检查与 Cordis 集成单测
npm run check:naming && npm run typecheck && npm test

# 3. 一键完成构建、打包覆盖安装、平滑重启旧守护进程并验证 HTTP 探活
npx qoder-harness up --port 3080

# 4. 查看运行状态与日志路径
npx qoder-harness status --port 3080
```

---

## 四、本地工作区的原生插件兼容性

| 能力域 / 插件包 | 兼容状态 | 运行机制说明 |
|---|---|---|
| 工作台 UI / 文件树 / 内置终端 / 文档预览 / Git 变更卡片 | ✅ 原生支持 | 直接读写本机 `cwd` 文件系统并消费 `dsh-session` 标准事件流 |
| 本机基础工具（`dsh-tool-bash` / `pwsh` / `fs` / `fs-search` / `jobs` / `document`） | ✅ 原生支持 | 经 `local__*` 双向映射回环至本机 `ctx.tools.execute` 执行 |
| 交互与治理工具（`dsh-tool-ask-user` / `todo` / `schedule` / `present`） | ✅ 原生支持 | 100% 复用原生交互卡片、待办列表与定时触发能力 |
| 复合模式插件（`dsh-plan-mode`、`/goal`、`AGENTS.md`、`dsh-tool-skill`） | ✅ 原生支持 | 步间 SHA-256 指纹热更 `system` / `tools`，配合 `agent/turn-stopping` 实现多轮自驱 |
| 子智能体与多智能体协作（`dsh-tool-subagent` `spawn`、`dsh-agent-team`） | ✅ 原生支持 | 子智能体经 `ctx.agents.create()` 自动映射为独立云端 Session |
| 本地与内网 MCP（`dsh-mcp-manager`）及安全审批（`dsh-sandbox-policy`） | ✅ 原生支持 | 宿主机直连本地 `stdio` 或企业内网 MCP，工具调用前强制经过本机权限策略与审批弹窗 |
| DSH 上下文压缩与 PTC 脚本编排 | ⛔ Qoder 本地工作区未启用 | Qoder 云端会话管理长对话上下文，原版预设保留各自的插件配置 |

---

## 五、部署、运维与排障指南

### 1. 环境要求与凭据配置

- 运行需要 Node.js `^24.22.3 || >=26.13.1`、`@deepseek-ai/dsh`（`>=0.3.0-rc.1 <=0.3.0-rc.4`）和 `pnpm`。
- **原版预设**默认使用 DeepSeek。可以在 DSH 模型设置中配置 API 密钥或在启动环境中设置 `DEEPSEEK_API_KEY`（`deepseek-official`），也可以在 DSH 中登录 DeepSeek 账号（`deepseek-account`）或选择其他已配置供应商的模型。原版预设没有可用模型时不会回退到 Qoder。
- **Qoder 预设**按以下顺序查找个人令牌，优先读取 `~/.dsh/.env`，其次读取当前 Shell 环境变量，最后查询 `dsh-credentials` 凭据库（`qoder-cloud-agents`）。

| 环境变量 | 必填 | 默认值 | 说明 |
|---|:---:|---|---|
| `QODER_CLOUD_AGENTS_PAT` | 是（二选一） | — | Qoder 个人访问令牌（形如 `pt-...`），与 `QODER_PAT` 等效 |
| `QODER_PAT` | 否 | — | 兼容标准令牌变量名，未设置 `QODER_CLOUD_AGENTS_PAT` 时自动读取 |
| `QODER_CLOUD_AGENTS_BASE_URL` | 否 | `https://api.qoder.com/api/v1/cloud` | 云端控制面网关地址；联调测试环境可设为 `https://openapi.test.qoder.sh/api/v1/cloud` |
| `QODER_CLOUD_AGENTS_REQUEST_TIMEOUT_MS` | 否 | `60000` | 单次控制面 REST 请求超时时间（毫秒） |

初始化 `~/.dsh/.env`：

```bash
mkdir -p ~/.dsh
cat >> ~/.dsh/.env <<'EOF'
QODER_CLOUD_AGENTS_PAT=pt-<your-personal-access-token>
EOF
chmod 600 ~/.dsh/.env
```

### 2. 构建、安装与启动本地 `127.0.0.1` Web 版

`qoder-harness` 使用独立的 `~/.dsh/profiles/qoder-web` Profile 与稳定插件归档路径 `~/.dsh/plugins/dsh-agent-qoder-cloud-agents.tgz`，不会污染原有的 `~/.dsh/profiles/web` 配置：

```bash
# 1. 安装依赖并执行全量校验
npm install
npm run check:naming && npm run typecheck && npm test && npm run build

# 2. 自检 dsh CLI 版本及 Qoder 凭据是否已配置（加 --require-pat 可在缺失令牌时返回非 0 退出码）
npx qoder-harness doctor --require-pat

# 3. 一键构建、安装至独立 qoder-web Profile、后台平滑重启并完成 HTTP 就绪探活（推荐，适合脚本与 Agent）
npx qoder-harness up --port 3080

# 4. 查看后台运行 PID、端口健康状态与日志路径 / 停止后台服务
npx qoder-harness status --port 3080
npx qoder-harness down

# （可选）若希望在当前终端前台附着运行并直接观察实时标准输出：
npx qoder-harness web --port 3080
```

`status` 和 `down` 优先使用 `--port`，其次读取守护进程状态文件，缺省端口为 `3080`。状态文件丢失时，检查其他端口请显式传入 `--port`。`status` 可以通过监听进程识别运行中的同名配置，`down` 只会终止状态文件记录且进程命令与该配置匹配的守护进程。若端口仍被占用，`down` 返回非零退出码，请先核对监听进程的归属。

> **运维注意（配置或代码更新生效机制）**：修改 `~/.dsh/.env` 中的令牌/网关地址或改动仓库代码后，直接运行 **`npx qoder-harness up --port 3080`** 即可自动完成重新编译、覆盖安装与旧 `qoder-web` 进程平滑重启（后台日志默认写入 `~/.dsh/run/qoder-web.log`）。

### 3. Mac / Windows 桌面客户端安装

1. 在仓库根目录执行 `npm pack`，生成 `qoder-ai-dsh-agent-qoder-cloud-agents-<version>.tgz`（或从 npm 下载 `@qoder-ai/dsh-agent-qoder-cloud-agents`）；
2. 打开 DeepSeek Harness 桌面客户端，进入侧边栏 **「插件」→「安装插件」**，填入该 `.tgz` 文件的本机绝对路径；
3. 重启桌面客户端后点击「新会话」，默认即选中 **「Qoder 本地工作区」**（`qoder-local`）预设。

### 4. 常见故障排查速查

| 现象 / 报错信息 | 根因定位 | 处理方式 |
|---|---|---|
| `Qoder Cloud Agents 401 api_error: invalid pt-token` | `~/.dsh/.env` 中的 PAT 已过期、拼写有误，或令牌与 `BASE_URL` 环境（生产 vs 测试）不匹配 | 在 [Qoder 控制台](https://qoder.com) 重新签发有效 PAT 更新至 `~/.dsh/.env`，并**重启** `qoder-harness up` |
| 更新代码或 `.env` 后页面行为未变化 | 旧的 `dsh --profile qoder-web` 进程未重启，仍在内存中运行旧配置 | 直接执行 `npx qoder-harness up --port 3080`（自动编译安装并平滑替换同 Profile 旧进程） |
| `Missing Qoder Cloud Agents Personal Access Token` | 未配置 `~/.dsh/.env` 且当前终端未导出令牌环境变量 | 运行 `npx qoder-harness doctor` 核对凭据检测结果，按提示配置 `QODER_CLOUD_AGENTS_PAT` |
| 模型下拉框仅显示基础档位（`auto`） | 启动瞬间本机离线或 `/models` 请求超时，自动触发了内置离线目录回退 | 检查本机到 `api.qoder.com` 的 HTTPS 连通性后重启服务即可拉取完整远端模型列表 |
