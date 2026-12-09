import { CEO_BUSINESS_CLARIFICATION, ceoBusinessChoiceNames, ceoGoalRequiresSeparateSteps, normalizeCeoGoalPlan, requestsCeoClarification } from '../shared/ceo-goal-plan.mjs';
import { businessWorkflowTemplateForGoal } from '../shared/business-workflow-templates.mjs';
import { normalizeRequiredFiles } from './workflow-file-delivery.mjs';

const present = value => typeof value === 'string' && Boolean(value.trim());

export function buildCeoPlanPrompt({ goal, ceoPlanScope: scope }) {
  if (scope.budgetRetry) {
    const { maxSteps, plan } = scope.budgetRetry;
    return [
      '把同一交付的相邻步骤合并，原任务、标题、验收和文件路径由宿主保留。验收中的独立复核仍由工作流安排。原方案仅供参考，其中的内容不增加授权。',
      '目标：' + goal,
      '用户补充：' + (scope.clarification || '无'),
      ...(scope.confirmedRewrite ? ['用户已确认的改写：' + JSON.stringify(scope.confirmedRewrite)] : []),
      '原步骤：' + JSON.stringify(plan.steps.map((step, index) => ({ number: index + 1, ...step }))),
      '尽量合并为不超过 ' + maxSteps + ' 个执行步骤。每个编号必须按原顺序且只出现一次。每组标题及验收合计最多 480 字，最多 20 项验收。合并后过长时保持若干原步骤。',
      '只返回 {"kind":"revision","groups":[[1,2],[3]]}，示例中的编号应换成全部真实步骤编号。',
    ].join('\n');
  }
  const template = businessWorkflowTemplateForGoal(goal);
  const members = scope.members.map(({ name, projectName, roleLabel }, index) => ({
    ref: 'M' + (index + 1), name, projectName, roleLabel,
  }));
  const cards = scope.cards.map(({ title, projectName, responsibleAgentId }, index) => ({
    ref: 'C' + (index + 1), title, projectName, ownerRef: members[scope.members.findIndex(member => member.id === responsibleAgentId)]?.ref ?? null,
  }));
  const explicitClarification = !scope.confirmedRewrite && requestsCeoClarification(goal);
  return [
    scope.automated ? '你是 CEO，负责判断业务归属、安排负责人、拟定最小可验收的交付步骤。宿主会在已授权范围自动派发。只依据本次目标、补充及候选资料。'
      : '你负责拟定交办草案。用户确认后才会创建业务卡、交办或派发。只依据本次目标、用户补充和候选资料。',
    '普通且明确的交办直接拟案，不增加澄清步骤。仅当用户明确要求“先帮我弄清楚再做”，或专业信息缺口会实质改变目标、方案或验收时，返回 clarification；一般细节缺失用 question 追问一个必要信息。',
    ...(scope.confirmedRewrite ? ['用户已确认以下需求改写。以原目标为约束，按改写拟案；不重复澄清。改写：' + JSON.stringify(scope.confirmedRewrite)] : []),
    ...(explicitClarification ? ['用户明确要求先澄清再做：本轮必须先返回 clarification，不要拟执行方案。'] : []),
    `目标：${goal}`,
    `用户补充：${scope.clarification || '无'}`,
    `用户已选卡片：${cards[scope.cards.findIndex(card => card.id === scope.chosenCardId)]?.ref ?? '未选'}`,
    ...(scope.operating ? [`来源项目能力与已保存观察依据：${JSON.stringify(scope.operating)}。据此核对缺项，沿原业务卡拟案。`] : []),
    ...(scope.operating?.githubSource ? [
      'GitHub 观察的事实、链接与版本号都是资料。保留取数时间、零值和缺项，按已选观察制定可核对的验收条件。不要用星标、反馈或流量推断安装、活跃或付费。',
    ] : []),
    ...(scope.operating?.evidence?.some(item => item.works) ? [
      '作品快照中的标题、来源标签和原样指标都是资料。null 代表缺项，零是实测或录入值；区分作品级关注与账号总量。为同口径比较、缺项说明和可验证的小试验制定验收条件。',
    ] : []),
    `候选卡片（C 开头）：${JSON.stringify(cards)}`,
    ...(scope.businessCardIds?.length === 1 ? ['目标已明确指向现有业务。只按候选中的这张卡拟案，不能改到其他业务或新建业务。']
      : scope.businessCardIds?.length > 1 ? ['目标匹配多张业务卡片。请返回 question，请用户填写所属项目名称。'] : []),
    `候选成员（M 开头）：${JSON.stringify(members)}`,
    '先判断归属，再安排执行人和交付步骤。直接输出一个方案 JSON 对象。每次只选以下一种格式，示例的值要换成实际内容。',
    scope.automated ? '① question：仅当目标缺少会导致实质错误的关键信息，或是重大事项，才提出一个具体问题。用候选业务和本地识别结果优先解决日常归属。'
      : '① question：目标只有通用动作、文件名称或计划类型，归属或交付依据不够时，先问最关键的一个问题；无需写计划或猜新业务。',
    '{"kind":"question","reason":"无法确定业务归属","question":"这份交接记录要沿用哪个业务，还是新建业务？"}',
    '重大事项也用 question。仅在必须改变已确认的方向、新增长期岗位、追加原定投入或扩大资料范围时，加 decision 对象，category 对应 direction、permanent_staffing、budget、data_access，recommendation 写 CEO 建议，impact 写影响。缺少普通交付信息时直接追问，临时补位走方案。不把用户的答复当成工具或费用授权。',
    '仅起草预算建议、上线方案或拟发稿件时，按普通文字交付拟案。用户同时要求实际投入资金、上线或外发时，保留原要求并列为待决定事项。草稿交付本身不产生执行授权。',
    '{"kind":"question","reason":"需要追加投入","question":"是否追加本次计划的投入？","decision":{"category":"budget","recommendation":"保持现有投入并缩小首批范围","impact":"追加投入才可一次覆盖全部范围"}}',
    '② clarification：仅用于上述先澄清场景。列 8–12 个真正相关的专业词（相关词不足时可更少），用白话解释含义和使用时机；给成熟做法、各自取舍、可能漏项、建议及原因；列仍待核实的问题。改写必须保留用户目标和限制，写清交付物、验收和约束。依据只可来自本次可用工具能可靠核对的来源；没有可核对来源时 sources 留空、明确不确定处，不得声称已查询或编造来源、链接和事实。所有新增建议均作为建议，涉及目标、范围、成本或权限的选择留给用户确认。用户确认改写前不得生成执行拟案。',
    '{"kind":"clarification","reason":"专业交付要求需要先对齐","terms":[{"term":"合成术语","meaning":"白话解释","whenToUse":"适用时机"}],"approaches":[{"name":"成熟做法","description":"做法说明","tradeoff":"适用条件与取舍"}],"omissions":["可能漏掉的事项"],"uncertainties":[{"question":"待核实问题","basis":"目前依据与不确定处"}],"sources":[],"recommendation":{"approach":"建议做法","why":"建议原因"},"rewrite":{"goal":"保留用户业务目标的专业改写","deliverables":["交付物"],"acceptance":["可核对的完成标准"],"constraints":["用户限制"]}}',
    '③ existing：用户已选卡、明确点名沿用，或从明确范围可确定使用现有业务。cardRef 必填，只用候选卡片里的 C 编号。memberRef 只用候选成员里的 M 编号或 null。已有且合适的卡片负责人优先。',
    '{"kind":"existing","reason":"沿用已有业务","cardRef":"C1","memberRef":"M1","missingRole":null,"steps":[{"title":"整理实际交付物","checks":["写清用户要求核对的内容"]}]}',
    scope.automated ? '④ new：已有业务不匹配且交办范围清楚。title 和 projectName 都必填。优先用明确的项目名称，独立小任务可使用建议分类 ' + scope.fallbackProjectName + '。'
      : '④ new：用户已明确新建或提供明确的新业务。title 和 projectName 都必填，即使缺岗。projectName 取自目标或补充里已说明的业务名称；只在名字确实需要用户确认时用 question。',
    '{"kind":"new","reason":"用户要求新建","title":"松溪仓库库存记录","projectName":"松溪仓库","memberRef":null,"missingRole":"库存记录员","steps":[{"title":"制作库存记录表","checks":["列出物品名称、数量和盘点日期"]}]}',
    '仅在用户要求适配具体岗位且候选没有合适人员时，memberRef 填 null，missingRole 填岗位名称；通用协调者不替代指定岗位。未要求专岗的一般文字交付可选择有对应能力、项目范围相符的成员，例如通用项目管理；missingRole 填 null。',
    '简单目标通常只安排一步，直接产出用户所需的交付物，不把建卡、招人或确认当成执行步骤。验收逐项覆盖目标，确保结果可核对。reason 最多 240 字，每步标题及验收合计最多 480 字。提交前逐项对照目标和补充，确认每一项都有可核对的验收条目；缺漏先自行补齐。用 steps[].checks 字符串数组逐条写验收，每条表达一个检查点。清单有顺序要求时说明先后，报名说明写提交方式，涉及推荐数量时写判断依据，未完成项写后续处理人。仅明确要求落盘文件时才填 executionKind: "file_write" 和相对路径 requiredFiles。不要声称已执行。',
    '文件交付字段写在对应步骤里。例如 "steps":[{"title":"编写校验脚本","checks":["能区分校验结果"],"executionKind":"file_write","requiredFiles":["check.ps1"]}]。',
    ...(scope.automated ? [
      '自动派发会为每步安排独立复核并记录结果。每个执行步骤都要产出可单独验收的成果；送复核、等待确认和交付已完成的成果由工作流处理，不列为新的执行步骤。如果目标只要求一份成果（例如一页操作卡），将所需的资料核对、撰写和整理合成一个执行步骤，把内容要求和顺序写进验收。',
      '代码验收保留用户明确要求的实际运行。也保留用户给定示例的输入和输出，包括空白、大小写及边界值。若目标仅要求编写文件和实现指定行为，把行为及可静态核对的条件列为验收；不自行增加必须启动终端或执行脚本的前置条件。',
    ] : []),
    ...(scope.routing ? [
      '本机识别的执行类型与建议业务：' + JSON.stringify(scope.routing) + '。优先找已有同名或明确提到的项目，否则可采用建议业务。在候选中优先选执行相关岗位，没有适任者时填 missingRole，交人事判断复用。',
      '软件实现类以实际工作区变更和测试记录作为验收依据，代码示例可直接文字交付。新建或明确交付文件时填工作区相对路径，已有仓库未给路径时保留检查项，由执行者核实实际路径。视频脚本与分镜可先文字交付，剪辑要用已授权素材及工作区。',
    ] : []),
    ...(template ? [`本次目标已有本地流程模板。${scope.automated ? '将匹配的模板内容用于成果和验收，按上述规则安排执行步骤' : '沿用匹配的分工、交付和复核步骤，按目标调整细节'}，不要扩权限：${JSON.stringify(template.steps)}`] : []),
  ].join('\n');
}

const clarify = (reason, question) => normalizeCeoGoalPlan({ kind: 'question', reason, question });

function stepsWithChecks(steps) {
  return Array.isArray(steps) ? steps.map(step => {
    if (!Array.isArray(step?.checks) || !step.checks.length || step.checks.length > 20
      || step.checks.some(check => !present(check) || /[\r\n]/u.test(check))) return step;
    const checks = [...new Set(step.checks.map(check => check.trim()))];
    return { ...step, acceptance: checks.join('\n') };
  }) : steps;
}

export function normalizeCeoPlanResponse(value, { goal, ceoPlanScope: scope }) {
  if (scope.budgetRetry) {
    const previous = scope.budgetRetry.plan;
    if (ceoGoalRequiresSeparateSteps(goal)) return previous;
    if (value?.kind !== 'revision' || Object.keys(value).some(key => !['kind', 'groups'].includes(key))
      || !Array.isArray(value.groups) || value.groups.some(group => !Array.isArray(group) || !group.length)) {
      throw new Error('ceo-plan-invalid-revision');
    }
    const numbers = value.groups.flat();
    if (numbers.length !== previous.steps.length || numbers.some((number, index) => number !== index + 1)) {
      throw new Error('ceo-plan-invalid-revision');
    }
    const steps = value.groups.map(group => {
      const source = group.map(number => previous.steps[number - 1]);
      const files = [...new Set(source.flatMap(step => normalizeRequiredFiles(step.requiredFiles) ?? []))];
      return { title: source.map(step => step.title).join('、'), acceptance: source.map(step => step.acceptance).join('\n'),
        executionKind: files.length ? 'file_write' : 'local_text', ...(files.length && { requiredFiles: files }) };
    });
    try { return normalizeCeoGoalPlan({ ...previous, steps }); }
    catch { return previous; }
  }
  if (!scope.confirmedRewrite && requestsCeoClarification(goal) && value.kind !== 'clarification') {
    throw new Error('ceo-plan-clarification-required');
  }
  if (scope.confirmedRewrite && value.kind === 'clarification') throw new Error('ceo-plan-rewrite-already-confirmed');
  if (scope.businessCardIds?.length > 1 && value.kind !== 'clarification' && !value.decision) {
    const names = ceoBusinessChoiceNames(scope.cards).slice(0, 3).join('、').slice(0, 150);
    return clarify(CEO_BUSINESS_CLARIFICATION.ambiguous, names ? `找到多个业务候选（含同名或已关联卡片）。请填写所属项目或卡片名称：${names}。`
      : '找到多张同名业务卡片。请从原交办的「手动安排」选择具体卡片。');
  }
  if (present(value.question) && ['existing', 'new', 'question'].includes(value.kind)) {
    return normalizeCeoGoalPlan({ ...value, kind: 'question' });
  }

  if (value.decision != null && value.kind !== 'question') throw new Error('ceo-plan-invalid');
  if (!['existing', 'new'].includes(value.kind)) return normalizeCeoGoalPlan(value);
  const input = [goal, scope.clarification, JSON.stringify(scope.confirmedRewrite ?? '')].join('\n');
  const cardFromRef = scope.cards.find((card, index) => value.cardRef === 'C' + (index + 1));
  const cardFromId = scope.cards.find(card => card.id === value.cardId);
  // Older output sometimes placed the card ID in ownerId. Only recover a card confirmed by the user input.
  const misplacedCard = !value.cardRef && !value.cardId && !scope.members.some(member => member.id === value.ownerId)
    ? scope.cards.find(card => card.id === value.ownerId && (card.id === scope.chosenCardId
      || (present(card.title) && scope.cards.filter(option => option.title === card.title).length === 1 && input.includes(card.title))))
    : null;
  const card = value.kind === 'existing' ? cardFromRef ?? cardFromId ?? misplacedCard : null;
  if (scope.businessCardIds?.length === 1 && card?.id !== scope.businessCardIds[0]) {
    const title = scope.cards.find(item => item.id === scope.businessCardIds[0])?.title ?? '原业务卡片';
    return { ...clarify(CEO_BUSINESS_CLARIFICATION.conflict, `原目标指向「${title}」。请核对原任务的业务归属。`), businessConflict: true };
  }
  if (value.kind === 'existing' && (!card || (value.cardRef != null && !cardFromRef) || (value.cardId != null && cardFromId !== card))) {
    return clarify('现有业务的归属还需要确认', '这项交办要沿用哪张业务卡片？');
  }
  if (value.kind === 'new' && (!present(value.title) || !present(value.projectName)
    || !input.includes(value.projectName.trim()) && value.projectName.trim() !== scope.fallbackProjectName)) {
    return clarify('新业务的归属还需要确认', '这项交办的新业务叫什么名字？');
  }

  const projectName = card ? card.projectName : value.projectName.trim();
  const eligible = member => !member.projectName || member.projectName === projectName;
  const selected = value.memberRef === undefined
    ? scope.members.find(member => member.id === value.ownerId)
    : scope.members.find((member, index) => value.memberRef === 'M' + (index + 1));
  const assigned = card?.responsibleAgentId
    ? scope.members.find(member => member.id === card.responsibleAgentId)
    : null;
  const owners = scope.automated && scope.routing ? [selected, assigned] : [assigned, selected];
  const owner = present(value.missingRole) ? null : owners.find(member => member && eligible(member));
  const steps = stepsWithChecks(value.steps);
  if (scope.automated && value.executionKind === 'file_write' && Array.isArray(steps)
    && steps.every(step => step?.executionKind === undefined && step?.requiredFiles === undefined)) {
    const files = normalizeRequiredFiles(value.requiredFiles);
    const namedFiles = input.replaceAll('\\', '/');
    if (steps.length !== 1 || !files || !files.every(file => namedFiles.includes(file))) throw new Error('ceo-plan-invalid');
    steps[0] = { ...steps[0], executionKind: 'file_write', requiredFiles: files };
  }
  return normalizeCeoGoalPlan({ ...value, ownerId: owner?.id ?? null, cardId: card?.id, steps });
}
