# 将 Qoder 本地工作台升级至 DSH 0.3.0-rc.2

2026-12-15 · 方案评审稿 · 基线提交 `2925fe2` · 当前运行版本 `0.2.2-rc.5`

## 1. 建议与范围

**整体升级 DSH 的 Web 前端、Web 组合包和宿主，同步适配本仓库的 Qoder 插件。** 目标是让用户能在新版界面选择 Qoder 模型，发消息、执行本机工具、完成审批，并安全续接旧会话。继续使用上游发布包和 Cordis 配置覆盖，不维护自己的前端分支。

仅替换静态文件会导致新旧接口混用。例如当前浏览器向 `/api/session/modelCatalog` 发出请求，新版调用 `/api/models/catalog`。即使首页能打开，模型选择、会话操作和实时状态也可能失效。前端、宿主、插件和网关配置应作为同一组版本验收和回退。

| 首期范围 | 用户可见结果 |
| --- | --- |
| Web 工作台 | 长会话滚动和流式显示、草稿附件保留、状态面板、已读提醒、右侧栏会话和弱网重连随上游升级。用真实浏览器验证，不预设提速比例 |
| 远程使用 | 保留私密登录链接，验证新版二维码及设备配对、拒绝和撤销。仅向可信设备授予访问权限 |
| Qoder 编程 | 保留 `qoder-local` 默认预设、模型选择、本机文件和命令、MCP、Skills、审批、Plan、`/goal`、子智能体、恢复和分叉 |
| 后续单独评估 | `/side`、时间线、自动续跑、IM、连接器账号、附件实际上传。PR 审阅依赖平台和账号授权。macOS / Windows 的自动电脑操作不列入 Linux Web 验收 |

本次只完成方案、官方文档核对与隔离类型检查。没有切换服务、修改线上会话或发起真实模型任务。

## 2. 已核实的兼容性问题

将目标版类型依赖放在临时目录，复用现有源码、TypeScript 5.9.3 和项目编译选项，执行 `tsc --noEmit`。结果为 **14 条源码诊断**，其中部分由同一个接口变更引发。另将测试纳入类型检查，发现两条测试导入错误。此检查没有启动新版 DSH，不能证明运行时兼容性。

| 位置 | 已确认的问题 | 解决方式 |
| --- | --- | --- |
| [src/index.ts](../src/index.ts) 第 36、313、373、768、796、864 行 | 6 条。`SessionPreparation` 迁移，工厂缺 `createFromData`，三处 `prepare` 传入旧类型 | 使用新会话存储包和可写 `SessionData`，统一创建、恢复、接受已有数据三条路径 |
| [src/agent.ts](../src/agent.ts) 第 37–55、346、351、480、698 行 | 8 条。请求头辅助函数迁移，旧工具解析、错误类型和 `toolSet` 参数失效 | 改用 `ToolStep` 快照和新版注册表，更新异常分类 |
| [tests/kernel-integration.test.ts](../tests/kernel-integration.test.ts) 第 10、19 行 | 2 条。旧 Session 默认导出、原生工具执行器无法解析 | 改用 Session Store、持久化数据提供方和原生工具注册表，保留真实 Cordis 集成测试 |
| [cordis.patch.yml](../cordis.patch.yml) 第 143–144 行 | YAML 不受类型检查覆盖，仍引用旧 Office 包 | 替换为 `tool-document`，实际加载预设并验证工具可用 |
| [src/client.ts](../src/client.ts) 和 [src/agent.ts](../src/agent.ts) | 原有云端适配还存在请求头缺失、首轮流订阅时序和工具回执丢失风险 | 与 DSH 迁移分开提交。按第 4 节补齐传输测试，再用隔离会话验证 |

## 3. DSH 侧改造

### 3.1 版本与装配

- [package.json](../package.json) 和 [package-lock.json](../package-lock.json) 同步调整。首版精确锁定 DSH CLI、`dsh-base`、`dsh-web-app`、`dsh-web-frontend` 及插件依赖的 `dsh-*` 包为 `0.3.0-rc.2`。CLI 负责引入配套 Web 包，不把前端产物塞进本插件。显式更新 `engines.dsh` 和 peer 范围以包含目标候选版，不声称单个插件包兼容两个主机版本。
- 对齐上游 `@deepseek-ai/cordis ~4.2.0`、`@deepseek-ai/schemastery ~3.20.0`，核对 `dsh-brand`、`dsh-util-values` 及测试依赖。目标 CLI 要求 Node.js `^24.22.3 || >=26.13.1`，本机独立运行时 `24.24.0` 符合。更新启动检查、类型依赖和部署说明。Qoder SDK 先以已装 `0.15.0` 为基线，避免同时改变两个协议栈。
- 配置覆盖的 13 个顶层目标在新版基础组合和 Web 组合中仍能找到。继续关闭原生 `agent-loop`、DeepSeek 推理与重复压缩链路，保留 `ptc-runtime` 和 `subagent-fork-in-process`。对 `deepseek-auth`、导入、推荐、模型设置等新增行核对服务依赖，避免关闭 Web 身份验证或向未配置的模型发送请求。
- 在 `agent-preset-registry.config.default` 声明 `qoder-local`，替换 [src/index.ts](../src/index.ts) 中运行时改写默认值的逻辑。已有用户选择优先。验证 `standard`、`cordis`、`minimal`、`ptc` 依赖完整。新版 `chat` 预设内含固定 DeepSeek 身份，建议首期在 Qoder 专用配置中隐藏，确认兼容后再提供。
- 参照新版 `standard` 配置 `skill-filesystem.customSkillDirs`，将 `@deepseek-ai/dsh-tool-office` 替换为 `@deepseek-ai/dsh-tool-document`，更新 `office_render/convert/recalculate` 对应的 `document_*` 名称、审批和测试。验收加载 `office` 技能后下一步工具能动态出现。保留本预设显式 `applyPatch: false` 的现有行为，勿因上游默认值变化而扩大工具权限。

### 3.2 新建、恢复与分叉

[src/index.ts](../src/index.ts) 继续用 `ctx.agents.setFactory` 注册唯一工厂。增加 `dsh-session-data`、`dsh-session-store` 的依赖，使用上游 `dsh-session-data-persisted` 与 JSONL 作为存储。将 `SessionPreparation`、`canonicalHeader`、`headerEquals` 的导入迁到 `dsh-session-store`。不在本次升级中切换 SQLite。

| 场景 | 新版 DSH 实现 | Qoder 远端归属 |
| --- | --- | --- |
| 新建 | `ctx.sessionData.create(id, meta, options)`，再 `ctx.sessions.prepare(data, { mode: 'create' })` | 首轮创建独立远端会话，尽早记录绑定 |
| 恢复 | `ctx.sessionData.open(id, { mode: 'write' })`，再以 `restore` 模式准备 | 校验本地 ID、网关及账号或工作区归属，核对远端状态和待办工具，再决定如何续接 |
| 分叉 | `session.readonlyView().fork(childId, { at, meta })`，经 `ctx.agents.createFromData` 进入工厂的 `createFromData(ownerCtx, data, options)` | 新建远端会话，仅使用分叉点之前允许继承的历史。禁止沿用父会话游标、待回传结果和工具执行记录 |
| 子智能体 | 保留 DSH `spawn`、父子关系、取消和独立工具权限 | 每个子会话独立绑定。首期不同时启用 Qoder 云端多智能体调度 |

统一由调用方 `ownerCtx` 管理生命周期。发布前 `await data.flush()`，依次完成 Session 注册和通知、setup 提交、Agent 注册和通知。失败、取消、卸载时释放写锁并关闭数据。删除旧的手工后缀写入逻辑，验证中断轮次仅修复一次。保留 `sessionProjections.register` 注册模型和收件箱投影，先装载 `sessionData`，避免重复登记状态。

### 3.3 单步工具和提示词

- [src/agent.ts](../src/agent.ts) 每步用 `ToolStep.capture(ctx.tools, agent)` 获取一次快照，在系统提示组装、云端工具声明和 `ctx.tools.execute({ toolStep, ... })` 中复用。使用 `dsh-tool-registry-native`，移除 `tools.resolve`、`ResolvedToolSet` 和旧释放逻辑。新工具下步生效，已卸载或同名替换的工具按 `UNKNOWN_TOOL` 处理，不能误执行替代实现。
- [src/runtime-context.ts](../src/runtime-context.ts) 将整段系统消息覆盖改为按来源累计。每次模型尝试调用 `assembly.systemUpdates(retry)`，首次传 `false`，重试传 `true`，同步按序追加 `system/message`。被拒绝的步骤不提交。云端 `agent.system` 仍接收当前完整有效文本，不能仅发最后一个变更章节。验证 Plan 进出、技能加载、提示撤回、重试不重复。
- 保留 `agent/pre-step`、`agent/request`、`agent/assistant-stream` 和 `agent/turn-stopping` 事件。核对 [src/inbox.ts](../src/inbox.ts) 的排队输入和 [src/assistant-stream.ts](../src/assistant-stream.ts) 的中断收尾，使侧栏待办、审批和运行状态能准确结束。

## 4. Qoder Cloud Agents 侧改造

### 4.1 保留现有执行边界

[概览](https://docs.qoder.com/zh/cloud-agents/overview) 介绍了 Agent、Environment、Session、Event 四个对象。[环境文档](https://docs.qoder.com/zh/cloud-agents/environments) 说明 `self_hosted` 不启动托管云容器。[客户端工具文档](https://docs.qoder.com/zh/cloud-agents/tools) 说明模型请求调用 `custom` 工具时，由客户端执行并回传结果。

本项目保留 Managed SDK。浏览器只连接 DSH，PAT 由宿主读取。Qoder 负责推理和远端会话，DSH 负责本机执行、权限审批及日志。此路径不新增内置工具 worker 或另一个 MCP 执行端。用户消息、提示词、工作目录元数据、分叉摘要和工具输出可能进入云端，需控制内容范围并脱敏。

### 4.2 修复首次请求与动态更新

沿用三次写请求的顺序。SSE 订阅属于读取，不改变写协议。

1. **绑定环境。** 新建或复用 `self_hosted` 环境及基础 Agent，检查实际配置和归属，不能仅按名字信任已有条目。始终保留 `agent_toolset_20260401.default_config.enabled = false`。SDK 提供该字段，官网未完整列出其语义，需验证返回快照和实际调用。`enabled_tools: []` 会使用默认内置工具集，不能用它代替禁用。验证失败时停止发送任务。
2. **创建会话。** 按[创建会话](https://docs.qoder.com/zh/cloud-agents/api/sessions/create)向 `POST /sessions` 提交基础 Agent 引用及 `environment_id`。一旦获得远端 ID 就记录绑定，避免下一步失败后重复建会话。
3. **更新局部快照。** 按[更新会话](https://docs.qoder.com/zh/cloud-agents/api/sessions/update)向 `POST /sessions/{id}` 提交 `agent.model/system/tools`。修改模型或系统提示时通过 SDK 的 `betas` 传数组 `['session-agent-patch-2026-07-21']`，断言实际 HTTP 头 `x-qoder-beta`。当前 [src/client.ts](../src/client.ts) 只传 `agent`，SDK 不会自动补此值。验证响应实际字段后再提交指纹。后续只在安全步骤边界更新，已派发的请求不能假定使用了新配置。
4. **订阅后发消息。** 确认 SSE 已建立，再向 `POST /sessions/{id}/events` 提交 `user.message`。让 `sendEvents` 返回服务端确认的 `data[].id`。区分发送确认与已处理游标，缺少确认 ID 时查事件历史，不能直接判定消息丢失。模型目录辅助请求与主循环必须走同一订阅逻辑。

### 4.3 工具回传、断线与取消

| 风险 | 改造与验收 |
| --- | --- |
| 工具名冲突或列表超限 | [src/tools-bridge.ts](../src/tools-bridge.ts) 保留原 16 个保留名、`mcp__` 和 `local__` 转义，覆盖新增 `VideoGen` 和 `advisor`。按大小写不敏感校验编码后名称，根 Schema 必须是对象。`tools` 整表替换，上限 128 项，当前禁用内置工具集占 1 项。超限时明确提示用户缩小启用集合，不静默截断或丢失审批工具 |
| 首轮漏事件 | [SSE 公告](https://docs.qoder.com/zh/cloud-agents/sse-initial-connection-behavior-change) 明确无游标连接仅接收建连后事件。当前 [src/agent.ts](../src/agent.ts) 和 [src/model-catalog.ts](../src/model-catalog.ts) 先发消息后订阅，存在漏首答、工具请求或结束事件的窗口。将创建、配置、打开流与发送拆开。仅创建异步生成器不代表已经连上，测试服务端立即回包的情况 |
| 重连重复输出 | [src/event-projector.ts](../src/event-projector.ts) 以最后已处理并落盘的完整事件 ID 续传。预览帧与完整事件可共用 ID，重连时重建或去重预览，最终正文以完整事件为准。缺游标或游标失效时先分页查历史，再接实时流。`agent.thinking` 仅作状态提示，不能依赖公开的推理正文 |
| 漏掉调用或重复执行 | 对 `requires_action.event_ids` 逐项核对，缺少事件体时先查历史，不按空工具列表结束。以远端会话 ID 和调用事件 ID 记录待执行、执行中、已完成、已确认。执行前保存意图，完成后保存可重发结果。崩溃导致执行结局不明时暂停核对，严禁自动重跑写文件、Shell 等有副作用操作 |
| 回执丢失或新消息抢入 | `agent.custom_tool_use.id` 对应 `user.custom_tool_result.custom_tool_use_id`，未知或卸载工具返回 `is_error: true`。当前代码发送前清空待发队列，应改为服务端确认后清理。同一逻辑请求重试复用幂等键，并查远端历史对账。工具等待期间先答复，普通新消息排队。`system.message` 每批最多一条且须在允许的事件之后居末。409 先同步状态，不盲目重发 |
| 误判成功 | 仅 `end_turn` 表示正常结束路径。`requires_action` 等待处理，`max_tokens` 映射长度上限，`cancelled` 映射中断，`max_turns`、`budget_reached`、`error`、`retries_exhausted` 和未知原因均显示明确结果。线程空闲不结束整个会话，`status_terminated` 和 `deleted` 停止重连 |
| 用户点击停止 | 同步中止本地操作并请求远端取消。活跃轮返回 202，已空闲返回 200 且可能无动作。再核对状态和待办调用。存在待回结果时按协议终结或标为待恢复，不能只凭 HTTP 成功就丢弃待办 |

建议将恢复记录放入受权限保护、可版本化的本地会话插件数据中。记录远端 ID、游标、配置指纹、未确认工具结果及请求标识，不写入令牌。已确认结果及时清理。调试日志只保留脱敏后的请求 ID、错误类别和耗时。

### 4.4 模型及附件

继续由 `ctx.llm` 注册 Qoder 提供方，浏览器改用新版宿主自带的 `models/catalog`。按[模型字段](https://docs.qoder.com/zh/cloud-agents/api/models/schemas)校验可用模型、推理档位和上下文长度。离线回退项与实际可调用模型分开验证，尤其要实测 `auto` 和一个明确返回的模型 ID。

两个 Qoder 预设按模型能力启用图片输入，工作区工具结果也可包含图片。宿主使用 DSH 附件服务生成请求图片，按大小选择 Base64 或 Qoder Files API 引用。普通文件在工作区提供只读副本引用。浏览器不接触 Qoder PAT。详见 [图片与附件](../README.md#图片与附件)。

## 5. 交付顺序及放行条件

| 阶段 | 工作 | 允许进入下一阶段的条件 |
| --- | --- | --- |
| A 协议基线 | 保持旧 DSH 依赖，在独立研发目录修复 Qoder 请求头、首轮流、工具回执和停止原因。用 SDK 注入模拟 HTTP 和 SSE | 自动测试覆盖三次写请求、首包抢先返回、掉线重放、工具结果确认丢失、重复事件与取消 |
| B DSH 适配 | 锁版本，迁移 SessionData、ToolStep、提示和预设，更新测试宿主、版本说明和运维脚本 | 源码及测试导入错误消除，实际目标版 `dsh --dump-config` 与 Cordis 加载均通过，默认预设正确，旧插件行无残留 |
| C 隔离试运行 | 安装独立插件包，通过后台 `up`、`status` 启动候选服务，使用单独 HTTPS 入口 | 登录后首页和脚本 200，`models/catalog` 和 `agentPresets/list` 可用，`/api/remote.mux` 握手 101，未授权 API 被拒，伪造来源 403。配对、设备撤销、断线恢复通过 |
| D 真实联调 | 在空白测试工作区和全新远端会话内做最小推理及本机工具调用，记录可计费用量 | 文本首答、只读工具、审批拒绝、结果回传后续答、Plan、技能、MCP、子会话、取消、重启恢复和分叉均通过。确认没有托管容器、重复工具副作用或跨会话写入 |
| E 切换 | 冻结旧入口写入，备份并迁移必要数据，保持原 HTTPS 入口，检查浏览器缓存与登录 | 一次只允许一个实例写同一会话。完成真实会话和回退演练后再结束观察期 |

每个可交付版本依次运行 `npm run check:naming`、`npm run typecheck`、`npm test`、`npm run build`。本机限制单条重任务，测试使用单 worker，长任务写入权限受限的日志。CLI 集成测试必须实际找到目标版 `dsh`，避免因缺命令跳过。`doctor --require-pat` 只确认配置存在，不能替代云端会话联调。

测试重点放在 [kernel-integration.test.ts](../tests/kernel-integration.test.ts)、[tools-and-projector.test.ts](../tests/tools-and-projector.test.ts) 和 [cli-daemon.test.ts](../tests/cli-daemon.test.ts)。另增 HTTP 协议测试和带鉴权的 Web 冒烟测试。对同一份脱敏长会话记录加载、滚动、流式输出和内存占用，实测后报告差异。

## 6. 双版本部署与回滚

- **保留旧版。** 当前 `qoder-web` 使用 `127.0.0.1:3080` 和映射端口 `3081`。建议候选版使用 `qoder-next`、独立运行目录、独立 `DSH_HOME`、独立网关和空闲端口，例如 `3180/3181`。端口只作规划，启动前检查占用。复用已验证的域名解析回退思路，保留原 HTTPS 主机名和证书校验。
- **隔离数据。** 只换 profile 仍会共享 [src/bin.ts](../src/bin.ts) 下的插件归档及会话目录。两套实例分别管理插件、凭据、签名密钥、PID、日志、自动任务和工作区。试运行关闭真实定时触发，旧 JSONL 只用脱敏副本配模拟传输。复制日志会复制远端 ID，禁止让两个实例续写同一 Qoder 会话。
- **保护入口。** 本机管理脚本和反向代理位于仓库外，候选版单独配置。保留 `--trusted-host`、`--public-url`、`--no-open`、外部 Host、真实 Origin、Secure Cookie、根路径 POST、配对路由和 WebSocket。新启动器可能输出多个入口，按预期域名与进程识别，本次启动的私密链接仅本机用户可读，避免日志尾部泄漏。精确匹配 profile 和 PID，不能把任意 HTTP 响应当作就绪。
- **切换与回退。** 等旧任务结束并核实远端无悬挂调用后，停止旧写入，保存可恢复快照，候选版单独打开迁移副本。若需保留旧域名，同步调整候选服务的公告地址、可信域名和代理，重新登录。出现登录失败、模型不可用、会话串写、审批缺失或工具重复执行时立即停用候选写入，核对远端进度，恢复旧版进程和代理。保留新版新增数据单独对账，不用新版日志覆盖旧目录。回滚本地文件不会撤销云端事件或本机工具副作用。

## 7. 核验资料

- DSH 官方发布说明 [0.3.0-rc.1 汇总](https://github.com/deepseek-ai/deepseek-harness/releases/tag/dsh-v0.3.0-rc.1) 和 [0.3.0-rc.2](https://github.com/deepseek-ai/deepseek-harness/releases/tag/dsh-v0.3.0-rc.2)。[目标版随包迁移指南](https://unpkg.com/@deepseek-ai/dsh@0.3.0-rc.2/docs/upgrade-guide/README.md) 按离开的版本索引。重点查阅 `system-prompt-integrations`、`tool-registry-roots`、`session-construction-data`、`session-store-package`、`models-remote` 和 `agent-creation-registry`。
- Qoder 官方 [概览](https://docs.qoder.com/zh/cloud-agents/overview)、[TypeScript SDK](https://docs.qoder.com/zh/cloud-agents/sdk/typescript)、[Agent 工具结构](https://docs.qoder.com/zh/cloud-agents/api/agents/schemas)、[发送事件](https://docs.qoder.com/zh/cloud-agents/api/sessions/events/send)、[历史事件](https://docs.qoder.com/zh/cloud-agents/api/sessions/events/list)、[SSE 续传](https://docs.qoder.com/zh/cloud-agents/api/sessions/events/stream)、[停止原因](https://docs.qoder.com/zh/cloud-agents/api/sessions/event-schemas)、[取消会话](https://docs.qoder.com/zh/cloud-agents/api/sessions/cancel)。
