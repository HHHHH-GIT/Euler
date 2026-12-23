# <img src="docs/images/euler-logo.svg" width="28" height="28" alt=""> Euler <i>e</i><sup><i>iπ</i></sup> + 1 = 0

**Windows 开源多智能体编程工作台**

在这条欧拉恒等式里，*e* 代表 Euler，*π* 对应内置的 [Pi](https://github.com/earendil-works/pi) 引擎，*i* 呼应 `for i` 和智能体的迭代循环，0 和 1 代表二进制。

打开项目，在对话里描述需求，在右侧核对代码差异和测试结果。遇到横跨页面、接口和数据库的需求，可以先审计划，再让多个智能体分工开发和验收。

**[下载安装包](https://github.com/HHHHH-GIT/Euler/releases/latest/download/Euler-Setup.exe)** · [使用指南](docs/guide.md) · [从源码运行](#从源码运行)

<p>
  <picture>
    <source media="(max-width: 640px) and (prefers-color-scheme: dark)" srcset="docs/images/expert-mode-task-dark.png">
    <source media="(max-width: 640px)" srcset="docs/images/expert-mode-task.png">
    <source media="(prefers-color-scheme: dark)" srcset="docs/images/expert-mode-hero-dark.png">
    <img src="docs/images/expert-mode-hero.png" alt="Euler 工作台。左侧按项目管理对话，中间跟踪导出订单的五个步骤，右侧核对新增导出按钮的代码差异。">
  </picture>
</p>

上图用订单系统演示主分支的专家模式。[v0.1.0 安装包](https://github.com/HHHHH-GIT/Euler/releases/tag/v0.1.0)尚未包含此功能，想体验图中的流程可[从源码运行](#从源码运行)。

## 快速上手

1. **安装并连接模型**　运行 `Euler-Setup.exe`，支持 Windows 10 / 11 x64。安装包内置运行环境，首次启动时连接自己的模型账号或 API Key 即可。
2. **打开项目**　点左上角的文件夹图标，选择项目根目录，在该目录下新建对话。已有的 Claude Code、Codex 和 Antigravity 会话可以[从本机导入](docs/guide.md#导入旧会话)。
3. **发出第一条消息**　点输入框旁的「常规」，切到「规划模式」。Euler 会先读代码，等你确认方案后再修改文件。

> 我刚接手这个项目，想先在本地跑起来。帮我看看要装什么、用哪条命令启动，再告诉我从哪个文件开始读。

<details>
<summary>第一次使用，怎么选模型登录方式？</summary>

![首次引导中的官方登录、API Key 和自定义中转站三个入口](docs/images/onboarding-models.png)

- 已有支持的订阅账号，选「官方登录」，在浏览器里完成授权。
- 拿到服务商密钥，选「API Key」。如果还需要填写自己的服务地址，选「自定义中转站」，可以拉取模型列表或手动指定模型。
- 跳过了引导，随时可以在「设置 → 账号与服务商」中添加模型。使用 ChatGPT 订阅时，可在支持的入口[查看用量和设置 Fast](docs/guide.md#chatgpt-订阅用量与-fast)。

模型调用使用所选服务的额度。导入历史会话、技能和 MCP 配置的过程在本地完成，不调用模型。

</details>

## 同一个项目，三种工作方式

| 当前任务 | 推荐方式 |
| --- | --- |
| 查清订单列表为什么只显示 20 条 | **规划模式**　用 `/plan` 追踪分页逻辑，先看方案。 |
| 修复已定位的日期筛选错误 | **常规**　直接修改并补一条测试，在右侧「变更」逐行检查。 |
| 给订单页增加跨页导出功能 | **专家模式**　在输入框旁打开开关，核对计划后分工开发。 |

每条对话独立运行。导出任务在后台执行时，你可以切到另一个对话排查日期问题。关闭专家开关会保留正在运行的任务，要终止任务请点「停止执行」。

## 专家模式如何交付一个功能

> 给订单页加个「导出 CSV」按钮。按选中的门店和日期导出，筛出来 63 条就导出 63 条，别只导出当前页。没有匹配订单的情况也测一下。

点「核对计划」，看看测试是否覆盖了跨页和空结果。如果计划只写了“按钮可以下载文件”，点「修改计划」补上**导出条数必须等于匹配总数**，确认后再点「开始执行」。

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/images/expert-mode-dag-dark.png">
    <img src="docs/images/expert-mode-dag.png" width="720" alt="订单导出的依赖图。第一步确定筛选条件，接下来页面、接口和测试分头进行，最后汇合联调。">
  </picture>
</p>

图里的 **5 个步骤分成了 3 条路径**。A 先统一筛选条件，再给页面加按钮，最后负责联调。B 实现导出接口，C 验证跨页和空结果。此时按钮和接口都已完成，联调还在等 C 的测试结果。

为什么把第 1、3、5 步放在同一条路径上？这样，最初读过筛选逻辑的智能体可以接着完成页面和联调，保留前面的设计决定。与此同时，另外两条路径能各自推进。这是 Euler 采用 [HPD 路径调度](docs/expert-mode-v5.md)的原因。

默认情况下，Euler 会运行计划约定的验收命令，再由独立的只读智能体审查。**如果文件下载成功，却只导出了 20 条，验收仍然不通过。** 点步骤旁的「查看」可以追踪执行过程。若验收服务中断，恢复后可以在原计划里单独重试验收。

<details>
<summary>并行开发时，改动什么时候会写入我的项目？</summary>

在干净且已有提交的 Git 仓库中，并行任务可以使用独立工作树。各条路径先在各自的目录里开发，集成和最终验收通过后，Euler 才把改动应用到原工作区。

使用共享工作区时，改动会直接写入项目。即使任务暂停或停止，已经写入的文件仍会保留。执行前可以在「核对计划」里检查工作区类型和允许修改的文件范围。

</details>

## 长期维护一个项目

**让新对话沿用项目约定**　把“金额统一用分存储，展示时再换算”这样的约定写进「记忆管理」。开启记忆后，新对话可以读取本地摘要。常做的事情还能整理成技能，在输入框用 `$` 引用。

**对着同一张图反复调整**　把设计稿拖进对话，或用 `＋` 上传。Euler 读代码、改样式、检查结果时可以持续参考这张图。后续任务还要对照它，就把鼠标移到缩略图上[固定参考图](docs/guide.md#使用参考图)。

**检查和撤回改动**　在右侧「变更」查看本次产物和 Git 差异。要回到某轮对话之前，点那条消息旁的「撤回」，先[预览文件清单](docs/guide.md#查看或撤回改动)，确认哪些文件会恢复、删除或跳过。

## 从源码运行

在 Windows 上准备好 Git 和 Node.js 24，打开 PowerShell 执行以下命令。

```powershell
git clone https://github.com/HHHHH-GIT/Euler.git
cd Euler
npm ci
npm run dev
```

想自己构建安装包，运行 `npm run package:installer`，产物位于 `release/Euler-Setup.exe`。测试命令、目录结构和数据位置见[开发与打包指南](docs/development.md)。

---

[MIT 许可证](LICENSE) · [发布记录](https://github.com/HHHHH-GIT/Euler/releases) · [反馈问题](https://github.com/HHHHH-GIT/Euler/issues)
