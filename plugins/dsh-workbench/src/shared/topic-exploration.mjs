export const SYNTHETIC_TOPIC_CATALOG = [
  { id: 'content-hook', keywords: ['内容', '短视频', '互动'], title: '表达开场结构', sourceTitle: '合成目录：内容主题示例', note: '合成条目，仅用于演示，不代表真实来源。' },
  { id: 'content-audience', keywords: ['内容', '受众', '互动'], title: '受众需求拆分', sourceTitle: '合成目录：受众需求示例', note: '合成条目，仅用于演示，不代表真实来源。' },
  { id: 'project-release', keywords: ['开源', '发布', '项目'], title: '发布检查项整理', sourceTitle: '合成目录：发布流程示例', note: '合成条目，仅用于演示，不代表真实来源。' },
];

export function normalizeTopicCandidateKey(value) {
  return value.normalize('NFC').trim().replace(/\s+/gu, ' ').toLowerCase();
}

function requiredText(value, field, max) {
  if (typeof value !== 'string' || !value.trim() || value.trim().length > max) throw new Error(`invalid-${field}`);
  return value.trim();
}

export function validatePublicTopicSourceUrl(value) {
  if (typeof value !== 'string' || /[\u0000-\u001f\u007f\\]/u.test(value)) throw new Error('invalid-topic-source-url');
  const sourceUrl = requiredText(value, 'topic-source-url', 2048);
  if (!/^https:\/\//i.test(sourceUrl)) throw new Error('invalid-topic-source-url');
  if (sourceUrl.includes('?') || sourceUrl.includes('#')) throw new Error('topic-source-query-or-fragment-forbidden');
  let url;
  try { url = new URL(sourceUrl); } catch { throw new Error('invalid-topic-source-url'); }
  const host = url.hostname.toLowerCase();
  const localSuffixes = ['localhost', 'local', 'internal', 'lan', 'home', 'home.arpa', 'test', 'invalid', 'example'];
  if (url.protocol !== 'https:' || url.username || url.password || url.port
    || host.startsWith('[') || /^(?:\d{1,3}\.){3}\d{1,3}$/.test(host) || !host.includes('.') || host.endsWith('.')
    || localSuffixes.some((suffix) => host === suffix || host.endsWith(`.${suffix}`))
    || !/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/i.test(host)) {
    throw new Error('topic-source-must-be-public-https-domain');
  }
  const pathname = url.pathname.replace(/%([0-9a-f]{2})/gi, (_match, hex) => {
    const character = String.fromCharCode(Number.parseInt(hex, 16));
    return /^[A-Za-z0-9._~-]$/.test(character) ? character : `%${hex.toUpperCase()}`;
  });
  return { sourceUrl, canonicalUrl: `${url.origin}${pathname}` };
}

export function publicTopicSourceIdentity(source) {
  if (typeof source?.sourceUrl === 'string') {
    try { return `public:${validatePublicTopicSourceUrl(source.sourceUrl).canonicalUrl}`; } catch {}
  }
  return typeof source?.sourceKey === 'string' ? source.sourceKey : null;
}

export function publicTopicSourcesMatch(left, right) {
  const identity = publicTopicSourceIdentity(left);
  return identity !== null && identity === publicTopicSourceIdentity(right);
}

export function prepareTopicExploration(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('invalid-topic-exploration-input');
  const mode = input.mode;
  const allowed = mode === 'synthetic'
    ? ['topic', 'mode']
    : mode === 'public_declaration' ? ['topic', 'mode', 'candidateTitle', 'sourceTitle', 'sourceUrl', 'note'] : [];
  if (!allowed.length || Object.keys(input).some((key) => !allowed.includes(key))) throw new Error('invalid-topic-exploration-input');
  const topic = requiredText(input.topic, 'topic', 120);
  const topicKey = normalizeTopicCandidateKey(topic);
  let entries;
  if (mode === 'synthetic') {
    entries = SYNTHETIC_TOPIC_CATALOG.filter((entry) => entry.keywords.some((keyword) => topicKey.includes(keyword))).map((entry) => ({
      title: entry.title,
      source: {
        sourceKey: `synthetic:${entry.id}`,
        sourceType: 'synthetic',
        submittedTitle: entry.title,
        sourceTitle: entry.sourceTitle,
        sourceUrl: null,
        note: entry.note,
      },
    }));
  } else {
    const title = requiredText(input.candidateTitle, 'topic-candidate-title', 120);
    const sourceTitle = requiredText(input.sourceTitle, 'topic-source-title', 160);
    const { sourceUrl, canonicalUrl } = validatePublicTopicSourceUrl(input.sourceUrl);
    if (input.note !== undefined && (typeof input.note !== 'string' || input.note.length > 240)) throw new Error('invalid-topic-candidate-note');
    entries = [{
      title,
      source: {
        sourceKey: `public:${canonicalUrl}`,
        sourceType: 'public_declared',
        submittedTitle: title,
        sourceTitle,
        sourceUrl,
        canonicalUrl,
        note: typeof input.note === 'string' ? input.note.trim() : '',
      },
    }];
  }
  return { topic, topicKey, mode, entries };
}
