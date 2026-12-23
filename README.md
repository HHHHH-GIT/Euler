<div align="center">

<img src="docs/images/euler-logo.svg" width="76" height="76" alt="Euler — 3D Euler Helix Logo" />

# Euler

**<i>e</i><sup><i>iπ</i></sup> + 1 = 0 · 内置 Pi 内核的多智能体桌面工作台 · Expert Mode 多路径并行 DAG 编排 · 混合子代理 · 本地长期记忆**

*A calm, self-contained multi-agent coding workbench powered by [Pi Coding Agent](https://github.com/earendil-works/pi), uniting HPD-inspired Expert Mode DAG orchestration, live-streaming hybrid subagents, Codex-V2-style local long-term memory, lossless turn revert, and zero-AI programmatic migration from Claude Code, Codex & Antigravity.*

[![CI](https://github.com/HHHHH-GIT/Euler/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/HHHHH-GIT/Euler/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-2563eb.svg)](LICENSE)
[![Platform: Windows](https://img.shields.io/badge/Platform-Windows%2010%2F11-0f172a.svg)](#安装与快速开始)
[![Pi SDK](https://img.shields.io/badge/Pi%20SDK-v1.9.0-10b981.svg)](package.json)

</div>

---

## 为什么叫 Euler？（<i>e</i><sup><i>iπ</i></sup> + 1 = 0）

| 符号 | 含义 |
| :---: | :--- |
| **`e`** | **Euler** — 本产品名，也是统领多模型与多智能体工作流的工作台本体 |
| **`π`** | **Pi 内核** — 底层内置 `@earendil-works/pi-coding-agent` 执行引擎 |
| **`i`** | **`for i`** — 数学里的虚数单位，更是程序员最高频的循环变量，象征 Agentic Loop 与持续迭代 |
| **`0 / 1`** | **二进制** — 整个计算机与软件大厦的根基，代表化繁为简的确定性工程 |

> 应用图标取自欧拉公式 $e^{i\theta} = \cos\theta + i\sin\theta$ 在三维空间沿实轴展开的**三维欧拉螺旋线**。

---

## 界面预览 / Screenshots

| 专家模式 · 任务计划 | 按需查看依赖图 |
| :---: | :---: |
| ![Expert Mode Workspace](docs/images/expert-mode-hero.png) | ![Expert Mode DAG Graph](docs/images/expert-mode-dag.png) |

| 动态飘带光晕引导页 | 三模式模型接入与一键拉取 |
| :---: | :---: |
| ![Welcome Onboarding](docs/images/onboarding-welcome.png) | ![Custom Relay Model Fetch](docs/images/onboarding-relay.png) |

| 10 个官方 OAuth 厂商授权 | 权限模式与按加权额度控制的子代理 |
| :---: | :---: |
| ![Official OAuth Login](docs/images/onboarding-oauth.png) | ![Permissions & Subagents](docs/images/settings-subagents.png) |

| 自带 Pi 内核的无边框独立安装包（支持便携隔离安装） |
| :---: |
| <img src="docs/images/installer-ui.png" width="560" alt="Custom Frameless WPF Installer" /> |

---

## 核心特性 / Features

- **专家模式 V5 与任务验收**
  - 在输入框旁开启「专家模式」。开关只影响当前会话，与普通 `/plan` 互斥。新会话默认关闭，可在设置中更改。分叉继承模式。切换会话或关闭开关不会终止任务，停止请使用任务面板里的「停止执行」。
  - 点击 `＋` 上传附件，搜索内置命令、技能和扩展命令。也可以直接输入 `/` 或 `$`。任务计划跟随发起该计划的消息，默认显示列表，可按需查看依赖图和子代理执行记录。向上滚动可暂停跟随。
  - 批准计划后，执行配置随任务保存。节点验收优先使用独立模型，其次使用轻量模型和会话模型。同一路径默认复用独立的只读验收代理。换步骤会重新下发完整契约，也可以在设置里限制为同一步骤复用。命令加审查模式先执行约定命令，再审查契约，没有命令的步骤只审查。仅命令模式要求每步都有命令。仅审查模式跳过验收命令。
  - 默认放行阈值为 80 分。必要检查失败、证据不足或存在阻断问题时无法放行。低分且无明确失败时先补证，再交独立专家仲裁。共享契约对齐与最终集中修复分别计数，默认各两轮。总审与修复由不同代理负责。总审通过仅余轻微问题或建议时直接交付并列明遗留项。单步骤已覆盖全部验收条件且无遗留问题时复用结果。
  - 并行任务在干净且已有提交的 Git 仓库中可使用 Worktree 隔离。总验收通过后才应用补丁，不移动用户 HEAD。复核会沿用同一集成工作树。共享工作区按文件范围调度，串行及共享执行的改动会直接落盘，暂停后需要检查本地文件。
  - 新计划分开验证节点、集成与最终交付。用户输入「继续」「继续执行」或「继续验收」可回到原任务。服务恢复后可单独重试验收，等待决策时可在卡片中回复。历史 V2 计划只读。
  - 新计划采用高度自治。批准后默认累计 120 分钟、500 万加权 Token，达到任一上限后停止新增派发。临时网络故障自动退避和探测，涉及越权、不可逆操作、额外付费或重大需求冲突仍需用户决定。
  - [V5 使用与证据说明](docs/expert-mode-v5.md) · [全新会话实测步骤](docs/expert-v5-field-test.md) · [离线回放用例](tests/hpd-next.test.mjs)。
  - 历史版本 [V4 执行与验收说明](docs/expert-mode-v4.md) · [桌面端付费实测指南](docs/expert-v4-field-test.md)。新版实测由用户发起。
  - [V3 执行与恢复说明](docs/expert-mode-v3.md)介绍权限、重试、证据存储和独立验收方法。
- **三步引导向导 & 零 AI 三方无感迁移**
  - **动态飘带光晕欢迎页**：GPU 加速多层柔光丝带与浅/深色自适应磨砂界面。
  - **三模式模型登录**：支持 **10 个官方 OAuth 订阅账号**（Anthropic / OpenAI / OpenAI Codex / Google / GitHub Copilot / Kimi / xAI / OpenRouter / Meta / Radius）、**官方 API Key 自动解锁支持模型**，以及**自定义中转站一键拉取模型列表**（兼容 OpenAI `/models`、Anthropic `/v1/models`、Gemini `/v1beta/models` 并支持手填兜底）。
  - **纯本地程序化迁移**：自动识别 **Claude Code / Antigravity / Codex** 的环境变量与目录联接，不消耗任何模型额度，将三方会话（完整保留用户提问、助手回复、思维链与严格配对的 `toolCall ↔ toolResult`，导入后可直接续聊）、`SKILL.md` 用户技能与通用 MCP 服务（自动过滤 Codex 内部专用服务）经复选确认后无损迁移至 Euler。
- **混合多引擎子代理（[pi-hybrid-subagents](packages/pi-hybrid-subagents)）**
  - 支持进程内 Pi 子代理（`scout` / `planner` / `reviewer` / `oracle` / `worker`）与外部 `codex-cli` / `claude-cli` 子代理并行运行，右侧工作台实时流式预览思维链、工具输出、产物清单与 Git 差异，支持直接追问引导与手动终止。
  - **纯加权 Token 预算控制**：取消默认轮次硬限制，按 `input + cacheWrite + 0.1 * cacheRead + 4 * output` 统计加权消耗；通过**临时尾注（不写入历史、保护前缀缓存）**实现 85% 软交接与 100% 硬暂停，仅在双不限配置下启用 200 轮防死循环兜底。
  - **黑名单优先（Deny-First）共享只读命令策略**：子代理只读沙盒与主代理 `Plan` / `常规` 模式共用同一套结构化命令解析器（`shell-policy.ts`），放行 `python --version`、`rg | head`、`tsc --noEmit` 等无副作用命令，拦截文件改写、写盘重定向、系统管理命令与嵌套壳绕过，并搭配只读运行前后 Git 增量看门狗。
- **Codex V2 风格本地长期记忆**
  - 全本地 Markdown + Git 增量归并，支持新会话首轮自动注入精炼热摘要、模型按需检索（`memory_list` / `memory_search` / `memory_read` / `memory_note`）、引用溯源追踪与子代理只读检索。
- **无损每轮撤回（内容寻址检查点）**
  - 每轮交互自动捕获增量工作区快照，撤回前弹窗预览精确的「将恢复 / 将删除新增 / 跳过大文件」清单，安全保护原有 `> 10 MiB` 大文件不被误删。
- **Plan 规划模式、交互式提问 & 渐进式技能披露**
  - `/plan` 命令支持只读调研、联网搜索、结构化多选提问卡片与 Markdown 计划确认后一键切换执行；`$skill` 引用以精简标签展示，避免整篇 `SKILL.md` 撑爆对话气泡。
- **自带 Pi 内核的独立便携安装包**
  - 自定义无边框 WPF 安装器（`Euler-Setup.exe`）内嵌 Electron + Pi 1.9.0 内核 + `pi-hybrid-subagents` 与配套卸载器 `Uninstall.exe`，程序与后续所有对话、记忆、缓存、临时文件及 worktrees **100% 收敛在用户所选安装目录下**。

---

## 安装与快速开始 / Quick Start

> **平台说明**：当前面向 **Windows 10 / 11 (x64)** 深度适配（无边框安装器、剪贴板文件粘贴与路径探测）；macOS / Linux 支持正在规划中。

### 方式一：下载开箱即用安装包（推荐）

1. 前往 [Releases](https://github.com/HHHHH-GIT/Euler/releases) 下载最新 `Euler-Setup.exe`。
2. 双击运行，选择任意安装目录（无需管理员权限，默认优先非 C 盘），点击「开始安装」。
3. 首次启动会自动弹出三步引导页，完成模型登录与已有工具数据导入即可使用。

> **关于 Windows SmartScreen 提示**：由于个人开源版本安装包暂未购买商业代码签名证书，Windows 首次运行可能会提示「Windows 已保护你的电脑」。点击 **更多信息 → 仍要运行** 即可，或者采用下方方式二从源码本地自行构建。

### ChatGPT 订阅与图片上下文

在「设置 → 账号与服务商」连接账号。输入框的当前模型菜单也可查看用量，Fast 默认关闭。两个登录入口分别保存开关，退出或重新授权会重置。开启后，支持的订阅模型和子代理将请求优先处理，可能消耗更多额度。API Key、自定义中转和不支持的模型保持原有请求参数。

- **OpenAI** 使用 [Sign in with ChatGPT 和公开 Responses 接口](https://developers.openai.com/siwc/token-sharing-open-source/models-and-inference)。用量来自服务响应中的额度字段，缺少数据时会提示，登录凭据不会转交给另一个入口。
- **OpenAI Codex** 可主动刷新套餐和用量。显示的时间窗口、剩余百分比与重置时间以官方返回值为准。网络异常时会标记上次成功读取的数据。

#### 0.1.2 · 在多步任务中使用参考图

例如，发送一张界面截图，让 Euler 先读组件代码、再调整布局、最后核对截图。这些步骤属于同一个任务，通常只需发图一次。

- **同一任务**。主会话和子代理在各自的上下文中保留参考图。连续调用工具、插入补充说明、中途压缩上下文或遇到请求失败，都不会单独触发图片释放。
- **任务结束后**。助手正常结束回复，用户再发消息时，未固定图片改为文字引用。需要对照历史细节时，模型可用 `read_session_image` 取回本分支的原图。旧版产生的多级图片引用仍然可用。
- **固定与取消**。将鼠标悬停在已发送的缩略图上，点击图钉即可跨任务保留该图。再次点击可取消。固定状态按会话保存。
- **文件更新**。内置 `read` 工具复用同一分支中未变化的图片。原文件被替换或修改后重新读取。重复读取相同内容只在单次请求中保留一份图片，已保存的会话记录不变。
- **大小与用量**。图片按编码后大小去重，预算为 24 MiB。优先保留固定图，再保留最近使用的图片，超额的较早图片以引用替代。新附件与固定图已超限时会提示分批发送。整个请求序列化后最多 32 MiB。进行中的任务可能在多次请求里携带同一参考图。悬停回复下方的 Token 数字，可查看本轮请求大小、首个内容增量耗时、压缩耗时、会话重试和输入缓存命中情况。

[图片生命周期回归测试](tests/transport-context.test.mjs)和 [Pi SDK 工具调用测试](tests/image-context-sdk.test.mjs)使用合成会话和本地模拟响应，可离线运行。

从 Codex 迁移时按块读取 JSONL。图片以文字提示保留，源文件不变。单条记录超过 128 MiB 时仅跳过该条，保留迁移提示及其余记录。

### 方式二：从源码运行与打包

环境要求：**Node.js >= 22**、**Git**（打包 Windows `.exe` 安装器需 Windows 内置 .NET Framework 4.8，系统已自带无需额外安装）。

```bash
git clone https://github.com/HHHHH-GIT/Euler.git
cd Euler
npm install
```

常用命令：

```bash
# 开发模式启动（热重载）
npm run dev

# 类型检查 + 回归测试 + 生产构建
npm run typecheck
npm test
npm run build

# 单独检查图片去重、工具链、历史引用和截图更新
node --test tests/transport-context.test.mjs tests/image-context-sdk.test.mjs

# Electron 交互检查，使用模拟 IPC 和临时配置，截图保存到 release/qa
npx --no-install electron tests/electron-expert-smoke.cjs

# 启动已构建的桌面端
npm start

# 构建单文件独立安装程序 -> release/Euler-Setup.exe
npm run package:installer
```

---

## 目录结构 / Project Layout

```text
euler/
├── src/
│   ├── main/                 # Electron 主进程（Pi SDK 加载、便携路径、检查点、权限、记忆、迁移）
│   │   ├── hpd/              # Expert Mode 编排内核（DAG 校验、Git 检查点、独立验收、路径分区并行调度）
│   │   └── migration/        # Claude Code / Antigravity / Codex 路径探测、解析与 Pi v3 写入器
│   ├── preload/              # 安全隔离的 contextBridge API
│   ├── shared/               # 前后端共享 IPC 类型契约
│   └── renderer/             # React 19 + Tailwind v4 桌面界面、DAG 拓扑卡片与三步引导向导
├── packages/
│   └── pi-hybrid-subagents/  # 内置混合多引擎子代理扩展（角色、加权预算、shell-policy、看门狗）
├── installer/                # 自定义无边框 WPF 安装/卸载程序源码（C# / XAML）
├── scripts/
│   └── build-installer.mjs   # 单文件自包含安装包构建流水线
├── tests/                    # Node 原生自动化回归测试套件（node:test）
└── .github/workflows/ci.yml  # Windows CI 持续集成
```

---

## 环境变量说明 / Environment Variables

安装版通过 `<INSTALL_DIR>/install-root.json` 自动收敛所有数据到 `<INSTALL_DIR>/data/`。开发或自定义部署时，可通过以下环境变量覆盖默认路径：

| 变量名 | 说明 | 默认值（开发模式） |
| :--- | :--- | :--- |
| `EULER_HOME` | 强制启用便携隔离根目录（兼容旧变量 `PI_DESKTOP_HOME`） | 未设置 |
| `PI_CODING_AGENT_DIR` | Pi 配置、会话、记忆与技能目录 | `~/.pi/agent` |
| `EULER_BASE_TEMP` | 应用 `userData` / `cache` / `tmp` 根目录（兼容 `PI_DESKTOP_BASE_TEMP`） | `<PI_CODING_AGENT_DIR>/desktop-data` |
| `PI_SUBAGENTS_WORKTREES_DIR` | 子代理隔离 Git worktrees 目录 | `<EULER_BASE_TEMP>/worktrees` |
| `PI_RUNTIME_DIR` | 外部 Pi 运行时目录 | `<PI_CODING_AGENT_DIR>/install` 或仓库 `node_modules` |

---

## 开源协议 / License

本项目基于 [MIT License](LICENSE) 开源。内置集成的 `@earendil-works/pi-coding-agent` 与 `@earendil-works/pi-ai` 同样采用 MIT License。
