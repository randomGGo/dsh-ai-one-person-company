# AI一人公司运行中更新协调插件

本私有 Bundle 为 DSH 0.2.2-rc.5 desktop profile 提供工作台的同进程更新协调。它与 `@local/dsh-workbench` 独立启用，可以在工作台卸载时继续处理事务。已通过隔离环境的热升级验证。正式验收使用通过发行来源和回退条件核验的候选包。

从仓库根执行 `node plugins/dsh-workbench-update/build.mjs`。包内附带现有工作库备份/检查脚本，需要本机 Python。构建包内置固定版本的 yauzl，用于重新认证并解包已暂存候选。

更新入口使用 DSH 当前 Owner Peer 和页面选定的候选摘要。应用复用 RC5 HMR 的串行队列和替换规划，只启动 `@local/dsh-workbench` 对应的 Loader 条目。若规划涉及其他模块或实例，事务停止应用并恢复原资产。支持的基础版本需包含持久维护协议。版本页、回退和制品验证见项目执行记录。
