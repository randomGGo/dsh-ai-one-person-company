# AI一人公司 · DSH 插件

AI一人公司是 [DeepSeek Harness（DSH）](https://github.com/deepseek-ai/deepseek-harness) 的开源工作台插件，适合用 Agent 做项目的独立开发者和个人经营者。在 DSH 里记录项目目标、分配任务、跟踪进度，并把交付成果交给独立审核。

[下载公开预览 v0.1.1](https://github.com/randomGGo/dsh-ai-one-person-company/releases/tag/v0.1.1)

## 从一个项目开始

1. **建项目。** 在总览添加项目卡片，记录目标和进展，按需关联本机 Markdown 资料。
2. **分配任务。** 为执行和审核指定不同的 Agent，写清交付要求和验收条件，在待办查看任务进度。
3. **审核成果。** 在任务详情查看成果和执行记录，按验收条件接受或退回。在同一任务里回看各轮审核和返工记录。

启动 Agent 执行和开放文件权限时，按任务确认授权。

## 首次安装

当前发行包适用于 DSH `0.2.2-rc.5`，已在 Windows 上验证。

1. 下载 [AI一人公司工作台](https://github.com/randomGGo/dsh-ai-one-person-company/releases/download/v0.1.1/local-dsh-workbench-0.1.1.tgz) 和 [更新协调插件](https://github.com/randomGGo/dsh-ai-one-person-company/releases/download/v0.1.1/local-dsh-workbench-update-0.1.0.tgz)。
2. 在 DSH 的「插件管理」中依次安装并启用这两个 `.tgz`。
3. 从 DSH 左侧栏打开「AI一人公司」，到「总览」创建第一个项目。

## 在 DSH 内更新

打开「工作台设置 → 版本与更新」，点「立即检查并下载」。保存草稿并等工作台任务结束后，点「升级到…」。兼容更新可以在 DSH 运行时完成。若界面提示刷新，点「刷新 DSH 页面」。

运行中更新需要本机可调用 Python 3，用来检查和备份工作台数据。

## 反馈与许可

遇到问题可到 [GitHub Issues](https://github.com/randomGGo/dsh-ai-one-person-company/issues) 反馈。请附上 DSH 版本、插件版本和复现步骤。

项目采用 [Apache License 2.0](LICENSE)。第三方组件的许可见 [第三方声明](plugins/dsh-workbench/THIRD_PARTY_NOTICES.md)。
