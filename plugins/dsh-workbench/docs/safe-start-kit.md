# AI一人公司安全启动维护包

这个 Windows 维护包提供独立启动入口。需已有 DSH 和 AI一人公司插件，以及可从命令行运行的 Node.js 24、Python 3 和 Windows PowerShell。启动器的 JavaScript 依赖随包提供。

1. 从维护者取得维护包和单独提供的 SHA-256。用 PowerShell 的 `Get-FileHash -Algorithm SHA256` 对 ZIP 核对后解压到本机新目录。
2. 把 `safe-start.example.json` 复制为 `safe-start.local.json`。填写 DSH 程序和插件的绝对物理路径。若插件入口是 Junction，则使用它指向的实际目录。保留现有 DSH 快捷方式。
3. 正常退出 DSH，然后在维护包目录运行 `node safe-start-launcher.mjs --check`。预检只读检查配置、当前插件资产和工作库。若提示运行中更新尚待恢复，用原 DSH 入口打开应用，再从工作台版本页处理恢复。预检不会下载或校验待安装候选。
4. 从维护包目录打开 `safe-start.bat`。如果 DSH 已在运行，等待正常退出后再处理更新。没有满足条件的候选时，入口会按既有检查启动当前版本。更新和回退结果可在工作台版本页检查。

插件版本页导入的是插件更新 ZIP。此维护包应解压使用。升级候选仍须满足发行来源、版本、兼容性和工作库条件。已通过预检后，实际安装仍会重新核对这些条件。

`safe-start-kit.json` 记录构建提交、依赖版本和各包内资产的 SHA-256。第三方许可证位于 `licenses`。
