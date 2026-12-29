# @qoder-ai/dsh-agent-qoder-cloud-agents

[![npm version](https://img.shields.io/npm/v/@qoder-ai/dsh-agent-qoder-cloud-agents)](https://www.npmjs.com/package/@qoder-ai/dsh-agent-qoder-cloud-agents)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](./LICENSE)

**Qoder Cloud Agents 内核驱动**是一个面向 [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness)（`dsh`）的全场景端云协同内核驱动插件。它通过声明式 Bundle 叠合（[`cordis.patch.yml`](./cordis.patch.yml)）在同一宿主进程中提供三种互补的 Qoder 工作模式：

- **📁 本地工作区 + 端云接力（`Qoder 本地工作区` / `qoder-local`）**：「大脑在云端 + 手脚在本机」，日常基于 `self_hosted` 免容器模式 **0 ms 冷启动**，100% 复用本机 Shell、文件、内网 MCP 与安全审批；临出门合盖前一键 **`☁️ 转云端继续`** 携带未提交脏改动上云续跑，归来 **`💻 拉回本地`** 按 SHA-256 三方合并落盘。
- **☁️ 云端同步工作区（`Qoder 云同步工作区` / `qoder-cloud-workspace`）**：以云端 **Agentic Storage**（`dsh-workspaces` / `/mnt/buckets/workspace`）为持久化真相源，支持通过 **「☁️ 云端工作区…」** 弹窗无需预先准备本地目录**直接新建纯云端工作区**，或**一键拉取手机/其他电脑已有的云端工作区**并自动注册至左侧边栏（以青色 **`☁️` 专属云朵图标**与本地 `📁` 文件夹工作区清晰区分）；发挥存算分离架构优势，通过 **「`📄 云端文件`」** 在线文件树与编辑器**无需创建或唤醒沙箱（0 冷启动、0 空转开销）**即可随时浏览、新建、在线编辑保存草稿及一键导入项目 **Skills / `AGENTS.md`**；同一工作区下 **多条会话（`1..N`）独立对话、实时共享云端文件**，本机镜像免唤醒沙箱按 `ETag + SHA-256` 双向增量同步。
- **🌐 安全联网问答（`Qoder Chat` / `qoder-chat`）**：零本机文件与终端暴露，免配第三方搜索凭据启用云端原生 `WebSearch` 与 `WebFetch`。

![大脑在云端思考规划，手脚在本机干活闯关](./docs/images/brain-in-cloud-hands-on-host.svg)

| 解耦方式 | 本地工作区（`📁`） | 云端同步工作区（`☁️`） | 原生 UI / 审批 / 插件兼容度 | 本机网络要求 |
| :---: | :---: | :---: | :---: | :---: |
| **零源码 Fork**（`cordis.patch.yml`） | **0 ms** 免容器本机直跑 + **`☁️ 转云端继续` ⇄ `💻 拉回本地`** | **Agentic Storage** 多会话共享 `/mnt/buckets/workspace` + **免沙箱双向同步** | **100% 原生复用** | **仅需 HTTPS 出向 + SSE**（免公网入站） |

---

## 目录

- [一、适用场景与插件选型](#一适用场景与插件选型)
- [二、能力全景地图与 DSH 原生能力对比](#二能力全景地图与-dsh-原生能力对比)
- [三、快速上手（安装、配置 PAT、云端工作区与端云接力）](#三快速上手安装配置-pat云端工作区与端云接力)
- [四、系统架构与核心协议设计](#四系统架构与核心协议设计)
- [五、二次开发、测试与发版指南](#五二次开发测试与发版指南)
- [六、常见故障排查速查](#六常见故障排查速查)

---

## 一、适用场景与插件选型

### 1. 典型使用场景

- **纯云端工作区与多会话/跨端共享协作（`Qoder 云同步工作区`）**：无需先在本地建文件夹或克隆 Git 仓库，直接点击 **「☁️ 云端工作区…」** 新建纯云端工作区（或一键拉取手机 App / 另一台电脑已创建的云端工作区）；会话 A 分析数据生成的汇总表持久化在云端 `/mnt/buckets/workspace`（即使沙箱回收也不丢失），同一工作区新开会话 B 可直接读取该汇总表撰写报告，且本机右侧文件树实时双向同步。
- **本地未提交代码的实时开发与单测闭环（`Qoder 本地工作区`）**：直接读写本机工作区尚未 `git commit` / `git push` 的代码，秒级运行本地测试与构建工具，无需配置代码仓库令牌（`QODER_GIT_TOKEN`）。
- **本地工作区端 ⇄ 云无缝接力（合盖出门不中断，开盖合并回本机）**：在本地工作区会话中途需要合上笔记本出门或开会时，一键点击 **`☁️ 转云端继续`**（或 `/handoff cloud`），携带未提交脏改动无缝切换到 Qoder 云端 Linux 沙箱独立续跑；归来点击 **`💻 拉回本地`**（或 `/handoff local`）将增量改动通过 SHA-256 三方冲突保护落盘回本机工作区（云端工作区因天然在云端运行与同步，会自动隐藏该接力按钮）。
- **企业内网与办公网 Browser Use 直连（持久化 SSO 登录态 + 端云混合挂载）**：内置零额外二进制体积的 **`local_browser`** 工具与 `/browser` 斜杠命令，通过 Node 原生 WebSocket CDP 驱动本机 Chrome / Edge（默认使用独立持久化 `~/.dsh/qoder-browser-profile`，支持 `/browser login` 一键弹出有头窗口扫码完成企业 SSO 登录并跨无头/有头会话持久保留 Cookie，亦支持 `QODER_CLOUD_AGENTS_BROWSER_CDP_URL` 附着外部浏览器）。不仅在 `Qoder 本地工作区` 下开箱即用，在 `Qoder 云同步工作区` 下也可一键点击 **`🌐 挂载本机浏览器`**（`/browser mount on`）开启**「云沙箱跑代码 + 本机浏览器探办公网」**混合模式；同时天然复用本机 VPN、内网数据库、容器及本地 MCP Server，内网凭据无需上传云端。
- **人机协同重构与长周期自驱**：完整保留 DeepSeek Harness 原生的文件树联动、权限审批弹窗、`Plan` 模式（先评审方案再解锁写操作）、`/goal` 多轮验证自驱、Skills 与子智能体（`subagent`）。
- **多模态截图排障与架构图分析**：支持在输入框直接粘贴或拖拽 `PNG / JPEG / WebP / GIF` 图片（自动识别模型 `is_vl` 视觉能力并在内联 Base64 与 Files API 间分流），本地工作区工具也可回传图片供模型核验 UI。
- **零本机暴露的安全联网问答（`Qoder Chat` 预设）**：仅启用 Qoder 云端原生 `WebSearch` 与 `WebFetch`，完全隔离本机文件系统与终端，无需额配第三方搜索 API Key 即可进行技术调研与文档检索。

### 2. Qoder 系列 DSH 插件选型对比

| 维度 | `@qoder-ai/dsh-agent-qoder-cloud-agents`<br>（**内核驱动 · 本仓库**） | `@qoder-ai/dsh-qoder-cloud-agents`<br>（[纯云端沙箱模式](https://github.com/QoderAI/dsh-qoder-cloud-agents)） |
| --- | --- | --- |
| **执行面位置** | **双工作区范式**：<br>① `📁 本地工作区`（默认本机直跑 + 按需一键转云端接力）<br>② `☁️ 云同步工作区`（云沙箱挂载 `/mnt/buckets/workspace` 多会话共享） | 全程 Qoder 云端托管容器（`/data/workspace`） |
| **代码同步方式** | ① 本地工作区：直改本机目录，接力时快照上云 + SHA-256 三方回流<br>② 云同步工作区：**Agentic Storage** 免唤醒沙箱 `ETag + SHA-256` 实时双向同步 | 挂载远端 Git `origin`，改完推送新分支 |
| **所需令牌** | **仅需 Qoder PAT**（云同步工作区与端云接力均无需 `QODER_GIT_TOKEN`） | Qoder PAT + `QODER_GIT_TOKEN` |
| **DSH 宿主版本** | `>=0.3.0-rc.1 <=0.3.0-rc.4 \|\| >=0.4.0-rc.1 <0.5.0-0` | `>=0.2.0-0 <0.4.0` |
| **最佳定位** | **主力本地 IDE 工作台 + 跨端/多会话云端持久化工作区 + 移动合盖接力** | 基于远端 Git 分支异步委派、自动推送远端分支的独立后台任务 |

> **Profile 路由互斥提醒**：本插件与 `@qoder-ai/dsh-qoder-cloud-agents` 均在 `ctx.llm` 上注册 `'qoder-cloud-agents'` 模型路由，**请勿在同一个 DSH Profile（例如 `web`）中同时启用两者**。如需双开并存，请使用下文 `qoder-harness` 将本插件运行在独立的 `qoder-web` Profile 与独立端口（如 `3180`）。

---

## 二、能力全景地图与 DSH 原生能力对比

插件通过声明式 Bundle 叠合将三个 Qoder 预设（`qoder-local`、`qoder-cloud-workspace`、`qoder-chat`）与 DSH 原版预设（`Standard`、`PTC`、`Chat`、`Minimal`、`Cordis`）运行在**同一个宿主进程**中：本地工作区在 `qoder-local` 下 **100% 复用 DSH 原生本地工具链与安全审批**，云端工作区在 `qoder-cloud-workspace` 下基于 **Agentic Storage** 实现多会话/多设备持久化文件共享与免沙箱双向同步；需要切回原版预设时无需卸载插件或重启服务。

![能力全景地图：Qoder Cloud Agents 内核驱动 vs DeepSeek Harness 原生能力](./docs/images/capability-map.svg)

| 能力域 / 具体能力 | DSH 原版预设<br>（`Standard` / `PTC` / `Chat`） | Qoder 本地工作区<br>（`qoder-local` · `📁`） | Qoder 云同步工作区<br>（`qoder-cloud-workspace` · `☁️`） | Qoder Chat<br>（`qoder-chat`） | 实现机制与差异说明 |
| --- | --- | --- | --- | --- | --- |
| **云端工作区新建、跨设备拉取与零沙箱在线编辑** | 不支持（仅支持绑定已存在的本地绝对路径目录） | 本地目录为主（可手动切至 `qoder-cloud-workspace` 同步上云） | **✦ 云端增益**<br>「`☁️ 云端工作区…`」·「`📄 云端文件`」零沙箱浏览与编辑 · 多会话共享 `/mnt/buckets/workspace` | 无工作区 | 单用户共享 `dsh-workspaces`（`stg_*`）存储池，按 `workspaces/<key>/` 隔离 `M` 个工作区；支持沙箱已回收状态下 `0` 沙箱创建/唤醒直连浏览、新建、`ETag` 乐观锁在线编辑保存（单文件上限 `2 MiB`） |
| **端云协同接力（合盖续跑 ⇄ 开盖回流）** | 不支持（本机合盖休眠后任务即挂起中断） | **✦ 云端增益**<br>`☁️ 转云端继续` · `🔄 同步进度` · `💻 拉回本地`（或 `/handoff`） | **天然云端常驻**<br>自动双向同步（自动隐藏冗余「转云端继续」） | 纯云端联网问答 | 本地工作区免 `QODER_GIT_TOKEN` 快照上云 + SHA-256 三方合并；云端工作区天然在云沙箱执行并经 `ETag + SHA-256` 免唤醒沙箱同步（冲突另存 `*.qoder-cloud-conflict`） |
| **模型目录、推理档位与失效回退** | DeepSeek 账号 / API Key 或自定义第三方供应商 | **✦ 云端增益**<br>实时 `/models` + `Auto` + 推理档位（`Low..Max`） | **✦ 云端增益**<br>同 `qoder-local` | **✦ 云端增益**<br>同 `qoder-local` | 按预设隔离模型菜单；历史会话持久化的模型在当前账号不可用时，发消息前自动对齐回退至可用档位 |
| **计费可观测与会话标题生成** | 本地统计输入/输出 Tokens；`session-title-llm` 调 LLM 起标题 | **✦ 云端增益 / ⇄ 桥接替换**<br>菜单显示倍率（`0.3×` / `0×`），底栏显示会话累计 **`Credits`** | **✦ 云端增益 / ⇄ 桥接替换**<br>同 `qoder-local` | **✦ 云端增益 / ⇄ 桥接替换**<br>同 `qoder-local` | 累计 `Credits` 按远端 `sessionId` 分桶单调累加（跨端云多次接力或沙箱过期续绑均自动汇总）；标题改用本地确定性生成 |
| **Shell、文件读写检索与多会话并发保护** | `Standard / PTC` 启用本机 `bash / pwsh`、`jobs`、`fs`、`fs-search` | **✓ 100% 原生继承**<br>直接操作本机工作区 | **✦ 云沙箱内置工具集**<br>操作 `/mnt/buckets/workspace` + FIFO 写锁串行保护 | **安全隔离（禁用）**<br>零本机暴露 | `qoder-local` 经 `local__*` 回环宿主机 `ctx.tools.execute`；`qoder-cloud-workspace` 同工作区多会话通过 FIFO 写锁 + `1.5s` VFS 落盘屏障 + `31s` 目录缓存屏障保障强一致 |
| **文档套件、产物展示、本机桌面操作（Computer Use）与插件管理** | `dsh-tool-document`（Office / PDF）、`present`、`dsh-cua`（`cua_run_code` 四级无障碍桌面操作）、`plugin-manager` | **✓ 100% 原生继承**<br>自动接入 `dsh-cua` + `/cua` 状态诊断与 REPL 重置 | **✦ 云沙箱工具链 + 按需混合挂载本机电脑操作**<br>一键 **`🖥️ 挂载电脑操作`** 回调本机 `cua_run_code` | **安全隔离（禁用）** | 深度复用 DSH 原生 `@deepseek-ai/dsh-cua`（L4 后台无障碍树直读触发零抢鼠标、按应用 Bundle ID 授权、窗口级截图对齐回传）；云工作区开启混合挂载后自动预载 `computer-use` 规范与 `cua` API 参考 |
| **规划与多轮自驱（`Plan`、`/goal`、`AGENTS.md`、`Skills`、`Todo`、`AskUser`）** | `Standard / PTC` 原生支持 | **✓ 100% 原生继承** | **✦ 项目指令与 Skills 自动挂载热注入**<br>支持 `/goal`、`AGENTS.md`、`.agents/skills` 与 `/workspace import-skill` | 仅纯对话问答 | 云工作区自动扫描项目内 `AGENTS.md`（≤ `32 KiB`）与 `.dsh/skills` / `.agents/skills` / `.qoder/skills`（总补充 ≤ `64 KiB`）按 SHA-256 指纹热更注入 `/mnt/buckets/workspace/...`，支持合盖离线自闭环执行与一键零沙箱导入本机全局 Skills |
| **MCP（本地 `stdio` / 企业内网）、子智能体、Team 与定时任务** | `dsh-mcp-manager`、`subagent`、`agent-team`、`schedule` | **✓ 原生继承（子代理走 `spawn`）** | 云沙箱环境执行（支持定时任务触发） | **安全隔离（禁用）** | `qoder-local` 下 `mcp__*` 自动转义为 `local__mcp__*` 直连本机 VPN 与内网服务 |
| **联网搜索、网页抓取与本机办公网 Browser Use** | 宿主 `dsh-tool-web`（需配置搜索凭据，无内置办公网 CDP 浏览器） | **✦ 云端增益 + 本机下探**<br>宿主 `dsh-tool-web` + **`local_browser`**（本机 Chrome/Edge CDP · 持久化 SSO） | **✦ 云端公网 + 按需混合挂载本机浏览器**<br>云沙箱原生联网 + 一键 **`🌐 挂载本机浏览器`** 下探办公网 | **✦ 云端增益**<br>免配 Key 启用云端 `WebSearch` + `WebFetch` | `local_browser` 流量 100% 从本机网卡/VPN 发出，复用 `~/.dsh/qoder-browser-profile` 企业 SSO Cookie（支持 `@e1` 交互快照与视觉截图回传）；`qoder-cloud-workspace` 开启混合挂载后同时启用 `agent_toolset_20260401 + local_browser` |
| **多模态图片输入与工具读图** | 取决于所选原生模型视觉能力 | **⇄ 桥接替换**<br>用户发图 + 本机工具回传图片 | **⇄ 桥接替换**<br>用户发图 + 读写工作区图片文件 | **⇄ 桥接替换**<br>用户发图（粘贴 / 拖拽） | 自动识别模型 `is_vl` 能力；单次最多 **60 张 / ≤ 32 MiB**（单张 ≤ 2 MiB 且内联累计 ≤ 10 MiB 走 Base64，超阈值自动走 Qoder Files API 上传 `file_id`） |
| **工作台 UI、安全审批、断点对账与分叉（`Fork`）** | Web / 桌面端 / 扫码远程工作台、`ui-approval`、JSONL 持久化、分叉 | **✓ 100% 原生继承 + 云端对账增强** | **✓ 原生文件树实时预览 + 过期会话自动续绑** | **✓ 原生继承** | 云端工作区文件同步落盘至本机托管镜像，DSH 右侧文件树与 Diff 面板零沙箱即时可看；远端沙箱超时归档后下一轮自动无感重建挂载同一云存储前缀 |

---

## 三、快速上手（安装、配置 PAT、云端工作区与端云接力）

### 1. 环境前置要求

- **Node.js**：`^24.22.3 || >=26.13.1`
- **DeepSeek Harness（`dsh`）**：`>=0.3.0-rc.1 <=0.3.0-rc.4 || >=0.4.0-rc.1 <0.5.0-0`（可通过 `dsh --version` 查看；安装或升级推荐版本：`npm install -g @deepseek-ai/dsh@0.4.0-rc.1`）
- **Qoder 个人访问令牌（PAT）**：在 [Qoder 控制台](https://qoder.com) 的 **Personal Access Tokens** 页面创建，形如 `pt-...`。

### 2. 安装插件（三种方式任选其一）

#### 方式 A：在 DSH Web / 桌面客户端界面安装（推荐）

1. 打开 DeepSeek Harness Web 页面或 Mac / Windows 桌面客户端；
2. 进入左下角 **「设置」→「插件」→「安装插件」**；
3. 直接输入 npm 包名 **`@qoder-ai/dsh-agent-qoder-cloud-agents`**（或从 [GitHub Releases](https://github.com/QoderAI/dsh-agent-qoder-cloud-agents/releases) 下载 `.tgz` 后填入本机绝对路径）；
4. 安装后列表中显示 **「Qoder Cloud Agents 内核驱动」**。

#### 方式 B：通过 `dsh plugin` CLI 安装到指定 Profile

```bash
dsh plugin --profile web add @qoder-ai/dsh-agent-qoder-cloud-agents@latest
```

#### 方式 C：使用内置 `qoder-harness` CLI 启动独立 `qoder-web` 守护实例

`qoder-harness` 会自动初始化独立的 `~/.dsh/profiles/qoder-web` Profile，不改动你原有的 `web` Profile 配置，适合多实例隔离或本地源码调试：

```bash
# 自检 dsh 版本与 PAT 配置状态
npx --package=@qoder-ai/dsh-agent-qoder-cloud-agents qoder-harness doctor --require-pat

# 后台启动独立 qoder-web 实例并执行 HTTP 就绪探活
npx --package=@qoder-ai/dsh-agent-qoder-cloud-agents qoder-harness up --profile qoder-web --port 3080

# 查看运行 PID、探活状态与日志路径 / 优雅停服
npx --package=@qoder-ai/dsh-agent-qoder-cloud-agents qoder-harness status --profile qoder-web --port 3080
npx --package=@qoder-ai/dsh-agent-qoder-cloud-agents qoder-harness down --profile qoder-web --port 3080
```

### 3. 配置 Qoder PAT 凭据

插件按以下优先级解析凭据：`~/.dsh/.env` / 进程环境变量 → `dsh-credentials` 凭据存储：

| 环境变量 | 必填 | 默认值 | 说明 |
| --- | :---: | --- | --- |
| `QODER_CLOUD_AGENTS_PAT` | 二选一 | — | 推荐显式变量名，形如 `pt-...` |
| `QODER_PAT` | 二选一 | — | 兼容通用令牌变量名，未设置 `QODER_CLOUD_AGENTS_PAT` 时自动读取 |
| `QODER_CLOUD_AGENTS_BASE_URL` | 否 | `https://api.qoder.com/api/v1/cloud` | 云端控制面地址（专有云或测试网关可按需覆盖） |
| `QODER_CLOUD_AGENTS_BROWSER_ALLOW_HOSTS` | 否 | — | 本机 `local_browser` 免审批办公网域名白名单（逗号或空格分隔，如 `*.corp.example.com,127.0.0.1`） |
| `QODER_CLOUD_AGENTS_BROWSER_CDP_URL` | 否 | — | 可选外部浏览器 CDP 端点（如 `http://127.0.0.1:9222`），未配置时默认托管 `~/.dsh/qoder-browser-profile` |
| `QODER_CLOUD_AGENTS_BROWSER_EXECUTABLE_PATH` | 否 | 自动探测本机 Chrome / Edge | 显式指定本机 Chromium 内核浏览器可执行文件路径 |
| `QODER_CLOUD_AGENTS_BROWSER_PROFILE_DIR` | 否 | `~/.dsh/qoder-browser-profile` | 本机浏览器持久化用户数据目录（跨会话保留企业 SSO 登录态，不与日常 Chrome 进程锁冲突） |

写入 `~/.dsh/.env` 并设置最小文件权限：

```bash
mkdir -p ~/.dsh
cat >> ~/.dsh/.env <<'EOF'
QODER_CLOUD_AGENTS_PAT=pt-<your-personal-access-token>
EOF
chmod 600 ~/.dsh/.env
```

> **生效提示**：修改 `~/.dsh/.env` 或通过 CLI 安装/升级插件后，请**重启 `dsh web` 后台进程**（或完全退出重开桌面客户端）；仅刷新浏览器页面不会重新加载 `.env`。

### 4. 日常使用说明

1. **按工作区类型与会话切换预设（Preset）**：
   - **📁 Qoder 本地工作区**（`qoder-local`，本地文件夹工作区默认）：启用全部本机工具、MCP、Skills、`Plan` 模式、`/goal`、安全审批与端云一键接力；
   - **☁️ Qoder 云同步工作区**（`qoder-cloud-workspace`，云端工作区自动默认）：工作区文件持久化在 Qoder `Agentic Storage`（云端挂载于 `/mnt/buckets/workspace`），支持无本地文件夹直接新建或跨设备拉取，同一工作区多会话实时共享文件并与本机托管镜像双向同步；
   - **Qoder Chat**（`qoder-chat`）：仅启用 Qoder 原生 `WebSearch` 与 `WebFetch` 联网问答，禁用一切本机文件与命令工具；
   - **原版预设（`Standard`、`PTC`、`Chat`、`Minimal`、`Cordis`）**：自动走你在 DSH 中配置的 DeepSeek 或第三方模型接口，不创建 Qoder 云端会话，也不消耗 Qoder Credits。
2. **模型档位、Credits 倍率与自动回退**：
   - 输入框右下角模型菜单与 `/model` 按当前预设自动过滤：Qoder 预设仅展示当前账号可用的 Qoder 模型及其计费倍率（如 **`Auto · Standard · 0.3×`**、**`Efficient · 0×`**）；
   - `Auto` 优先选用目录中的自动档位或默认模型，缺失时依次选用 `Standard`、轻量档位或最低倍率的非机密可用模型；当历史会话保存的旧模型在当前账号不可用时，发消息前会自动对齐回退至可用模型并刷新菜单；
   - 输入框底部实时显示当前会话的云端累计消耗（如 **`0.42 Credits`**），跨端云接力、刷新或重启恢复会话均单调累计，分叉会话独立统计。
3. **多模态图片与历史分叉（Fork）**：
   - 支持粘贴、拖入或选择 `PNG / JPEG / WebP / GIF`（每次最多 60 张、总计 ≤ 32 MiB；单张 > 2 MiB 或单次内联累计 > 10 MiB 时自动切换 Qoder Files API 上传 `file_id`）；
   - 点击任意历史消息「分叉（Fork）」会创建全新的独立云端会话，并仅在确认尚未投递首条消息时安全注入分叉点之前的对话上下文。

### 5. 云端同步工作区（免本地目录新建、跨设备拉取与多会话共享）

![云端同步工作区：1 用户 M 工作区 N 会话共享云端文件与免沙箱双向同步](./docs/images/cloud-synced-workspace.svg)

在新会话 Hero 栏右侧与左侧边栏底部均提供 **「`☁️ 云端工作区…`」** 可视化入口，同时支持在 Web、桌面端与 CLI 中使用 `/workspace` 斜杠命令：

| 操作入口（Web / Desktop 按钮） | 等价斜杠命令 | 触发动作与行为说明 |
| --- | --- | --- |
| **「`☁️ 云端工作区…`」弹窗 → 已有列表** | `/workspace list` | **零沙箱唤醒**直连 Qoder Agentic Storage（`dsh-workspaces` / `stg_*`）列出全部云端工作区及本机挂载状态（`已挂载本机` vs `仅在云端`） |
| **弹窗任意行点击「`📄 文件`」 / 会话栏点击「`📄 云端文件`」** | — | **存算分离 · 0 沙箱创建与 0 沙箱唤醒**：直连 `Agentic Storage` 浏览多级目录（即使 `仅在云端` 未挂载工作区或沙箱已回收也可直接打开）、新建文件、Markdown 预览及 `ETag` 并发冲突保护在线编辑保存（自动双写本机镜像并通知热沙箱刷新缓存） |
| **「`📄 云端文件`」→「`🧩 Skills 与项目指令`」标签页** | `/workspace skills` · `/workspace import-skill <名称>` | **零沙箱管理云工作区 `AGENTS.md` 与项目 Skills**：自动展示 `/mnt/buckets/workspace` 内已生效的项目指令与 Skills，并支持将本机 `~/.dsh/skills` 或 `~/.agents/skills` 中的全局 Skill 一键零沙箱同步进云工作区（下一轮自动热更云沙箱系统提示词） |
| **弹窗点击「`拉取并挂载`」** | `/workspace open <标识>` | 将手机端或其他电脑创建的云端工作区拉取到本机托管镜像 `~/Documents/deepseek-harness/cloud-workspaces/<key>`（**原样保留远端 `workspaces/<key>/` 前缀**），自动注册进左侧边栏并显示青色 **`☁️` 专属云朵图标** |
| **弹窗输入名称 →「`新建并打开`」** | `/workspace new <名称>` | **无需预先创建本地文件夹**（支持英文或中文名称），直接在云端初始化工作区并自动注册到左侧边栏，进入 **`Qoder 云同步工作区`** 新会话 |
| **侧边栏 `☁️` 工作区点击 `+` 新会话** | — | 在已绑定的云端工作区下新建任意多条会话时，**自动选中 `Qoder 云同步工作区` 预设并隐藏「转云端继续」**；各会话对话上下文独立，共享 `/mnt/buckets/workspace` 中的全部已保存文件 |
| **`🔄 同步文件`**（云工作区底栏/顶栏） | `/workspace sync`（或 `push` / `pull`） | 免唤醒沙箱按 `ETag + SHA-256` 执行本机镜像 ⇄ 云端 `Agentic Storage` 三方增量同步，并追平离线云端消息；双端并发冲突自动另存为 **`*.qoder-cloud-conflict`** |
| **`📊 状态`**（云工作区底栏/顶栏） | `/workspace status` | 查看当前工作区标识、存储池 `stg_*` 与前缀、云环境 ID、本机浏览器挂载态、已同步文件数、`epoch` 与多会话写锁排队状态 |
| **`🌐 挂载本机浏览器` ⇄ `🌐 本机浏览器: 已挂载`**（云工作区底栏/顶栏） | `/browser mount [on\|off]` · `/workspace browser [on\|off]` | 在线混合挂载：保持代码与 Shell 在云沙箱 `/mnt/buckets/workspace` 执行，同时向当前会话挂载本机 `local_browser` 工具下探办公网/SSO 页面；关闭后即恢复 0 本机依赖的纯云端合盖自治模式 |
| **`🔑 办公网登录`**（已挂载时显示） | `/browser login [url]` | 在本机弹出有头浏览器窗口（复用 `~/.dsh/qoder-browser-profile`），扫码完成企业 SSO 登录后持久保存 Cookie，后续无头/有头调用自动复用登录态 |
| **`🖥️ 挂载电脑操作` ⇄ `🖥️ 电脑操作: 已挂载`**（云工作区底栏/顶栏） | `/cua mount [on\|off]` · `/workspace cua [on\|off]` | 在线混合挂载本机 **Computer Use**（DSH 原生 `dsh-cua` 四级无障碍引擎）：代码在云沙箱 `/mnt/buckets/workspace` 执行，同时允许云端推理回调本机 `cua_run_code` 操作桌面应用并回传窗口截图（可与 `🌐 本机浏览器` 同时挂载；支持 `/cua status` 权限自检与 `/cua reset` 释放键鼠/重置 REPL） |

**同步配额与安全边界**：
- **零工作树污染**：同步基线清单（`<key>.json`）与跨设备显式前缀绑定表（`_bindings.json`）集中存储在 `~/.dsh/storages/qoder-cloud-workspaces/`，绝不写入用户项目目录或污染 `git status`。
- **精确配额与私密围栏**：自动遵循 `.gitignore`（非 Git 目录自动递归扫描），强制过滤 `.git`、`node_modules`、构建缓存目录、`.env` / `.env.*` / `*.pem` / `*.key` 等私密文件及大型音视频归档；单文件自动同步上限 **`32 MiB`**（Agentic Storage 对象路径上限 **`1,024 Bytes`**）。

### 6. 本地工作区端 ⇄ 云无缝接力（合盖转云端继续 ⇄ 开盖拉回本地）

![端云无缝接力：合盖转云端继续，开盖安全拉回本地](./docs/images/local-cloud-handoff.svg)

在**纯本地工作区（左侧显示 `📁` 文件夹图标，`Qoder 本地工作区` / `qoder-local`）**会话中，**输入框左下角工具栏**与**会话顶栏右上角**提供端云接力入口，同时支持 `/handoff` 斜杠命令：

| 操作入口（Web / Desktop 按钮） | 等价斜杠命令 | 触发动作与行为说明 |
| --- | --- | --- |
| **`☁️ 转云端继续`** | `/handoff cloud [续跑任务说明]` | 打包当前本机工作区（含未提交脏改动）上传至 Qoder 云端 Linux 沙箱会话，注入本地对话摘要后立即在云端启动/继续执行；**看到切换提示后即可直接合上电脑盖子** |
| **`🔄 同步进度`**（云端托管态显示） | `/handoff sync` | 电脑开盖唤醒或重连网络后，拉取并追平合盖离线期间云端沙箱产生的全部助手回复、工具轨迹与 `Credits` 消耗 |
| **`💻 拉回本地`**（云端托管态显示） | `/handoff local [后续本机指令]` | 驱动云端沙箱导出相对上云基线的精确增量包（`DeliverArtifacts`），下载并在本机执行 **SHA-256 三方合并落盘**，无缝切回 `self_hosted` 本机执行模式 |
| 会话顶栏 / 输入框胶囊状态标签 | `/handoff status` | 查看当前执行位置（`local` 或 `cloud`）、绑定的远端 `sessionId`、基线工作区路径与最近一次同步时间 |

**工作区快照边界与安全合并保证**：
- **免 Git 推送、零私密泄漏过滤**：打包器优先遵循 `git ls-files --cached --others --exclude-standard`（非 Git 目录自动退化为目录扫描），强制剔除 `.git`、`node_modules`、`dist`/`build`/`.next`/`target`、Python 虚拟环境、`.env` / `.env.*` 私密环境文件（保留 `.env.example` / `.env.sample` / `.env.template`）、大型归档与音视频文件（`.zip`、`.tgz`、`.mp4`、`.mov` 等）以及超过 **`256 KiB`** 的图片/PDF/字体等二进制静态资产（回流本机时这些本地资产原封不动保留）。
- **明确配额上限**：单次快照最多 **`5,000` 个文件**、单源码文件 **≤ `8 MiB`**、未压缩累计 **≤ `96 MiB`**、Gzip 压缩归档 **≤ `28 MiB`**。
- **三方冲突零覆盖保护**：每个上云文件均记录基线 `SHA-256` 清单。拉回本地时：若本机文件未在合盖期间被改动，直接应用云端新增/修改/删除；若同一路径在本机与云端**被同时修改且内容不同**，本机文件保持原样不动，云端修改版自动并排保存为 **`<原文件名>.qoder-cloud`** 并在会话中列出冲突清单供开发者比对。同时严格拦截路径穿越（`..`）、`.git/` 写入与符号链接逃逸。

---

## 四、系统架构与核心协议设计

![系统分层与手脑分离总体架构](./docs/images/architecture-overview.svg)

### 1. 三层架构边界

1. **本地交互与会话宿主层（`@deepseek-ai/dsh-base` + Web / Desktop 前端壳）**
   - Web 工作台与桌面端共享同一套单进程 Cordis 服务容器，完整保留 `dsh-session` 本地 JSONL 事件账本、`ui-tool` 工具卡片、`ui-jobs` 后台任务面板与历史节点分叉。
   - 前端注入脚本（[`src/web.ts`](./src/web.ts) + [`src/model-picker.ts`](./src/model-picker.ts)）在浏览器侧按会话预设实时过滤模型目录，并在输入框工具栏与会话顶栏挂载端云接力控件及会话级 `Credits` 计量组件。
2. **内核驱动与协议桥接层（`@qoder-ai/dsh-agent-qoder-cloud-agents`）**
   - 通过 `ctx.agents.setFactory` 注册统一 `QoderCloudAgentLoop`，在同一进程内同时承载两个 Qoder 预设与全部 DSH 原生预设（无预设标记的旧原生历史会话在恢复或冷分叉时自动切回 `standard`，绝不误路由至云端）。
   - 负责宿主 `ctx.tools` 到云端 `type: "custom"` 工具契约的 Schema 归一化、保留工具名双向编解码、步间 SHA-256 指纹热更、SSE `event_deltas` 增量投影、崩溃回执对账以及 `self_hosted ⇄ cloud` 端云工作区接力编排。
3. **云端控制面 × 双模执行面（日常本机 0 ms 直跑 + 按需云沙箱托管）**
   - **日常手脑分离（默认 `self_hosted`）**：两个 Qoder 预设共用 `{"type": "self_hosted"}` 环境与禁用内置工具集（`agent_toolset_20260401.default_config.enabled = false`）的基座 Agent，零云容器开销；仅 `qoder-chat` 会话在会话级通过 `enabled_tools` 精确开启 `['WebSearch', 'WebFetch']` 并做响应快照反向校验；`qoder-local` 的工具调用全部回环至宿主机 `ctx.tools.execute`，完整经过 `dsh-sandbox-policy` 路径围栏与 `ui-approval` 弹窗审批。
   - **按需云端沙箱托管（显式 `/handoff cloud`）**：仅当开发者主动触发「转云端继续」时，驱动才为当前会话绑定托管 `cloud` 环境会话，开启云沙箱内置工具集（`agent_toolset_20260401`，`always_allow` 自闭环执行）并卸载全部宿主机 `custom` 工具，使云端容器在本机完全休眠断网后仍能独立完成编码与测试；触发「拉回本地」后立即归档云沙箱会话并切回 `self_hosted` 模式。

### 2. 单轮会话、Custom Tool 回环与容错时序

![单轮对话、本地 Custom Tool 回环与动态热更新时序](./docs/images/turn-tool-lifecycle.svg)

- **三段式会话契约与先订阅后投递**：
  1. `POST /sessions`：绑定目标 `environment_id` 与 `baseAgentId`，拿到远端 ID 后立即通过 `onCreated` 落盘本地绑定记录；
  2. `POST /sessions/{id}`（携带 `x-qoder-beta: session-agent-patch-2026-07-21`）：写入当前会话的 `model`、`system` 与预设工具集，并严格校验服务端返回的快照；
  3. 先打开 `GET /sessions/{id}/events/stream`（启用 `event_deltas: ['agent.message', 'agent.thinking']`）确认 HTTP 流握手就绪，再调用 `POST /sessions/{id}/events` 投递 `user.message` 或 `user.custom_tool_result`，彻底消除首包竞态漏事件窗口。
- **SHA-256 指纹步间按需热更**：每个推理 Step 启动前收集最新 `(model, reasoningEffort, systemPrompt, customTools, webOnly)` 计算 SHA-256 指纹；仅在进出 `Plan` 模式、动态加载 Skill 或切换模型档位导致指纹变化时才发起 `POST /sessions/{id}` 热更。
- **保留工具名 `local__*` 双向透明编解码**：Qoder 服务端禁止客户端 `custom` 工具使用内置保留名（如 `bash`、`read`、`WebSearch`、`advisor`、`VideoGen`、`video_gen` 等 19 个大小写不敏感名称）及 `mcp__` 前缀。[`src/tools-bridge.ts`](./src/tools-bridge.ts) 出向自动编码为 `local__<name>`（并对字面量 `local__` 前缀做对称转义），[`src/event-projector.ts`](./src/event-projector.ts) 入向自动解码还原；遇到未知或已卸载工具时兜底回传 `is_error: true`，防止云端会话死锁在 `requires_action`。
- **幂等回执账本与断点续连**：[`src/remote-delivery.ts`](./src/remote-delivery.ts) 在本地会话事件流中持久化远端绑定、待回传工具结果及幂等键；进程崩溃或网络中断重启后，先通过 `listSessionEvents` 核对远端回执，未送达时复用原幂等键补发、已送达则直接跳过，绝不重复执行有副作用的本机工具。

### 3. 端 ⇄ 云会话接力与增量回流协议

- **单本地会话跨双模远端会话接棒**：由于 Qoder Cloud Managed API 的 `environment_id` 在单远端会话生命周期内不可原地变更，[`src/handoff-state.ts`](./src/handoff-state.ts) 在同一条本地 DSH JSONL 会话上维护持久化的 `HandoffTracker` 状态机与 `qoderCloudAgentsHandoff` 实时前端投影（分叉会话自动隔离），在切换执行面时携带 `<local-to-cloud-handoff>` / `<cloud-to-local-resumed>` 上下文摘要平滑切换底层绑定的远端 `sessionId`。
- **自包含工作区注入与 `DeliverArtifacts` 增量回流**：[`src/handoff-workspace.ts`](./src/handoff-workspace.ts) 将本机快照归档与自包含的 Python 3 辅助脚本（`qoder-handoff.py`）经 Files API 挂载至云端容器 `/mnt/session/uploads/`；云端沙箱首步执行 `unpack` 解压工作区并记录基线清单，回流时执行 `export` 计算相对基线的精确新增/修改包与删除列表，通过内置 `DeliverArtifacts` 工具发出 `agent.artifact_delivered` 事件供本机下载校验与三方合并。
- **跨会话单调 Credits 账本（`stateVersion: 2`）**：[`src/credits.ts`](./src/credits.ts) 按 `remoteSessionId` 分桶维护各远端会话的高水位累计快照，使 `本地 self_hosted → 云端沙箱 → 本地 self_hosted` 往返接力或云工作区沙箱超时重建后的总 `Credits` 精确连续累加，同时向后兼容早期无作用域快照记录。

### 4. 云端同步工作区与多会话协同协议（`1 User : M Workspaces : N Sessions`）

- **单存储池多工作区前缀隔离**：[`src/agentic-storage.ts`](./src/agentic-storage.ts) 自动启用 `/extensions/agentic_storage`（携带 `x-qoder-beta: extensions-agentic-storage-2026-11-23`），按用户复用单一 `dsh-workspaces`（`stg_*`，100 GiB OSS Agentic Bucket）存储空间，将 `M` 个工作区映射至各自独立的 `workspaces/<workspaceKey>/` 前缀，并在云端沙箱环境中以 `qoder-agentic-storage` Bucket Volume 按需挂载到统一的 `/mnt/buckets/workspace` 目录。
- **跨设备原样前缀绑定与免沙箱预览**：[`src/cloud-workspace-catalog.ts`](./src/cloud-workspace-catalog.ts) 通过 Host Typert RPC 服务（`ctx.qoderCloudWorkspaces`）向前端暴露 `boundWorkspaces / list / openOrCreate`：从其他设备拉取已有 `workspaces/<remoteKey>/` 或直接新建纯云端工作区时，在 `_bindings.json` 中将本机托管镜像目录显式绑定至原远端 `workspaces/<remoteKey>/` 前缀（绝不按新机器路径重算哈希），并在注册进 `ctx.workspaceRegistry` 前通过 16 并发 HTTP 流完成首次拉取，使 DSH 右侧文件树无需唤醒云沙箱即可秒开浏览全部云端文件。
- **多会话 FIFO 写锁与双层 FUSE VFS 缓存一致性屏障**：[`src/cloud-workspace-sync.ts`](./src/cloud-workspace-sync.ts) 中的 `CloudWorkspaceCoordinator` 按 `workspaceKey` 维护进程内 FIFO 回合写锁（不同工作区 `M` 完全并行；同一工作区内的 `N` 条会话串行执行写入回合），并针对云沙箱 `rclone` 挂载层（`VFSWriteBack: 1s`、`DirCacheTime: 30s`、`VFSCacheMode: full`）内置双层屏障：
  1. **回合后 `1.5s` VFS 落盘屏障**：等待沙箱内核写回 OSS 后再执行 `ETag + SHA-256` 增量回拉并递增 `epoch`，即使中途取消回合也会尽力拉回已提交文件；
  2. **热沙箱 `31s` 外部变更目录缓存屏障**：通过 `mutationGen` 精确追踪本机 `fs.watch`、`/workspace sync` 或兄弟会话产生的新写入——纯连续对话零等待（`0 ms`），仅当距离同一热沙箱上一轮结束不足 `31s` 且期间确有外部写入落入 OSS 时，自动等待剩余 `DirCacheTime` 窗口令 FUSE 完成 `PROPFIND + ETag` 失效重验，杜绝读到陈旧目录或旧文件缓存。

---

## 五、二次开发、测试与发版指南

### 1. 源码目录与模块职责

| 路径 | 核心职责 |
| --- | --- |
| [`cordis.patch.yml`](./cordis.patch.yml) | 声明式 Bundle 补丁：停用默认 `agent-loop`，保留原生 DeepSeek 适配器，注册 `qoder-local`、`qoder-cloud-workspace` 与 `qoder-chat` 预设 |
| [`src/index.ts`](./src/index.ts) | `QoderCloudAgentLoop` 服务入口：多源凭据解析、客户端缓存、`qoderCloudWorkspaces` Typert 服务、`/handoff` 与 `/workspace` 命令挂载及 `AgentFactory` 注册 |
| [`src/agent.ts`](./src/agent.ts) / [`src/inbox.ts`](./src/inbox.ts) / [`src/assistant-stream.ts`](./src/assistant-stream.ts) | `QoderCloudAgent` 回合/步骤状态机、云同步工作区写锁执行与过期会话自动续绑、本地端云接力编排、并发工具调度与取消联动 |
| [`src/agentic-storage.ts`](./src/agentic-storage.ts) / [`src/cloud-workspace-sync.ts`](./src/cloud-workspace-sync.ts) / [`src/cloud-workspace-catalog.ts`](./src/cloud-workspace-catalog.ts) / [`src/cloud-workspace-skills.ts`](./src/cloud-workspace-skills.ts) / [`src/cloud-workspace-remote-spec.ts`](./src/cloud-workspace-remote-spec.ts) / [`src/workspace-command.ts`](./src/workspace-command.ts) | 免沙箱 Agentic Storage HTTP 客户端、零沙箱目录浏览与 `ETag` 乐观锁在线编辑保存、云工作区 `AGENTS.md` / 项目 Skills 自动发现与本机全局 Skills 一键导入、`ETag + SHA-256` 三方双向同步（`*.qoder-cloud-conflict`）、多会话 FIFO 写锁与 VFS 缓存屏障协调器、Typert RPC 定义及 `/workspace` 命令 |
| [`src/handoff-workspace.ts`](./src/handoff-workspace.ts) / [`src/handoff-state.ts`](./src/handoff-state.ts) / [`src/handoff-command.ts`](./src/handoff-command.ts) | 本地工作区脏快照打包过滤、云端 `qoder-handoff.py` 增量导出脚本、SHA-256 三方冲突保护落盘、持久化状态投影与 `/handoff` 命令 |
| [`src/client.ts`](./src/client.ts) | Qoder Cloud Agents SDK 封装：`self_hosted` / `cloud` / Bucket Volume 云工作区环境管理、Files API、`/models` 自动选模回退、三段式建连与 SSE 流 |
| [`src/model-catalog.ts`](./src/model-catalog.ts) | `ctx.llm` 模型目录适配器：同步 `/models`、计算倍率标签、对齐失效持久化模型选择及辅助单轮流式兜底 |
| [`src/preset-routing.ts`](./src/preset-routing.ts) / [`src/preset-model.ts`](./src/preset-model.ts) | Qoder 预设与原生预设的供应商准入守卫、双路独立模型记忆与无标记历史会话自动恢复 |
| [`src/model-picker.ts`](./src/model-picker.ts) / [`src/web.ts`](./src/web.ts) / [`src/credits.ts`](./src/credits.ts) | 浏览器端按会话过滤模型选择器、「`☁️ 云端工作区…`」弹窗、侧边栏与 Hero 专属 `☁️` 云朵图标、同步/接力交互胶囊及跨远端会话 `Credits` 累计投影（打包为 `lib/model-picker.iife.js`） |
| [`src/tools-bridge.ts`](./src/tools-bridge.ts) | 工具 JSON Schema 归一化、`local__*` 保留工具名双向编解码、128 项工具上限校验与会话状态 SHA-256 指纹 |
| [`src/event-projector.ts`](./src/event-projector.ts) | SSE `event_deltas` 增量对齐、云端内置工具与 `DeliverArtifacts` 产物事件投影、游标失效历史回补及 `stop_reason` 映射 |
| [`src/remote-delivery.ts`](./src/remote-delivery.ts) / [`src/runtime-context.ts`](./src/runtime-context.ts) | 本地-云端会话绑定持久化、工具回执幂等恢复与 `inspectRemoteSessionLineage` 分叉血缘隔离 |
| [`src/managed-content.ts`](./src/managed-content.ts) | 用户消息与工具结果中的多模态图片预算控制（内联 Base64 vs Qoder Files API 上传） |
| [`src/local-browser-tool.ts`](./src/local-browser-tool.ts) / [`src/browser-command.ts`](./src/browser-command.ts) | 零额外依赖本机办公网 CDP Browser Use 引擎（持久化 `~/.dsh/qoder-browser-profile` 无头/有头无缝切换 + 外部 CDP 附着、`@e1` 交互快照、视觉截图回传、`tools/pre-execute` 域名审批与元数据/Cookie 防泄漏围栏）及 `/browser` 命令 |
| [`src/local-cua.ts`](./src/local-cua.ts) | DSH 原生 `@deepseek-ai/dsh-cua` Computer Use 桥接层：系统权限（辅助功能/屏幕录制）与视觉模型探针、云工作区 `computer-use:dsh-cua` API 参考与安全规范热注入、取消/异常按住键鼠自动释放及 `/cua` 斜杠命令 |
| [`src/bin.ts`](./src/bin.ts) | `qoder-harness` 运维 CLI（`up`、`status`、`down`、`web`、`install`、`doctor`） |
| [`locale/zh.json`](./locale/zh.json) / [`locale/en.json`](./locale/en.json) | DSH 插件管理器 `meta.title` / `meta.description` 多语言元数据清单 |
| [`tests/*.test.ts`](./tests) | 11 个单元与真实 Cordis + `dsh --dump-config` + Agentic Storage 多会话并发同步 + Python 3 端云归档往返集成测试套件（178 项离线确定性用例） |

### 2. 本地开发、构建与必过质量门禁

任何代码、配置或文档改动在提交前必须通过以下全部 4 项检查：

```bash
# 1. 安装严格锁定的依赖（锁文件必须仅包含公网 registry.npmjs.org 地址）
npm ci

# 2. 命名与锁文件规范门禁（严禁使用三字母缩写，详见 AGENTS.md）
npm run check:naming

# 3. TypeScript 严格类型检查
npm run typecheck

# 4. 构建产物（tsc 类型产物 + tsdown Node ESM 与浏览器 IIFE 打包 -> lib/）
npm run build

# 5. 运行全量单元与 Cordis 集成测试
npm test
```

本地端到端热更联调（使用独立 `DSH_HOME` 或独立 `qoder-web` Profile，不污染日常环境）：

```bash
# 一键编译 -> 打包覆盖安装至 qoder-web -> 平滑重启后台进程 -> HTTP 探活验收
node ./lib/bin.js up --profile qoder-web --port 3180 --no-open
node ./lib/bin.js status --profile qoder-web --port 3180
```

> 仓库内置 [`AGENTS.md`](./AGENTS.md)、[`CLAUDE.md`](./CLAUDE.md) 与 [`llms.txt`](./llms.txt) 自举规范。任何 Coding Agent 接手开发时应先阅读 [`AGENTS.md`](./AGENTS.md)，且**切勿在自动化回合中执行前台阻塞的 `qoder-harness web`**（始终使用非阻塞的 `up / status / down`）。

### 3. 核心架构不变量（修改代码前必读）

1. **命名策略（由 [`scripts/check-naming.mjs`](./scripts/check-naming.mjs) 强制拦截）**：源码、注释、文档、SVG、环境变量与提交说明中严禁出现由 Qoder Cloud Agents 首字母组成的三字母缩写；统一书写 `Qoder Cloud Agents`、`qoder-cloud-agents` 或 `QODER_CLOUD_AGENTS_`；`package-lock.json` 严禁混入内网镜像源 URL。
2. **默认零云容器与显式沙箱接力边界**：基座 Agent 必须在 `self_hosted` 环境上保持 `agent_toolset_20260401: { default_config: { enabled: false } }`；`qoder-chat` 会话仅可在会话补丁上显式启用 `WebSearch` 与 `WebFetch` 且不得混入任何本地 `custom` 工具；仅当用户在 `qoder-local` 中显式触发 `/handoff cloud` 时，才切换至独立的托管 `cloud` 环境会话启用内置沙箱工具集并同时清空本地 `custom` 工具定义。
3. **上游 `dsh` 升级 SOP**：扩大 `engines.dsh` 与 `peerDependencies` 兼容范围前，需在目标版 `dsh` 下实测 `--dump-config` 预设完整性、双路对话、端云往返接力、无预设旧历史恢复与会话分叉。
4. **自动化发版流水线（[`.github/workflows/publish.yml`](./.github/workflows/publish.yml)）**：升级 `package.json` 与 `package-lock.json` 版本号并合入 `main` 后，推送 `v<version>` Tag 或在 GitHub Actions 手动运行 **Publish to npm** 工作流，即可自动完成四道质量门禁、发布 `@qoder-ai/dsh-agent-qoder-cloud-agents` 至 npm（含 provenance 签名）并同步创建附带 `.tgz` 离线安装包的 GitHub Release。

---

## 六、常见故障排查速查

| 现象 / 报错信息 | 根因定位 | 处理方式 |
| --- | --- | --- |
| 安装提示 `与 DSH 0.2.x 不兼容`（要求满足 `engines.dsh`） | 本机 `dsh` 版本过旧，或安装了超出已验证范围的预览版 | 执行 `npm install -g @deepseek-ai/dsh@0.4.0-rc.1` 升级（确保 CLI 与桌面端同为 `0.4.x`）后重启 `dsh` |
| `Qoder Cloud Agents 401 api_error: invalid pt-token` 或提示缺少 PAT | `~/.dsh/.env` 未配置有效令牌、令牌过期，或令牌与 `QODER_CLOUD_AGENTS_BASE_URL` 网关环境不匹配 | 在 [Qoder 控制台](https://qoder.com) 重新签发 PAT 更新至 `~/.dsh/.env`，并**重启后台 `dsh` 进程** |
| 修改了 `~/.dsh/.env` 或升级插件后界面行为未更新 | 仅刷新了浏览器，后台 `dsh` 进程仍在内存中运行旧配置 | 重启 `dsh web` 进程，或执行 `npx qoder-harness up --port 3080` 平滑重启 |
| 启动或选模时报 `'qoder-cloud-agents'` provider 冲突 | 同一 Profile 同时启用了本插件与 `@qoder-ai/dsh-qoder-cloud-agents` | 在「设置 → 插件」中停用其中一个，或用 `--profile qoder-web --port 3180` 分离运行 |
| 点击 `☁️ 转云端继续` 提示工作区文件数或体积超出上限 | 工作区中存在未被 `.gitignore` 忽略的自建编译产物或超大临时数据目录（超出 `5,000` 文件或 `96 MiB` 源码累计上限） | 将临时产物或大体积数据目录加入项目 `.gitignore` 后重新点击 `☁️ 转云端继续` |
| 模型下拉菜单仅显示无倍率的 `Auto` 占位项 | 启动瞬间本机离线或访问 `api.qoder.com` 超时，触发离线回退目录 | 检查本机到 `https://api.qoder.com/api/v1/cloud/models` 的 HTTPS 连通性后重试 |

---

## 许可证

[MIT](./LICENSE)
