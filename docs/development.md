# 从源码运行 Euler

[返回首页](../README.md) · [使用指南](guide.md) · [测试与构建](#测试与构建) · [目录与配置](#目录与配置)

使用 Windows 10 或 11 x64，准备 Git 和 Node.js。推荐与 [Windows CI](../.github/workflows/ci.yml) 一致的 Node.js 24。若使用 22 系列，Pi SDK 要求至少 22.19.0。

```powershell
git clone https://github.com/HHHHH-GIT/Euler.git
cd Euler
npm ci
npm run dev
```

保留终端窗口，等待桌面端打开。第一次使用时按[模型连接说明](guide.md#连接模型)配置账号。开发模式支持热更新，在终端按 `Ctrl+C` 退出。

开发模式默认使用 `~/.pi/agent`。如果本机已在使用 Pi，希望单独试用 Euler，可以在运行 `npm run dev` 前，在同一个 PowerShell 窗口中设置以下临时环境变量。

```powershell
$env:PI_CODING_AGENT_DIR = Join-Path $env:LOCALAPPDATA 'Euler-Dev\agent'
```

## 测试与构建

在项目根目录执行类型检查、离线回归和生产构建。

```powershell
npm run typecheck
npm test
npm run build
```

构建后用 `npm start` 启动桌面端。需要单独验证某项功能时，可以选择以下命令。

| 目的 | 命令 |
| --- | --- |
| 图片去重、工具调用、历史引用和文件更新 | `node --test tests/transport-context.test.mjs tests/image-context-sdk.test.mjs` |
| 专家模式的路径复用与验收回放 | `node --test tests/hpd-next.test.mjs` |
| Electron 界面交互，先运行 `npm run build` | `npx --no-install electron tests/electron-expert-smoke.cjs` |

Electron 检查使用模拟 IPC 和临时配置，截图默认写入 `release/qa/`。需要用自己的模型做在线验收时，单独参照[专家模式实测指南](expert-v5-field-test.md)，在线运行会使用模型额度。

### 构建 Windows 安装包

在装有 .NET Framework 4.8 的 Windows x64 环境中运行 `npm run package:installer`。[打包脚本](../scripts/build-installer.mjs)会构建应用，集成 Electron、Pi 运行时和子代理扩展，并生成两个文件。

- `release/Euler-Setup.exe` 是独立安装程序。
- `release/release-manifest.json` 记录应用版本、Pi 版本、文件大小和 SHA-256。可以用 `Get-FileHash .\release\Euler-Setup.exe` 核对。

打包时可通过 `PI_RELEASE_NODE_MODULES` 指向预先准备的 Pi 运行时依赖目录，通过 `PI_SUBAGENTS_ROOT` 指定子代理扩展源码目录。

## 目录与配置

| 想了解的部分 | 入口 |
| --- | --- |
| 主进程、模型请求和会话管理 | [src/main/pi-host.ts](../src/main/pi-host.ts) |
| 专家模式的 HPD 路径调度、执行和验收 | [src/main/hpd](../src/main/hpd) · [机制说明](expert-mode-v5.md) |
| 进程内 Pi 与可选的 Codex / Claude CLI 子代理 | [pi-hybrid-subagents](../packages/pi-hybrid-subagents) |
| 会话与技能导入 | [src/main/migration](../src/main/migration) |
| React 桌面界面 | [src/renderer](../src/renderer) · [设计规范](../DESIGN_SPEC.md) |
| 窗口与主进程通信 | [src/preload](../src/preload) · [IPC 类型](../src/shared/ipc.ts) |
| 安装与卸载 | [installer](../installer) |

### 专家模式的验收规则

默认将命令和审查结合使用。计划指定了验收命令时，命令成功后仍由独立的只读代理审查。只选「仅命令」时，每步都需要可执行的验收命令。只选「仅审查」时，调度器跳过验收命令。

审查默认以 80 分为放行阈值。必要检查失败、证据不足或存在阻断问题时，高分也不能通过。开发代理与审查代理各自按路径复用，最终修复和总验收由不同代理执行。参见[验收判定](../src/main/hpd/verifier.ts)和[默认配置](../src/main/settings-store.ts)。

排查历史任务时，可以查阅 [V3 的检查点与恢复](expert-mode-v3.md)和 [V4 的自治策略](expert-mode-v4.md)。

### 数据目录

安装版默认将会话与配置保存在安装目录的 `data/pi/`，桌面端状态保存在 `data/userData/`。自定义路径会覆盖默认位置。完整规则见 [runtime-paths.ts](../src/main/runtime-paths.ts)。

| 环境变量 | 用途 | 开发模式默认值 |
| --- | --- | --- |
| `EULER_HOME` | 指定便携安装根目录，兼容 `PI_DESKTOP_HOME` | 未设置 |
| `PI_CODING_AGENT_DIR` | Pi 配置、会话、记忆和技能 | `~/.pi/agent` |
| `EULER_BASE_TEMP` | 桌面端状态、缓存和临时文件，兼容 `PI_DESKTOP_BASE_TEMP` | `<PI_CODING_AGENT_DIR>/desktop-data` |
| `PI_SUBAGENTS_WORKTREES_DIR` | 子代理 Git 工作树 | `<EULER_BASE_TEMP>/worktrees` |
| `PI_RUNTIME_DIR` | 外部 Pi 运行时根目录 | 优先 `<PI_CODING_AGENT_DIR>/install`，否则使用当前项目目录 |

### 图片与请求大小

[图片上下文管理](../packages/pi-hybrid-subagents/extensions/hybrid-subagents/image-context.ts)按会话分支解析 `read_session_image` 引用，兼容旧版的多级引用。内置 `read` 可复用未变动的截图，文件被修改或替换后重新读取。

单次请求内，相同编码内容去重后共用 24 MiB 图片预算。优先保留固定图，再保留最近使用的图。超出的旧图以引用替代，新附件与固定图合计超过上限时需分批发送。序列化后的整个请求上限为 32 MiB。

将鼠标移到回复下方的 Token 数字上，可查看本轮请求大小、首个内容增量耗时、压缩耗时、重试次数和输入缓存命中情况。
