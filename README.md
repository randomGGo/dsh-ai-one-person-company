# AI一人公司 · DSH 插件

本项目采用 [Apache License 2.0](LICENSE)。插件包也包含许可证文本；第三方组件仍按各自许可使用，详见插件的 `THIRD_PARTY_NOTICES.md`。

面向个人经营者的本地 AI 协作工作台。协作档案中的正式 Markdown 仍是权威来源；桌面应用对档案只读，任务和组织配置保存在本机。源码、配置、锁文件与说明文档组成仓库；本仓库不包含协作档案正文。

## 安装和更新

当前发行包适用 DSH Desktop 0.2.2-rc.5。首次安装时，从 [GitHub Releases](https://github.com/randomGGo/dsh-ai-one-person-company/releases) 下载工作台和更新协调插件的两个 `.tgz`，在 DSH「插件管理」安装并启用。运行中升级还需要本机可调用 Python 3，以便检查和备份工作库。

在工作台「设置 → 版本与更新」点「立即检查并下载」。保存其他窗口的草稿并等任务结束后，点「升级到…」。插件会验证发行来源、版本和文件指纹，备份工作库，再在当前 DSH 进程中应用。若仍显示刷新按钮，点「刷新 DSH 页面」即可。发行页的 `ai-workbench-update.zip` 用于已安装版本的更新。

## 本机预览

需要 Node.js 22.12 或更新的 22.x 版本。在仓库根目录执行：

```bash
npm ci
npm --prefix plugins/dsh-workbench run preview
```

Vite 默认地址为 `http://127.0.0.1:4317`。默认合成预览使用 `.work/dsh-web-preview-data/dsh-workbench.sqlite3`，与 DSH Host 和桌面应用数据隔离；该模式不要求运行 DSH。需要检查真实工作台数据时，可启用共享模式：`.work/dsh-shared-preview.json` 指向 DSH 的 workbench `stateDir`，并由运行中的 DSH Host 在其 `stateDir` 中启用 `browser-bridge.enabled`。网页请求由本机 Vite 服务转发给 DSH Host；DSH Host 是共享模式下唯一的工作台数据库持有者。启用后，在网页或 DSH 中刷新工作台即可读回当前数据。关闭共享配置或 DSH 桥接后，默认合成预览仍可独立使用。

从合成预览切换到 DSH 数据时，任何一次性数据库覆盖都必须先核对源和目标快照并备份目标库，再执行迁移；不要把它当成自动同步。SQLite 之外的 DSH 会话、登录态和账号绑定不会随工作台数据库迁移。当前说明只描述共享和迁移方式，不表示本机数据库覆盖已经完成。共享预览仍不能替代插件构建、真实 DSH 装载或 Host 验证。构建插件需先设置 `DSH_APP_ASAR` 指向对应 DSH 版本的 `app.asar`。完整能力与边界见 [插件说明](plugins/dsh-workbench/README.md)。用户可在页面选择协作档案目录，也可显式配置本机模型适配器。

## 桌面端

```bash
npm run dev
```

也可双击 `启动AI工作台.bat`。设置 `AIWB_ARCHIVE_ROOT` 指向本机档案目录后，桌面端从该目录读取 Markdown；不设置时使用应用默认路径。任务、Agent、岗位、技能和布局配置存于 Electron `userData` 下的 SQLite（Windows 默认 `%APPDATA%\ai-workbench`）。`AIWB_DATA_ROOT` 只用于将测试数据指向独立目录，不要指向生产数据。

## 角色与能力范围

产品的五个基础角色是 CEO、人事、协作档案、项目管理、复核/任务拆解验收。本版本 DSH Host 也会配置这五个基础 Agent。总览支持给 CEO 交办，目标可以先保存为待归属，再由人事和复核流程整理岗位、拆分子任务、交接和验收；这个入口本身不代表 CEO 自动调度或模型已执行任务。桌面端组织页另支持配置 Agent、岗位与技能。

桌面端没有模型调用或真实工具执行。DSH 插件的常规任务仍不会自动调用模型或放开 DSH 工具执行。只有在 Host 显式配置现有 `DSH_WORKBENCH_EXECUTION_*` 回环文本模型项后，用户才可在符合条件的子任务详情中查看已复核正文、确认并启动受限本机文本执行；此路径不授予模型任意文件、网络或终端能力。各环境的模型与工作流细节见插件说明。

## 本地 Git 与私有 GitHub

远端使用干净的 `main` 基线；本机 `master` 上的既有提交历史不推送。仓库不会自动同步，每次变更需主动检查、提交并推送：

```bash
git branch --show-current  # 确认当前分支为 main
git status --short
git diff
git add <本轮文件>
git commit -m "描述本轮改动"
git push origin main
```

首次配置远端时，将私有仓库 URL 设置为 `origin`；不要把访问令牌写进 URL。推送前检查待提交差异，确认没有档案正文、数据库、凭据、个人数据或本地验收截图 / 报告。README 不固定仓库 URL。历史阶段说明与旧 docs 记录留在本机 `master` 查阅，不属于新远端基线。
