import { createHash } from 'node:crypto';
import dns from 'node:dns/promises';
import https from 'node:https';
import net from 'node:net';

export const PUBLIC_SKILL_CATALOG = Object.freeze([
  Object.freeze({
    name: 'DOCX 文档技能',
    description: 'Anthropic 官方公开文档技能示例；仅预览文本并创建可编辑草稿。',
    url: 'https://github.com/anthropics/skills/blob/1780c5e5a552fd4d1c9d6a7b0cab26b0c2bef064/skills/docx/SKILL.md',
  }),
  Object.freeze({
    name: 'PDF 文档技能',
    description: 'Anthropic 官方公开文档技能示例；仅预览文本并创建可编辑草稿。',
    url: 'https://github.com/anthropics/skills/blob/1780c5e5a552fd4d1c9d6a7b0cab26b0c2bef064/skills/pdf/SKILL.md',
  }),
  Object.freeze({
    name: 'XLSX 表格技能',
    description: 'Anthropic 官方公开表格技能示例；仅预览文本并创建可编辑草稿。',
    url: 'https://github.com/anthropics/skills/blob/1780c5e5a552fd4d1c9d6a7b0cab26b0c2bef064/skills/xlsx/SKILL.md',
  }),
]);

const MAX_BYTES = 100_000;
const TIMEOUT_MS = 8_000;
const MAX_CONCURRENT = 2;

function reject(code) { throw new Error(code); }

function normalizeSkillUrl(input) {
  if (typeof input !== 'string' || input.length > 2048 || input.trim() !== input) reject('invalid-public-skill-url');
  let url;
  try { url = new URL(input); } catch { reject('invalid-public-skill-url'); }
  if (url.protocol !== 'https:' || url.username || url.password || url.port || url.search || url.hash) reject('invalid-public-skill-url');
  if (url.hostname === 'github.com') {
    const parts = url.pathname.split('/').filter(Boolean);
    if (parts.length < 5 || parts[2] !== 'blob' || !/^[A-Za-z0-9._-]+$/.test(parts[3])
      || parts.at(-1) !== 'SKILL.md' || parts.some((part) => part === '.' || part === '..')) reject('unsupported-public-skill-url');
    const [owner, repository, , ref, ...path] = parts;
    url = new URL(`https://raw.githubusercontent.com/${owner}/${repository}/${ref}/${path.join('/')}`);
  } else if (url.hostname !== 'raw.githubusercontent.com') reject('unsupported-public-skill-host');
  if (url.hostname !== 'raw.githubusercontent.com' || url.pathname.split('/').includes('..') || !url.pathname.endsWith('/SKILL.md')) {
    reject('unsupported-public-skill-url');
  }
  url.hostname = url.hostname.toLowerCase();
  url.pathname = url.pathname.split('/').map((part) => encodeURIComponent(decodeURIComponent(part))).join('/');
  return url;
}

function isPublicAddress(address) {
  const family = net.isIP(address);
  if (family === 4) {
    const octets = address.split('.').map(Number);
    const [a, b] = octets;
    return !(a === 0 || a === 10 || a === 127 || (a === 100 && b >= 64 && b <= 127)
      || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31)
      || (a === 192 && [0, 168].includes(b)) || (a === 192 && b === 88 && octets[2] === 99)
      || (a === 198 && [18, 19, 51].includes(b))
      || (a === 203 && b === 0) || a >= 224);
  }
  if (family !== 6) return false;
  const value = address.toLowerCase();
  const second = value.split(':')[1] || '0';
  const secondGroup = Number.parseInt(second || '0', 16);
  const isDocumentationRange = value.startsWith('2001:') && secondGroup === 0xdb8;
  return (value.startsWith('2') || value.startsWith('3'))
    && !value.startsWith('2002:') && !value.startsWith('3fff:')
    && !(value.startsWith('2001:') && secondGroup <= 0x1ff) && !isDocumentationRange;
}

async function lookupPublic(hostname) {
  const records = await dns.lookup(hostname, { all: true, verbatim: true });
  if (!records.length || records.some(({ address }) => !isPublicAddress(address))) reject('public-skill-host-not-public');
  return records[0];
}

export function createPinnedAddressLookup(address) {
  return (_hostname, options, callback) => {
    if (options?.all) callback(null, [{ address: address.address, family: address.family }]);
    else callback(null, address.address, address.family);
  };
}

function requestText(url, address) {
  return new Promise((resolve, rejectPromise) => {
    let settled = false;
    const finish = (error, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      error ? rejectPromise(error) : resolve(value);
    };
    const request = https.request(url, {
      method: 'GET', agent: false, headers: { accept: 'text/plain, text/markdown;q=0.9', 'user-agent': 'dsh-workbench-public-skill-preview' },
      lookup: createPinnedAddressLookup(address),
    }, (response) => {
      if (response.statusCode < 200 || response.statusCode >= 300) {
        response.resume();
        return finish(null, { statusCode: response.statusCode, contentType: response.headers['content-type'], body: '' });
      }
      const length = Number(response.headers['content-length']);
      if (Number.isFinite(length) && length > MAX_BYTES) {
        response.destroy();
        return finish(new Error('public-skill-too-large'));
      }
      const chunks = [];
      let size = 0;
      response.on('data', (chunk) => {
        size += chunk.length;
        if (size > MAX_BYTES) {
          response.destroy(new Error('public-skill-too-large'));
          return;
        }
        chunks.push(chunk);
      });
      response.on('end', () => finish(null, { statusCode: response.statusCode, contentType: response.headers['content-type'], body: Buffer.concat(chunks).toString('utf8') }));
      response.on('error', (error) => finish(error));
    });
    const timer = setTimeout(() => request.destroy(new Error('public-skill-fetch-timeout')), TIMEOUT_MS);
    request.on('error', (error) => finish(error));
    request.end();
  });
}

export function createPublicSkillCatalog({ lookup = lookupPublic, request = requestText } = {}) {
  let active = 0;
  return Object.freeze({
    list() { return PUBLIC_SKILL_CATALOG; },
    async preview(input) {
      if (!input || Array.isArray(input) || typeof input !== 'object' || Reflect.ownKeys(input).length !== 1
        || !Object.hasOwn(input, 'url') || !Object.hasOwn(Object.getOwnPropertyDescriptor(input, 'url') ?? {}, 'value')) reject('invalid-public-skill-request');
      if (active >= MAX_CONCURRENT) reject('public-skill-fetch-busy');
      const url = normalizeSkillUrl(input.url);
      active += 1;
      try {
        const address = await lookup(url.hostname);
        if (!address || !isPublicAddress(address.address)) reject('public-skill-host-not-public');
        const response = await request(url, address);
        if (!response || response.statusCode < 200 || response.statusCode >= 300) {
          reject(response?.statusCode >= 300 && response.statusCode < 400 ? 'public-skill-redirect-rejected' : 'public-skill-fetch-failed');
        }
        if (response.contentType && !/^(?:text\/|application\/octet-stream)/i.test(response.contentType)) reject('public-skill-not-text');
        const text = response.body;
        if (typeof text !== 'string' || !text.trim() || Buffer.byteLength(text, 'utf8') > MAX_BYTES) reject('public-skill-invalid-text');
        return { sourceUrl: input.url, normalizedUrl: url.href, fingerprint: createHash('sha256').update(text, 'utf8').digest('hex'), text };
      } finally {
        active -= 1;
      }
    },
  });
}
