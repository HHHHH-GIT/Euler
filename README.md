# <img src="docs/images/euler-logo.svg" width="32" height="32" alt=""> Euler

Windows 上的开源 AI 编程助手。用对话改代码、跑测试，复杂任务可以交给多个智能体并行处理。

**[下载 Windows 版](https://github.com/HHHHH-GIT/Euler/releases/latest/download/Euler-Setup.exe)** · [使用指南](docs/guide.md) · [从源码运行](docs/development.md)

<p>
  <picture>
    <source media="(max-width: 640px)" srcset="docs/images/expert-mode-task.png">
    <source media="(prefers-color-scheme: dark)" srcset="docs/images/expert-mode-hero-dark.png">
    <img src="docs/images/expert-mode-hero.png" alt="Euler 专家模式示例。用户要求按筛选条件导出全部订单，五个步骤已完成三个，正在验证跨页导出。右侧显示新增按钮的代码差异。">
  </picture>
</p>

上图展示了主分支的专家模式。[v0.1.0 发行版](https://github.com/HHHHH-GIT/Euler/releases/tag/v0.1.0)尚未包含此功能，可[从源码运行](docs/development.md)体验。

## 快速上手

1. 在 Windows 10 / 11 x64 上运行 **`Euler-Setup.exe`**。首次启动时，登录账号或填入 API Key 来[连接模型](docs/guide.md#连接模型)。[导入旧会话](docs/guide.md#导入旧会话)可以跳过。
2. 点左上角的**文件夹图标**，选择项目根目录，在该目录下新建对话。
3. 点输入框旁的「常规」，切到**规划模式**。试着发下面这句话，让 Euler 先读代码，等你确认方案后再动手。

> 我刚接手这个项目，想先在本地跑起来。帮我看看要装什么、用哪条命令启动，再告诉我从哪个文件开始读。

## 什么时候用专家模式

改一处文案、修一个报错，通常用**常规**就够了。它能直接修改文件，你可以在右侧「变更」里[核对结果](docs/guide.md#查看或撤回改动)。

上图的订单列表每页显示 20 条，用户想一次导出筛选出的全部 63 条订单。这要同时改页面、接口和测试，适合在输入框旁开启**专家模式**。

先核对计划里有没有跨页测试，再点「开始执行」。页面和接口可以并行开发，最后再联调。打开[依赖图](docs/guide.md#跟着一次订单导出看懂专家模式)，就能看到每一步在等什么。

---

基于 [Pi](https://github.com/earendil-works/pi) 构建，采用 [MIT 许可证](LICENSE)。[开发与打包](docs/development.md) · [版本发布记录](https://github.com/HHHHH-GIT/Euler/releases)
