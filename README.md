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

| Expert Mode（HPD 并行编排与流光输入框） | 交互式多路径 DAG 拓扑与独立验收 |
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

- **Expert Mode（HPD 分层 · 并行 · 动态多智能体编排）**
  - **统一只读规划流程**：开启左侧栏 `Expert Mode` 开关后进入统一编排流（`用户提问 → 只读调研规划 → 可选澄清提问 → 确定性 DAG 与每路径模型路由 → 确认执行 → 独立验收与动态恢复 → 汇总交付`），纯问答则直接给出解答。
  - **全工作区多路径并行**：洁净 Git 仓库自动走 **Git Worktree 并行隔离**，验收后仅以干净补丁写回工作区（零污染本地 Git 历史）；**非 Git 目录、空仓库或含未提交修改的工作区**自动启用 **路径分区并行（`shared_parallel`）**，按 `ownedPaths` 实时防冲突并发调度，无需手动初始化仓库。
  - **独立验收与有界后缀升配**：每步支持自动客观命令校验（Windows 自动对齐 Git Bash，原生支持 `&&` 链式命令）与独立只读审查；轻量路径打回达上限时锁定已完成前缀检查点，自动将失败节点及后续未完成步骤升配交由专家模型续跑（`Light → Expert`）。
  - **交互式可折叠 DAG 卡片 & 企业级侧边栏**：支持 `DAG 拓扑图 / 结构化列表` 切换、多路径着色、待确认期路径模型档位切换、失败节点单点重试/升配重试与点击直达右侧子代理实时流；侧边栏支持收起为 `56px` 企业级图标栏，配套专属「专家模式」设置页。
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
