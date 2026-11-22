# AI一人公司 · DSH 插件

AI一人公司是 [DeepSeek Harness（DSH）](https://github.com/deepseek-ai/deepseek-harness) 的开源工作台插件，适合用 Agent 做项目的独立开发者和个人经营者。把目标、分工、执行记录和交付成果放在同一个项目里，随时看清谁在做、做到哪一步、下一步该由谁确认。

[下载公开预览 v0.1.1](https://github.com/randomGGo/dsh-ai-one-person-company/releases/tag/v0.1.1) · [查看安装步骤](#首次安装)

## 项目亮点

- **按项目管理 Agent 的工作。** 在总览用卡片记录目标、进展和关联资料，再把工作拆成可交付的任务。待办可以回到原任务查看进度和需要确认的事项。
- **让执行和审核各有负责人。** 为同一项工作指定执行 Agent 和独立审核 Agent。审核者可以按事先写好的验收条件接受或退回，任务里保留各轮成果、审核意见和返工记录。
- **查看交付物和修改范围。** 软件任务可关联已有的 Git 工作区，登记交付文件与修改范围。验收时可查看范围内的文本预览和 Git 差异，再决定接受哪个版本。
- **把协作档案接进项目。** 从业务卡片打开关联的 Markdown 文件或段落，并在任务中核对资料读取记录。详见 [协作档案集成](#协作档案集成)。

## 一项任务怎么交付

在「总览」建项目并写下目标。安排执行和审核时，把交付物及验收条件写进任务，方便每一轮按同一标准检查。

```mermaid
flowchart TD
    Goal["写下项目目标和验收条件"] --> Assign["指定执行与审核 Agent"]
    Assign --> Deliver["执行 Agent 提交成果"]
    Deliver --> Review{"独立审核"}
    Review -->|需修改| Revise["根据退回意见返工"]
    Revise --> Deliver
    Review -->|通过| Accept["用户查看成果并确认验收"]
```

**例如，准备一次软件发布。** 你可以把「整理发布说明」交给执行 Agent，约定写清新功能、安装条件和下载入口。审核 Agent 按这些条件检查交付文件。发现链接失效就退回修改，审核通过后，你可以查看最终文件并确认验收。

## 协作档案集成

在「工作台设置 → 协作档案」绑定你自己的本机 AI 协作档案目录。项目卡片、Agent 配置和任务记录保存在本机工作台。绑定后，可以在插件内浏览目录、搜索 Markdown 正文和预览原文。

- **给项目关联资料。** 从档案里选取需要的文件或 Markdown 段落，关联到业务卡片。之后可从卡片打开对应原文。
- **给 Agent 提供任务需要的上下文。** 按任务确认可读取的资料范围，在执行记录里查看本轮读取了哪些资料。
- **复核档案变更。** 可以把拟修改的内容登记为维护提案，查看变更范围和来源。写回需按授权与审核流程确认。

## 首次安装

当前发行包适用于 DSH `0.2.2-rc.5`，已在 Windows 上验证。

1. 下载 [AI一人公司工作台](https://github.com/randomGGo/dsh-ai-one-person-company/releases/download/v0.1.1/local-dsh-workbench-0.1.1.tgz) 和 [更新协调插件](https://github.com/randomGGo/dsh-ai-one-person-company/releases/download/v0.1.1/local-dsh-workbench-update-0.1.0.tgz)。
2. 在 DSH 的「插件管理」中依次安装并启用这两个 `.tgz`。
3. 从 DSH 左侧栏打开「AI一人公司」，到「总览」创建第一个项目。

## 在 DSH 内更新

打开「工作台设置 → 版本与更新」，点「立即检查并下载」。保存草稿并等工作台任务结束后，点「升级到…」。兼容更新可以在 DSH 运行时完成。若界面提示刷新，点「刷新 DSH 页面」。

运行中更新需要本机可调用 Python 3，用来检查和备份工作台数据。

## 反馈与许可

遇到问题或有功能建议，可到 [GitHub Issues](https://github.com/randomGGo/dsh-ai-one-person-company/issues) 反馈。请附上 DSH 版本、插件版本和复现步骤。

项目采用 [Apache License 2.0](LICENSE)，欢迎查阅源码和提交改进。第三方组件的许可见 [第三方声明](plugins/dsh-workbench/THIRD_PARTY_NOTICES.md)。
