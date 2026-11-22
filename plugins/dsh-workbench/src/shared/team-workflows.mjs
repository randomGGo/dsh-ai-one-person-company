const VIDEO_WORKFLOWS = {
  script: {
    id: 'video-script-storyboard', title: '脚本与分镜', roles: ['director', 'writer', 'storyboard', 'contentReviewer'],
    input: '用户确认的主题、受众、时长、发布比例和已有约束；缺失项先列待确认。',
    output: '脚本与逐镜分镜表，含镜头编号、画面/声音提示、预计时长及待补素材清单。',
    acceptance: '脚本时长与目标一致；每段脚本有对应镜头；镜头编号连续、时长可核对；内容审核列出证据和可执行返工项；项目负责人安排返工并核对后续交接。',
  },
  edit: {
    id: 'video-existing-footage-edit', title: '用已有素材剪成片', roles: ['footage', 'editor', 'contentReviewer'],
    input: '用户明确列出的素材清单与成片目标；本流程不会自行读取真实文件。',
    output: '素材编号与时间码清单、粗剪顺序/删改点、可播放成片、素材来源/时间码及审核记录。',
    acceptance: '使用素材均能回指来源和时间码；最终成片可播放且覆盖目标信息；审核记录指出画面/声音问题和可执行返工项；项目负责人安排返工并核对后续交接；粗剪只作为中间交接，不自动发布。',
  },
};
export const ROLE_SET = {
  hr: { name: '人力资源 Agent', roleLabel: '人力资源', description: '协调项目团队配置；不授予其他项目、档案、文件、模型或执行权限。', projectName: null },
  developer: { name: '软件开发 Agent', roleLabel: '软件开发', description: '负责本项目的软件实现；仅为项目职责配置，不自动执行代码任务。' },
  reviewer: { name: '技术复核 Agent', roleLabel: '技术复核', description: '独立检查本项目的软件实现；不代替用户批准发布或授权。' },
  lead: { name: '技术负责人 Agent', roleLabel: '技术负责人', description: '负责本项目技术拆分与实现，可承担开发；不自动执行代码任务。' },
  backend: { name: '后端开发 Agent', roleLabel: '后端开发', description: '负责本项目后端与数据接口实现；不自动执行代码任务。' },
  frontend: { name: '前端开发 Agent', roleLabel: '前端开发', description: '负责本项目界面与交互实现；不自动执行代码任务。' },
  ux: { name: '产品与 UX Agent', roleLabel: '产品与 UX', description: '按明确提出的需求梳理本项目产品流程与界面体验；不自动执行代码任务。' },
  ops: { name: '部署运维 Agent', roleLabel: '部署运维', description: '按明确提出的需求负责本项目 CI/CD 或部署监控规划；正式发布仍需用户明确授权。' },
  data: { name: '数据工程 Agent', roleLabel: '数据工程', description: '按明确提出的需求负责本项目多源同步与数据流水线设计；不自动执行代码任务。' },
  director: { name: '视频导演 Agent', roleLabel: '导演', description: '将已确认主题和约束整理为脚本与分镜制作方案。' },
  writer: { name: '视频编剧 Agent', roleLabel: '编剧', description: '编写可拍摄或可剪辑的脚本，逐段对应画面和声音。' },
  storyboard: { name: '分镜设计 Agent', roleLabel: '分镜设计', description: '将脚本拆成镜头，标明景别、画面、时长和声音提示。' },
  footage: { name: '素材整理 Agent', roleLabel: '素材整理', description: '按素材编号和时间码盘点已有素材，标记可用镜头与缺口。' },
  editor: { name: '视频剪辑 Agent', roleLabel: '视频剪辑', description: '按确认的成片目标和镜头清单组织粗剪及修改记录。' },
  contentReviewer: { name: '视频内容审核 Agent', roleLabel: '内容审核', description: '独立核对视频脚本/成片与目标、来源和时间码，记录问题证据与返工项。' },
};

const ROLE_GUIDES = {
  developer: ['负责人确认的功能范围、验收条件和实现基线。', '可核对的实现变更、成果版本和影响范围。', '说明修改对应哪条需求，逐项记录运行、失败、跳过和未运行。', '范围变化、业务数据或新的执行权限需要确认时暂停对应操作。'],
  lead: ['已确认的项目目标、约束和现有实现。', '可派发的步骤、依赖、接口边界和验收清单。', '明确每步交给谁、接收什么、交出什么及复核者。', '关键架构选择、接口冲突或投入变化交用户决定。'],
  backend: ['技术负责人的接口边界、数据和鉴权要求。', '接口与数据变更说明、兼容策略和验证记录。', '核对输入校验、权限、持久化与失败重试，保留接口样例和结果。', '生产数据、迁移或外部依赖超出授权时先确认。'],
  frontend: ['已确认页面流程、接口约定和目标设备范围。', '可查看的界面、操作路径和对应版本。', '核对本次涉及的主要操作、加载、空状态及失败反馈。', '接口未定、设计取舍影响业务或需要真实账户时先确认。'],
  reviewer: ['实现变更、具体交付版本、验收条件和执行记录。', '独立复核记录，包含依据、暂无法核对的条目及返工项。', '逐项给出通过、返工或待核验及证据，区分静态检查和实际运行。', '缺少可信运行证据时列明缺口；上线或接受由用户决定。'],
  ux: ['已确认的业务目标、使用人群、主要场景和限制。', '主要操作流程、需要确认的方案和界面验收要点。', '用一个典型场景验证操作路径和反馈，标出未验证的设备。', '业务规则或取舍会改变范围时交用户决定。'],
  ops: ['候选包版本、目标环境、发布范围及回退条件。', '发布步骤、验证清单、监控与回退方案。', '列清版本、备份、启动检查和回退证据的入口。', '生产部署、凭据、外部通知和服务中断须另行批准。'],
  data: ['已明确的数据源、更新范围、目标结构与维护者。', '映射、同步规则、异常处理和数据核对记录。', '核对粒度、去重、缺失和重复执行结果。', '真实数据读写、新来源或破坏性变更须明确确认。'],
  director: ['用户确认的主题、受众、发布比例、时长与素材限制。', '制作结构、重点镜头、脚本与分镜交接要求。', '核对成片目标和素材限制已落实到脚本分段。', '主题、版权或传播口径不明确时交用户确认。'],
  writer: ['导演确认的结构、主题和时长。', '按段可交接的脚本及画面、声音提示。', '每段脚本可以回指场景、预计时长和所需素材。', '关键信息无法核实时标明待确认。'],
  storyboard: ['确认后的脚本阶段与画面约束。', '逐镜编号、画面、声音、预计时长及待补素材表。', '检查镜头编号连续，逐段回指脚本并核对总时长。', '现有素材或拍摄能力无法满足关键镜头时提出可选方案。'],
  footage: ['明确列出的素材、允许查看的范围及成片要求。', '素材清单、定位时间码、可用镜头及缺口。', '核对素材来源和时间码可追溯。', '素材访问、版权或补拍需要确认时先说明。'],
  editor: ['素材清单、允许使用的源文件及确认的剪辑目标。', '可播放成片、修改记录及关键镜头来源和时间码。', '检查成片可播放、保留目标信息、交接素材可追溯。', '素材授权、发布或超出范围的更改须确认。'],
  contentReviewer: ['待审的脚本与分镜，或实际成片及同版素材记录。', '独立审核结果、可定位的问题证据及返工项。', '按当前任务核对镜头对应和时长，或核对播放、素材来源与时间码。', '无可用成果、来源未核实或发布前决定交用户处理。'],
};

export function teamRoleGuide(roleKey) {
  const role = ROLE_SET[roleKey];
  const guide = ROLE_GUIDES[roleKey];
  if (!role || !Array.isArray(guide)) return null;
  const [input, deliverable, review, escalation] = guide;
  const source = ['director', 'writer', 'storyboard', 'footage', 'editor', 'contentReviewer'].includes(roleKey)
    ? 'Open Film Skills、DirectorX' : 'Agency Agents、BMad、gstack';
  return { roleKey, version: 1, roleLabel: role.roleLabel, input, deliverable, review, escalation, source };
}
const RESEARCH_OR_CONDITIONAL = /(研究|调研|分析|规划|讨论|教程|学习|了解|比较|评估|方案|想法|灵感|记录|记下来|如果|假如|也许|可能|考虑|暂时不|先不|不要|不需要|以后再|是否要|想不想)/;
const SOFTWARE_NON_BUILD = /(研究|调研|分析|规划|讨论|方案|教程|学习|了解|比较|评估|运营|文案|设计稿)/;
const SOFTWARE_CONDITIONAL = /(如果|假如|也许|可能|考虑|暂时不|先不|不要|不需要|以后再|是否要)/;

export function softwareProjectFromGoal(goal) {
  if (typeof goal !== 'string' || goal.length > 500 || SOFTWARE_CONDITIONAL.test(goal) || SOFTWARE_NON_BUILD.test(goal)) return null;
  const match = goal.match(/(?:做|写|制作|开发|搭建|构建|实现|创建)(?:一个|一款)?\s*([^，。；;\n]{1,50}?(?:网站|网页|小程序|软件|应用|系统|客户端))/);
  if (!match) return null;
  const projectName = match[1].replace(/^(?:一个|一款|名为|叫做)/, '').trim();
  if (!projectName || /^(?:网站|网页|小程序|软件|应用|系统|客户端)$/.test(projectName)) return null;
  return { projectName, kind: /小程序/.test(projectName) ? 'mini-program' : 'software' };
}

export function softwareRoleKeysForGoal(goal) {
  const roles = /(登录|支付|预约|订单|会员|数据库|数据|购物车|搜索|消息|注册)/.test(goal)
    ? ['lead', 'backend', 'frontend', 'reviewer'] : ['developer', 'reviewer'];
  if (/(产品设计|交互设计|用户体验|UX|UI|界面设计)/i.test(goal)) roles.push('ux');
  if (/(部署|上线|运维|监控|CI\/CD|流水线)/.test(goal)) roles.push('ops');
  if (/(多源|多数据源|数据同步|数据管道|ETL)/.test(goal)) roles.push('data');
  return roles;
}

export function teamRoleMarkersFromInstructions(instructions) {
  const marker = typeof instructions === 'string' ? instructions.split(/\r?\n/, 1)[0] : '';
  const match = /^<!-- dsh-team-preset:[^:]+:(.+) -->$/.exec(marker);
  return match && Object.values(ROLE_SET).some((role) => role.roleLabel === match[1]) ? [match[1]] : [];
}

export function teamAgentMatchesRole(agent, roleKey) {
  const role = ROLE_SET[roleKey];
  if (!role) return false;
  return agent.roleLabel === role.roleLabel
    || (!agent.roleLabel && agent.name === role.name)
    || agent.teamRoleMarkers?.includes(role.roleLabel) === true
    || teamRoleMarkersFromInstructions(agent.instructions).includes(role.roleLabel);
}

function teamRoleInstruction(workflow, roleKey, goal) {
  const role = ROLE_SET[roleKey];
  if (!role) return '';
  const guide = teamRoleGuide(roleKey);
  const wechat = !workflow.id.startsWith('video-') && /(微信|小程序)/.test(goal)
    ? '\n\n## 微信小程序补充检查\n核对目标基础库与真机差异、授权弹窗和登录/支付边界、页面路径与分包限制、弱网及审核要求；仅检查本次涉及范围并记录设备/版本。'
    : '';
  const refs = workflow.id.startsWith('video-')
    ? '\n\n## 参考适配\n根据 Open Film Skills 的视频制作职责及 DirectorX 的素材编号/时间码与独立播放复核思路概括，未复制其原文。\n- https://github.com/62656456/ai-film-skills/blob/main/skills/produce-ai-video/SKILL.md\n- https://github.com/savebees/DirectorX#agent-roles'
    : '\n\n## 参考适配\n参考 Agency Agents、BMad 的职责与交接方式，以及 gstack 的阶段检查和复核证据。\n- https://github.com/msitarzewski/agency-agents/blob/main/strategy/runbooks.json\n- https://github.com/bmad-code-org/BMAD-METHOD/blob/main/docs/reference/skills-and-agents.md\n- https://github.com/garrytan/gstack/tree/0326b144af36676d599dcf63a9fad9a870d22ed6';
  return `<!-- dsh-team-preset:${workflow.id}:${role.roleLabel} -->\n# ${role.roleLabel} · ${workflow.projectName}\n\n岗位职责版本 ${guide.version}\n\n${role.description}\n\n## 岗位输入\n${guide.input}\n\n## 本岗位交付\n${guide.deliverable}\n\n## 交接与验收\n${guide.review}\n\n## 需人工决定\n${guide.escalation}\n\n## 团队交接\n${workflow.input}\n${workflow.output}\n${workflow.acceptance}${wechat}${refs}\n\n此配置只定义岗位职责与验收标准，不授予文件、档案、模型或执行权限。`;
}

function teamRolePermissionNote(roleKey) {
  if (['developer', 'lead', 'backend', 'frontend', 'ux'].includes(roleKey)) return '可能需另行申请：当前项目工作区读取/写入；运行命令或部署仍需单独授权。';
  if (roleKey === 'reviewer' || roleKey === 'contentReviewer') return '可能需另行申请：仅读取本次明确交付物、实现/审核证据；不申请写入或发布权限。';
  if (roleKey === 'footage') return '可能需另行申请：仅读取用户明确指定的素材目录；不自动读取其他文件。';
  if (roleKey === 'editor') return '可能需另行申请：读取指定素材，并在指定项目工作区写入剪辑工程/成片；不自动发布。';
  if (roleKey === 'ops') return '可能需另行申请：仅读取部署配置；执行部署、凭据访问和外发各自单独授权。';
  if (roleKey === 'data') return '可能需另行申请：读取明确指定的数据源；写入目标库或启动同步另行授权。';
  return '可能需另行申请：读取明确指定的项目说明；写入交付目录需另行授权。';
}

function videoTopicFromGoal(goal) {
  const quoted = goal.match(/[“「『]([^”」』]{2,50})[”」』]/)?.[1]?.trim();
  return quoted
    || goal.match(/给\s*[「“]?([^「」“”\s]{2,40})[」”]?\s*(?:写|制作|做).{0,12}(?:一期)?视频脚本/)?.[1]?.trim()
    || goal.match(/用(?:已有(?:的)?|我拍的|拍的)?\s*[「“]?([^「」“”\s]{2,40}?)[」”]?(?:实拍|拍摄)?素材/)?.[1]?.trim()
    || goal.match(/([^，。；;\n]{2,40}?视频)(?=.{0,24}(?:脚本与分镜|已有素材.*剪成片))/)?.[1]?.trim()
    || null;
}

export function videoWorkflowForGoal(goal, projectName = null) {
  if (typeof goal !== 'string' || RESEARCH_OR_CONDITIONAL.test(goal)) return null;
  const workflow = /(?:给|为).{0,50}(?:写|制作|做).{0,20}(?:视频)?脚本.{0,8}(?:和|与)?分镜|脚本与分镜/.test(goal) ? VIDEO_WORKFLOWS.script
    : /(?:用|将|把).{0,30}素材.{0,16}(?:剪成片|剪.{0,8}视频)/.test(goal) ? VIDEO_WORKFLOWS.edit : null;
  if (!workflow) return null;
  const topic = videoTopicFromGoal(goal);
  const namedTopic = topic && !/^(?:视频|短视频|脚本与分镜|成片|素材剪辑)$/.test(topic) ? topic : null;
  if (!projectName && !namedTopic) return null;
  return { ...workflow, projectName: projectName || namedTopic, topic: namedTopic };
}

export function videoWorkflowTemplate(templateId, projectName) {
  const workflow = Object.values(VIDEO_WORKFLOWS).find((item) => item.id === templateId);
  return workflow && projectName ? { ...workflow, projectName, topic: projectName } : null;
}

function teamCandidatesForRole(agents, projectName, roleKey) {
  return agents.filter(agent => agent.projectName === projectName && teamAgentMatchesRole(agent, roleKey))
    .sort((left, right) => Number(right.status === 'enabled') - Number(left.status === 'enabled'))
    .map(agent => ({ id: agent.id, name: agent.name, status: agent.status ?? 'unknown' }));
}

export function teamProposalForTemplate(templateId, projectName, goal = '', agents = []) {
  const name = typeof projectName === 'string' ? projectName.trim() : '';
  if (!name) return null;
  let workflow;
  let roles;
  if (templateId === 'software-build') {
    workflow = softwareWorkflowForProject(name);
    roles = softwareRoleKeysForGoal(goal || name);
  } else {
    workflow = videoWorkflowTemplate(templateId, name);
    roles = workflow?.roles ?? [];
  }
  if (!workflow) return null;
  return {
    workflow,
    roles: roles.map((key) => {
      const role = ROLE_SET[key];
      const candidates = teamCandidatesForRole(agents, name, key);
      return {
        key,
        roleLabel: role.roleLabel,
        name: role.name,
        description: role.description,
        existing: candidates[0] ?? null,
        candidates,
        duplicateCount: Math.max(0, candidates.length - 1),
        guide: teamRoleGuide(key),
        instruction: teamRoleInstruction(workflow, key, goal || name),
        canCreate: candidates.length === 0,
        permissionNote: `${teamRolePermissionNote(key)}本提案不授予权限，也不会创建权限申请。`,
      };
    }),
  };
}

export function softwareWorkflowForProject(projectName) {
  if (!projectName) return null;
  return {
    id: 'software-build', title: '软件实现与独立验收', projectName,
    input: '本项目目标、明确范围及现有实现；缺少关键决策时先列问题。',
    output: '实现变更、聚焦验证结果、独立复核证据与待返工项。',
    acceptance: '需求范围可追溯；相关检查通过并记录结果；独立复核与作者分开，给出证据和可执行返工项；项目负责人安排返工并核对后续交接；发布或授权仍由用户决定。',
  };
}

export function teamWorkflowForGoal(goal, projectName = null, agents = []) {
  const video = videoWorkflowForGoal(goal, projectName);
  const hasSoftwareTeam = ['developer', 'lead', 'backend', 'frontend'].some((key) => agents.some((agent) => agent.projectName === projectName && teamAgentMatchesRole(agent, key)));
  if (!video && (!projectName || (!hasSoftwareTeam && !softwareProjectFromGoal(goal)))) return null;
  const workflow = video ?? softwareWorkflowForProject(projectName);
  const roles = video?.roles ?? softwareRoleKeysForGoal(goal);
  return { ...workflow, staffing: roles.map(key => ({ key, roleLabel: ROLE_SET[key].roleLabel,
    candidates: teamCandidatesForRole(agents, workflow.projectName, key), permissionNote: teamRolePermissionNote(key) })) };
}
