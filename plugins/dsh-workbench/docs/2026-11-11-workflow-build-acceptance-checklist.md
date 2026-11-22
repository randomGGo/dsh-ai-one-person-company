# AI 协作工作流候选构建验收清单

本清单对应 `work/full-build-20261111/workflow-worktree` 候选源码。当前验证只使用临时 SQLite、合成任务和 fake DSH controller；未连接真实 DSH 工作区、模型、协作档案正文或真实业务数据库。所有真实任务和定时设置需由用户逐项测试。

源码与合成自检通过；当前 DSH 未更新或部署，真人逐项验收待做。未对外发布。

会话续接仅支持同一任务内的继续，以及同一任务中经校验的安全 Session 轮换；不提供任意跨任务历史恢复。

## 已构建入口与人工验收

| 项目 / 从哪里打开 | 操作 | 预期持久读回 | 当前证据与级别 | 真人测试时的边界 |
|---|---|---|---|---|
| CEO 目标：工作台 → 总览 →「给 CEO 交办目标」 | 创建没有归属卡片的目标；点「创建 CEO 判断任务」；打开 CEO 任务并由模型判断已有卡、创建卡或提出问题；再按建议采纳 | 冻结目标修订与独立归属 handoff；选择卡片后创建正式任务，问题状态要求 Owner 补充；旧项目归属与负责人规则继续生效 | Store/工具定向合成测试；不调用真实模型 | 真人需确认语义判断由已授权 Native Session 执行；无可用隔离权限时任务应暂停/拒绝，不得把程序规则冒充语义判断 |
| CEO 目标工作流：打开目标 handoff →「目标工作流」 | 由固定 CEO/任务流程岗位计划、派工；开始子任务；从已完成原始结果收集；独立 reviewer 审核；不通过时返工 | assignment 固定 root/step/attempt/digest/reviewer 与独立 session；收集只读实际完成结果；接受后更新原工作流；cap 仍按真实占槽状态 | `goal-workflow.test.mjs`、handoff/review 合成路径；RC5 tool schema 另见证据日志 | 需真人测完整 Native 两轮 continuation。Owner 手动提交与 Agent 独立收集/审核分开。未知中断仍占唯一任务槽 |
| 独立派工额度：目标任务详情 →「临时子代理授权」 | 明确输入次数和到期；创建合成子代理任务；撤回或到期后再尝试 | grant 绑定 task/employee/frozen model/到期；同任务合法轮换保留剩余额度；reserve 每个 delegation ID 一次；改员工/模型拒绝 | `task-delegation-budget.test.mjs` 及 `subagent-budget.integration.test.mjs` | 次数授权不等于模型费用、文件、终端、网络或 OS 隔离授权。真人仍需逐任务给真实额度和期限 |
| CEO 巡查提醒：工作台 → CEO 日报 →「立即巡查」 | 生成程序快照并打开关联的 CEO 待分析任务；手动启动后由 CEO 使用 `read-ceo-patrol` 分页读取 | 状态快照持久去重；显示权限请求真实 `recorded_unverified` 状态和档案维护队列元数据；tool 从当前可信 CEO handoff 读取精确关联的 snapshot ID/fingerprint/分页；分析 handoff 不单独制造业务变化；运行中的 handoff 不会换 snapshot | `ceo-manual-operations.test.mjs`、`ceo-schedule-adapter.test.mjs` 假 tick→持久快照→待启动 task→native tool read | 程序巡查只汇总状态，不作语义结论；创建的 CEO 任务仍需手动启动。档案队列只读状态/来源标识，不读取正文；最多显示最新100项，可能更多；队列读路径不可用时显示不可用。 |
| DSH 定时 CEO 巡查提醒：CEO 日报 →「准备技术收件会话」→填写频率与任务次数上限→「创建并启用巡查 Schedule」 | 手动显式准备专用 Session，再选择每日或间隔频率及最多创建巡查任务数；检查状态；达到上限后检查删除回执 | 精确持久绑定 Session 的 native Agent 只挂 `workbench_receive_ceo_tick`；Host 重启后 Agent 稍后出现时按 exact registry handle 恢复注册；其他工具继续被拒绝；scheduler 纳入该 Agent；可信 delivery 只创建/复用程序快照和关联 CEO 待分析 handoff，绝不自动启动分析。不同 delivery、业务状态不变时复用同一 task/snapshot | `ceo-schedule-adapter.test.mjs`：冷恢复、普通工具拒绝、scheduler 覆盖、native read-back、request 形状、dedupe、自激回归、restart unknown、cap 和 delete fake API | 本轮未创建真实 Session/Schedule。真实 Schedule 每次可能唤醒模型并产生非零成本；已投递消息可能在删除后继续唤醒。真实频率、次数上限与成本授权未提供 |
| 单主题探索：工作台 → AI 协作页 →「单主题探索与待评估候选」 | 选择合成样例或已显式授权的公开 connector；只提交一个主题；手动查看候选、去重后采纳到指定卡片；启动评估任务后调用 `read-topic-candidate` | 候选进入待评估；持久 handoff 映射唯一候选并读回已登记来源；工具不接受任意候选 ID、不联网，重复采纳返回相同关联；默认每页最多 5 个来源，可继续分页 | `topic-candidate-handoff.test.mjs` native `tool.execute` 读回与 41 个来源分页回归；没有总来源数 40 的限制 | 本轮没有真实联网。不要把合成目录结果描述成公开来源；公网 connector 仍仅在已有 Host 授权后手动调用 |
| 档案收件与维护：运行中的 Archive Agent 任务 → `workbench_archive_governance` | 检查分配 inbox，claim/ack；读取 required maintenance queue；按显示的 source ID 调 `read-assigned-source`；提交 proposal、独立审核、Owner 审阅、应用后读回 | inbox delivery ID/dedup key 持久去重；未 ack 不授权；source reader 只返回本任务被分配的检查点/已验收摘要/运行摘要并核 digest；proposal 必须拥有 Owner + 独立 Agent approved evidence；写入后检查冲突和 readback | archive 维护服务与 `archive-tools-and-history-integration` 合成日志；RC5 仅编译工具 schema | 不读取或修改真实协作档案。真实正文授权、Owner review、独立 Native Agent 审核及正式 write-back 需用户之后实际批准和验收 |
| 会话历史治理：打开目标任务详情 →「进展与会话接续」→「会话历史治理」 | Owner 对一个事件和档案任务授权 30 分钟；Archive Agent 分页读取；完成带证据评估；撤回后再读 | 授权绑定 event/目标 session/assignment、archive employee/task/frozen model/到期；同一任务同一模型的安全 session 轮换后继续有效；改模型、撤权、错任务或错员工阻断；分页证据覆盖目标 turn 起点后才可标 no-content-change | `session-governance-history.integration.test.mjs`、`context-history-grant.integration.test.mjs`（均临时 SQLite/fake pages） | 真实正文读取默认无权；需逐事件显式批准。不要授权固定岗位访问整个 transcript |
| 平台权限预检：任务详情 →「执行平台预检」 | 检查 host OS、基础能力、任务作用域授权请求和隔离证明状态 | 无受限请求时基础插件能力可用；有受限请求但无 OS backend / 已核版本时显示不支持或未知，不启动执行 | `execution-platform-preflight.test.mjs` 10 项 fake OS/Host proof | 当前没有可验证的 Windows/macOS/Linux OS 强制隔离 backend；应用层 guard 不是 OS 隔离。不可为真实项目宣称 terminal/network/filesystem 隔离已完成 |
| 效率和槽位诊断：工作台 → CEO 日报 / 设置 → 任务调度 | 查看活动任务、parked 等待治理任务、未知中断；查看模型请求排队与流槽时间 | 真实 Store DTO 投影 `activeCount` / `parkedCount`；只有 terminal+idle durable receipt 可 parked；未知中断继续占槽；缺 scheduler 样本显示未测量 | session lifecycle 定向测试及 CEO snapshot 合成测试 | 全局模型 pool 当前 cap 1；真实并行能力/模型渠道耗时仍未测。不要用 handoff 起止时间替代模型耗时 |

## 目前的测试证据

- 最终候选全插件测试：`work/full-build-20261111/workflow-worktree/workflow-evidence/candidate-final-full-tests-2026-11-11.log`，76 files / 491 passed / 1 skipped。唯一 skip 是 `synthetic-read-host-source.test.mjs` 中 Win32 同句柄原生 integration harness 未启用；这不是本轮功能的通过或失败证据。
- 最终候选 build：`work/full-build-20261111/workflow-worktree/workflow-evidence/candidate-final-build-2026-11-11.log`，`index.mjs` 863616 bytes，client bundle 1757237 bytes。只构建在 workflow worktree，没有复制到已部署 dist。
- 最终候选 check：`work/full-build-20261111/workflow-worktree/workflow-evidence/candidate-final-check-2026-11-11.log`，18 source checks + 37 client codecs passed。
- 最终 RC5 `defineTool` DSL/schema proof：`work/full-build-20261111/workflow-worktree/workflow-evidence/rc5-candidate-define-tool-proof.log`，workflow、archive governance、session checkpoint/handoff、subagent 与 CEO intake 共 6 个 native tools 编译成功，注册后释放至零工具；没有调用 DSH execution 或 Schedule API。
- CEO bridge 回归：`browser-bridge.test.mjs` 6/6 passed；涵盖认证 Owner bridge 手动巡查持久读回。
- scoped reader 恢复：`execution.test.mjs` 12/12 passed；临时项目任务：`temporary-assignment.test.mjs` 6/6 passed（各自单跑，避免并行 suite 的 5 秒用例超时）。这些是历史定向快照，当前候选最终测试结果以上方全量日志为准。
- History grant rotation 与三页读取整链：`work/full-build-20261111/archive-evidence/history-grant-rotation-and-recovery-integration-2026-11-11.log`，2/2 passed；包含 read-assigned-source queue 路径。
- Archive tools + history：`work/full-build-20261111/archive-evidence/archive-tools-and-history-integration-2026-11-11.log`，3/3 passed。
- 子代理授权端到端：`%TEMP%\dsh-subagent-budget-integration.log`，3/3 passed。
- Session slot park/reclaim：`%TEMP%\dsh-parked-slot-final-2026-11-11-v2.log`，46/46 passed；这是历史定向快照，当前候选最终测试结果以上方全量日志为准。
- 最终 synthetic UI 截图：`work/full-build-20261111/workflow-worktree/plugins/dsh-workbench/output/playwright/workflow-build-acceptance.png`。4397 隔离 Host 中从 CEO 日报运行手动巡查并读回快照及关联的待手动启动 CEO 任务，档案维护队列扫描 0 项；浏览器 console errors/warnings 均为 0。本次截图未准备技术收件会话，也没有模型调用、真实 DSH Session 或真实 Schedule。

## 明确未建与后续授权边界

| 类型 | 状态 |
|---|---|
| OS 级项目目录/终端/网络隔离执行后端 | **技术未建/未验证**：预检会准确显示未知或不支持。需要真实平台后端、可独立核验的版本/能力/授权证据；现有应用层 guard 不构成隔离。 |
| DSH Schedule 真实运行 | **source 已建、真实未启用**：adapter 支持真实 API 请求与删回执，但本轮没有准备真实 Session、创建真实 Schedule 或唤醒模型。需要 Owner 明确实际频率、可接受的巡查任务次数/成本以及何时启用。删除 schedule 不能撤回已经投递的消息。 |
| DSH 本地执行/真实模型语义路由 | **source 存在、真实未测**：任务结论依赖 Native 模型调用；缺授权/执行隔离会阻断。未对真实模型或业务文本运行。 |
| 真实会话正文和档案写回 | **source 与合成闭环已建、真实未授权/未验**：历史授权默认无 grant；正式档案 write-back 需要 Owner review、独立 Agent review 和源/读回验证。本轮未读取或写入真实正文。 |
| 真实公开探索 | **原有手动 connector 保留；本轮未联网**：需按既有每次授权手动请求。connector 来源独立性仍需真人核验。 |
| 模型渠道速度、并发和预算 | **未实测/未设值**：队列等待和共享流槽占用只在真实 scheduler hook 有数据后展示；不推断 provider 生成时间或成本。 |
