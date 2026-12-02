// Durable regression fixture transcribed from F:/AI/codeXtemp/2026-12-01/u/work/ceo-eval-cases.mjs.
// Baseline field edit counts come from run-ceo-default-eval.mjs; staffing owner assignment is now tied to the saved hire.
export const ceoGoalUpdateCases = [
  { id: 'N1', category: 'new', edits: 0, goal: '为海盐烘焙铺新建项目，整理开店前检查清单，确认每天可以照单检查。', title: '海盐烘焙开店检查', project: '海盐烘焙铺', step: '整理开店前检查清单', acceptance: '列出开店前检查项、检查顺序和每天确认的方法。' },
  { id: 'N2', category: 'new', edits: 3, goal: '给山岚民宿建立一个新业务卡，安排整理入住指引，让第一次来的客人知道怎么进门、联系值班人员和遇到进门问题时该怎么办。', title: '山岚民宿入住指引', project: '山岚民宿', rawTitle: '入住相关', step: '整理入住指引', rawStep: '准备资料', rawAcceptance: '完成入住指引。', acceptance: '写清进门方式、值班联系方式和遇到问题时的处理步骤。' },
  { id: 'N3', category: 'new', edits: 2, goal: '新建北岸读书会项目，准备每月活动的报名说明，让参与者看得懂时间、人数和报名截止日。', title: '北岸读书会报名说明', project: '北岸读书会', rawProject: '通用事务', step: '整理报名说明', rawAcceptance: '说明活动时间和报名方式。', acceptance: '列出活动时间、人数上限、报名截止日和提交报名的方法。' },
  { id: 'R1', category: 'existing', edits: 0, goal: '沿用兰亭门店巡检卡片，补一份闭店检查表，确认收银、门窗和电源都有人逐项核对。', card: 'orchid', step: '整理闭店检查表', acceptance: '逐项列出收银、门窗和电源的检查方法。' },
  { id: 'R2', category: 'existing', edits: 2, goal: '请在新手摄影微课现有卡片下安排课程器材清点单，注明借出和归还时分别检查什么。', card: 'course', rawCard: 'orchid', step: '整理器材清点单', rawAcceptance: '列出器材名称和数量。', acceptance: '列出器材名称、借出检查、归还检查和数量核对方法。' },
  { id: 'R3', category: 'existing', edits: 3, goal: '不要另建项目，请关联青禾商品目录，安排核对补货清单，并标出商品、现存数量和建议补货数。', card: 'catalog', rawCard: 'course', rawStep: '核对补货清单', step: '整理商品补货清单', rawAcceptance: '找出需要补货的商品。', acceptance: '逐项列出商品名称、当前库存、建议补货数和判断依据。' },
  { id: 'Q1', category: 'question', edits: 0, goal: '整理线上订单交接记录。', question: '这项工作是新建业务，还是沿用已有卡片？', clarification: '请新建「线上订单交接」业务；每条记录要有订单编号、交接人、时间和待处理事项。', expected: { kind: 'new', title: '线上订单交接', project: '线上订单', step: '整理线上订单交接模板', acceptance: '每条记录包含订单编号、交接人、交接时间和待处理事项。' } },
  { id: 'Q2', category: 'question', edits: 0, goal: '安排一个每周工作计划。', question: '要沿用现有卡片，还是建立一个新业务？', clarification: '沿用「兰亭门店巡检」，计划只排门店巡检工作，周一列本周检查点，周五记录未完成项。', expected: { kind: 'existing', card: 'orchid', step: '安排每周巡检计划', acceptance: '周一列出本周检查点，周五登记未完成项及后续处理人。' } },
  { id: 'Q3', category: 'question', edits: 0, goal: '准备一份活动资料。', question: '请说明活动名称、资料用途，以及需要沿用哪张卡片或新建业务。', clarification: '这是摄影入门课的室外练习资料，沿用「新手摄影微课」，列拍摄地点、集合时间、携带器材和安全提醒。', expected: { kind: 'existing', card: 'course', step: '整理室外练习资料', acceptance: '列出拍摄地点、集合时间、携带器材和安全提醒。' } },
  { id: 'H1', category: 'staffing', edits: 0, goal: '给森屿咖啡馆新建门店资料项目，编每日温度记录表，明确记录时段、单位和异常备注。须由门店温度记录员执行，现有通用成员只协调。', hire: '门店温度记录员', title: '森屿温度记录', project: '森屿咖啡馆', step: '整理每日温度记录表', acceptance: '列出记录时段、温度单位和异常备注栏。' },
  { id: 'H2', category: 'staffing', edits: 0, goal: '为岩川民宿新建布草管理项目，整理换房补充清单，写清房间、品项、数量和复查人。执行人需要是布草盘点员，现有通用成员只协调。', hire: '布草盘点员', title: '岩川布草补充清单', project: '岩川民宿', step: '整理换房布草补充清单', acceptance: '按房间列出布草品项、数量和复查人。' },
  { id: 'H3', category: 'staffing', edits: 0, goal: '沿用「星野社群欢迎资料」卡片，准备新人入群指南，写明群规、求助入口和首周任务。执行人需要是社群新人引导员，现有通用成员只协调。', hire: '社群新人引导员', card: 'welcome', step: '编写新人入群指南', acceptance: '写明群规、求助入口和首周任务。' },
];
