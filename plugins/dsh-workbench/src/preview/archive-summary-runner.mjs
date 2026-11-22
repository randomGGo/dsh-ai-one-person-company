import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';

export const PREVIEW_ARCHIVE_RUNNER_ID = 'preview-archive-summary-local-v1';
export const PREVIEW_ARCHIVE_SAMPLE_NAME = 'archive-summary-sample.md';

const readerPath = fileURLToPath(new URL('./archive-summary-reader.cjs', import.meta.url));
const samplePath = fileURLToPath(new URL('./archive-summary-sample.md', import.meta.url));
const allowedRead = [`--allow-fs-read=${readerPath}`, `--allow-fs-read=${samplePath}`];
const tableSql = `CREATE TABLE IF NOT EXISTS preview_archive_summary_runs (
  session_id TEXT PRIMARY KEY,
  runner_id TEXT NOT NULL,
  request_id TEXT UNIQUE,
  status TEXT NOT NULL,
  result_json TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
)`;

function runReader(targetPath, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(new Error('preview-reader-aborted'));
    const child = spawn(process.execPath, [
      '--permission', ...allowedRead, readerPath,
    ], {
      windowsHide: true,
      env: { SystemRoot: process.env.SystemRoot, WINDIR: process.env.WINDIR },
      stdio: ['pipe', 'pipe', 'ignore'],
    });
    let output = '';
    const abort = () => child.kill();
    signal?.addEventListener('abort', abort, { once: true });
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk) => { output += chunk; if (output.length > 2_000_000) child.kill(); });
    child.stdin.on('error', () => {});
    child.once('error', (error) => reject(error));
    child.once('close', (code) => {
      signal?.removeEventListener('abort', abort);
      if (signal?.aborted) return reject(new Error('preview-reader-aborted'));
      try {
        const result = JSON.parse(output);
        if (code !== 0 || result.ok !== true || typeof result.content !== 'string') throw new Error(result.error ?? 'preview-reader-failed');
        resolve(result.content);
      } catch (error) { reject(error); }
    });
    child.stdin.end(JSON.stringify({ targetPath }) + '\n');
  });
}

export function readPreviewArchiveFile(targetPath, signal) {
  return runReader(targetPath, signal);
}

function checkedRow(db, sessionId) {
  const row = db.prepare('SELECT * FROM preview_archive_summary_runs WHERE session_id=? AND runner_id=?').get(sessionId, PREVIEW_ARCHIVE_RUNNER_ID);
  if (!row) throw new Error('preview-run-session-not-found');
  return row;
}

function summarize(content) {
  const fields = Object.fromEntries([...content.matchAll(/^(事项|结论|待办)：(.+)$/gm)].map((match) => [match[1], match[2].trim()]));
  if (!['事项', '结论', '待办'].every((name) => fields[name])) throw new Error('preview-sample-fields-invalid');
  const summary = `固定合成样例摘录：事项是「${fields['事项']}」。结论是「${fields['结论']}」。待办是「${fields['待办']}」。`;
  if (summary.length > 2000) throw new Error('preview-summary-invalid');
  return { version: 1, summary, metrics: [] };
}

export function createPreviewArchiveSummaryRunner({ store }) {
  const db = store?.db;
  if (!db || typeof db.exec !== 'function' || typeof db.prepare !== 'function') throw new Error('preview-run-store-required');
  db.exec(tableSql);
  const inFlight = new Map();
  let closed = false;

  return {
    runnerId: PREVIEW_ARCHIVE_RUNNER_ID,
    async create(input) {
      const sessionId = input?.sessionId;
      if (typeof sessionId !== 'string' || !sessionId.trim() || sessionId.length > 120) throw new Error('preview-session-id-required');
      const now = new Date().toISOString();
      db.prepare(`INSERT OR IGNORE INTO preview_archive_summary_runs
        (session_id, runner_id, status, created_at, updated_at) VALUES (?, ?, 'created', ?, ?)`).run(sessionId, PREVIEW_ARCHIVE_RUNNER_ID, now, now);
      const row = checkedRow(db, sessionId);
      if (row.status !== 'created') throw new Error('preview-run-already-started');
      return { sessionId };
    },
    prompt(input, signal) {
      if (closed) throw new Error('preview-runner-closed');
      const sessionId = input?.sessionId;
      const requestId = input?.requestId;
      if (typeof requestId !== 'string' || !requestId.trim() || requestId.length > 100) throw new Error('preview-request-id-required');
      const row = checkedRow(db, sessionId);
      if (row.status === 'completed' && row.request_id === requestId) return { accepted: true };
      const key = `${sessionId}:${requestId}`;
      if (row.status === 'running' && row.request_id === requestId && inFlight.has(key)) return { accepted: true };
      if (row.status !== 'created' || row.request_id) throw new Error('preview-request-already-consumed');
      const now = new Date().toISOString();
      const claimed = db.prepare(`UPDATE preview_archive_summary_runs SET request_id=?, status='running', updated_at=?
        WHERE session_id=? AND runner_id=? AND status='created' AND request_id IS NULL`).run(requestId, now, sessionId, PREVIEW_ARCHIVE_RUNNER_ID);
      if (Number(claimed.changes) !== 1) throw new Error('preview-request-already-consumed');
      const completion = Promise.resolve().then(async () => {
        try {
          const content = await readPreviewArchiveFile(samplePath, signal);
          const result = summarize(content);
          db.prepare(`UPDATE preview_archive_summary_runs SET status='completed', result_json=?, updated_at=?
            WHERE session_id=? AND request_id=? AND status='running'`).run(JSON.stringify(result), new Date().toISOString(), sessionId, requestId);
        } catch (error) {
          const message = String(error?.message ?? error).slice(0, 1000);
          db.prepare(`UPDATE preview_archive_summary_runs SET status='interrupted', result_json=?, updated_at=?
            WHERE session_id=? AND request_id=? AND status='running'`).run(JSON.stringify({ error: message }), new Date().toISOString(), sessionId, requestId);
        } finally {
          inFlight.delete(key);
        }
      });
      inFlight.set(key, completion);
      return { accepted: true };
    },
    async *follow(input, signal) {
      const sessionId = input?.address?.sessionId;
      const requestId = input?.requestId;
      let row = checkedRow(db, sessionId);
      if (row.request_id !== requestId) return;
      const completion = inFlight.get(`${sessionId}:${requestId}`);
      if (completion && !signal?.aborted) await completion;
      if (signal?.aborted) return;
      row = checkedRow(db, sessionId);
      if (row.status === 'interrupted') {
        let reason = '预览摘要执行已中断；未自动重试';
        try { reason = JSON.parse(row.result_json ?? '{}').error ?? reason; } catch {}
        throw new Error(reason);
      }
      if (row.status === 'running') throw new Error('预览回执仍为 running，当前进程无对应任务；未自动重试');
      if (row.status !== 'completed' || !row.result_json) return;
      const { summary } = JSON.parse(row.result_json);
      if (signal?.aborted) return;
      const turn = randomUUID();
      const events = [
        { seq: 1, type: 'turn/start', data: { turn } },
        { seq: 2, type: 'user/message', data: { source: { kind: 'user', rpcId: row.request_id }, message: { content: [] } } },
        { seq: 3, type: 'assistant/message', data: { turn, message: { content: [{ type: 'text', text: JSON.stringify({ version: 1, summary, metrics: [] }) }] } } },
        { seq: 4, type: 'turn/end', data: { turn, reason: { kind: 'completed' } } },
      ];
      for (const event of events) {
        if (signal?.aborted) return;
        yield { type: 'event', event };
      }
    },
    async page() {
      return { records: [], hasMore: false };
    },
    async close() {
      closed = true;
      await Promise.allSettled(inFlight.values());
    },
  };
}
