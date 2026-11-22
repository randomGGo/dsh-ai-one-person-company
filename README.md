<h1 align="center">AI一人公司</h1>

<p align="center"><strong>在 DSH 里分派 Agent、跟进任务、验收交付</strong></p>

<p align="center">
  <a href="https://github.com/randomGGo/dsh-ai-one-person-company/releases/tag/v0.1.1"><strong>下载 v0.1.1</strong></a> ·
  <a href="#快速上手">快速上手</a> ·
  <a href="#看看怎么用">看看怎么用</a> ·
  <a href="#协作档案集成">协作档案</a> ·
  <a href="https://github.com/randomGGo/dsh-ai-one-person-company/issues">问题反馈</a>
</p>

AI一人公司是面向独立开发者和个人经营者的 [DeepSeek Harness（DSH）](https://github.com/deepseek-ai/deepseek-harness) 开源插件。把一个项目的目标拆成任务，安排不同的 Agent 执行和审核，在同一处回看交付文件、审核意见和返工记录，最后由你确认接受哪一版成果。

## 快速上手

**公开预览 `v0.1.1`** 已在 Windows 上验证，适用于 DSH `0.2.2-rc.5`。

| 下载 | 用途 |
| --- | --- |
| [AI一人公司工作台](https://github.com/randomGGo/dsh-ai-one-person-company/releases/download/v0.1.1/local-dsh-workbench-0.1.1.tgz) | 管理项目、Agent、任务与成果验收 |
| [更新协调插件](https://github.com/randomGGo/dsh-ai-one-person-company/releases/download/v0.1.1/local-dsh-workbench-update-0.1.0.tgz) | 在 DSH 内应用兼容的插件更新 |

1. 在 DSH 的「插件管理」中安装并启用上面两个 `.tgz`。
2. 从左侧栏打开「AI一人公司」，进入「总览」，新建一张业务卡片。
3. 从业务卡片发起交办，写清要交付什么和怎样算通过，再为任务安排执行与审核 Agent。

## 工作台能做什么

- **按项目跟进。** 用业务卡片记录目标、资料和进展，从待办回到原任务处理需要确认的事项。
- **让执行与审核分工。** 为同一项工作指定不同的 Agent。审核者按验收条件接受或退回，执行者可以根据退回意见继续修改。
- **核对文件和版本。** 软件任务可关联已有的 Git 工作区，登记交付文件和修改范围。验收时可以查看范围内的文本预览和 Git 差异，再确认当前成果。
- **沿用自己的协作档案。** 把本机 Markdown 文件或段落关联到业务卡片。查看任务记录时，还可以核对本轮读取了哪些资料。

## 看看怎么用

假设你要发布一个小工具，可以先把两条验收条件写进任务。发布说明写清新功能，安装指引给出适用版本和下载地址。执行 Agent 整理文件，独立审核 Agent 逐项核对。发现下载地址失效就退回修正，审核通过后，你打开最终文件确认验收。每轮提交和审核意见都留在原任务里。

```mermaid
flowchart TD
    Goal["写下项目目标和验收条件"] --> Assign["指定执行与审核 Agent"]
    Assign --> Deliver["执行 Agent 提交成果"]
    Deliver --> Review{"独立审核"}
    Review -->|需修改| Revise["根据退回意见返工"]
    Revise --> Deliver
    Review -->|通过| Accept["用户查看成果并确认验收"]
```

## 协作档案集成

在「工作台设置 → 协作档案」绑定你自己的本机 AI 协作档案目录。绑定后，可以浏览目录、搜索 Markdown 正文和预览原文。

- **让资料跟着项目走。** 把需求、操作说明或验收标准的原文段落关联到业务卡片，之后可从卡片回到原文。
- **把任务需要的资料交给 Agent。** 按任务确认资料范围，并在任务详情回看本轮的读取记录。
- **让档案变更可复核。** 把拟修改的内容登记为维护提案，查看来源和变更范围。写回按授权与审核流程确认。

项目卡片、Agent 配置和任务记录保存在本机工作台。

## 插件内更新

打开「工作台设置 → 版本与更新」，点「立即检查并下载」。保存草稿并等工作台任务结束后，点「升级到…」。兼容更新可在 DSH 运行时完成，按界面提示刷新页面即可。

运行中更新需要本机可调用 Python 3，用来检查和备份工作台数据。

## 反馈与开源

欢迎在 [GitHub Issues](https://github.com/randomGGo/dsh-ai-one-person-company/issues) 提交问题或使用建议。报告问题时，附上 DSH 版本、插件版本和复现步骤。

项目采用 [Apache License 2.0](LICENSE)。第三方组件的许可见 [第三方声明](plugins/dsh-workbench/THIRD_PARTY_NOTICES.md)。
