import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import { createHash } from 'node:crypto';

export const OFFLINE_EMBEDDING_BATCH_SIZE = 16;
export const MAX_OFFLINE_EMBEDDING_TEXTS = 256;
const MAX_BATCH_OUTPUT = 1024 * 1024;
const MAX_MODEL_FILE_BYTES = 25 * 1024 * 1024;

export const OFFLINE_EMBEDDING_MODEL = Object.freeze({
  id: 'Xenova/bge-small-zh-v1.5', revision: '75c43b069aac4d136ba6bc1122f995fedcfd2781', dimensions: 512,
  baseModel: 'BAAI/bge-small-zh-v1.5', baseLicense: 'MIT',
  files: {
    'onnx/model_int8.onnx': 'b9837c19ce154ff0726d398ee77abbc03a7faf0476c6f93016c84e531be7ebb5',
    'tokenizer.json': '48cea5d44424912a6fd1ea647bf4fe50b55ab8b1e5879c3275f80e339e8fae26',
  },
});
export const OFFLINE_EMBEDDING_PYTHON = String.raw`
import sys,json,os,hashlib
request=json.load(sys.stdin)
batches=request['batches']
if not isinstance(batches,list) or not 1<=len(batches)<=${MAX_OFFLINE_EMBEDDING_TEXTS}: raise ValueError('offline-embedding-input-invalid')
if any(not isinstance(batch,list) or not 1<=len(batch)<=${OFFLINE_EMBEDDING_BATCH_SIZE} or any(not isinstance(x,str) or not x.strip() or len(x)>2000 for x in batch) for batch in batches): raise ValueError('offline-embedding-input-invalid')
if sum(map(len,batches))>${MAX_OFFLINE_EMBEDDING_TEXTS}: raise ValueError('offline-embedding-input-invalid')
root=request['modelDir']
expected=request['files']
verified={}
for relative,digest in expected.items():
    selected=os.path.join(root,*relative.split('/'))
    if os.path.islink(selected) or not os.path.isfile(selected): raise ValueError('offline-model-file-invalid')
    with open(selected,'rb') as stream:
        data=stream.read(${MAX_MODEL_FILE_BYTES}+1)
        if len(data)>${MAX_MODEL_FILE_BYTES}: raise ValueError('offline-model-file-invalid')
        if hashlib.sha256(data).hexdigest()!=digest: raise ValueError('offline-model-fingerprint-changed')
        verified[relative]=data
import numpy as np
import onnxruntime as ort
from tokenizers import Tokenizer
tokenizer=Tokenizer.from_str(verified['tokenizer.json'].decode('utf-8'))
tokenizer.enable_truncation(max_length=512)
tokenizer.enable_padding(pad_id=0,pad_token='[PAD]')
prefix='为这个句子生成表示以用于检索相关文章：' if request.get('kind')=='query' else ''
options=ort.SessionOptions()
options.intra_op_num_threads=2
options.inter_op_num_threads=1
session=ort.InferenceSession(verified['onnx/model_int8.onnx'],sess_options=options,providers=['CPUExecutionProvider'])
del verified,data
for texts in batches:
    encoded=tokenizer.encode_batch([prefix+x for x in texts])
    feed={'input_ids':np.array([x.ids for x in encoded],dtype=np.int64),'attention_mask':np.array([x.attention_mask for x in encoded],dtype=np.int64),'token_type_ids':np.array([x.type_ids for x in encoded],dtype=np.int64)}
    output=session.run(None,feed)[0][:,0,:]
    output=output/np.maximum(np.linalg.norm(output,axis=1,keepdims=True),1e-12)
    if output.shape!=(len(texts),512) or not np.isfinite(output).all(): raise ValueError('offline-embedding-output-invalid')
    print(json.dumps({'vectors':output.tolist(),'dimensions':512}),flush=True)
`;

export async function verifyOfflineModelDirectory(directory, { signal } = {}) {
  if (typeof directory !== 'string' || !path.isAbsolute(directory)) throw new Error('offline-model-directory-invalid');
  const canonical = await fs.realpath(directory);
  for (const [relative, expected] of Object.entries(OFFLINE_EMBEDDING_MODEL.files)) {
    const file = path.join(canonical, relative);
    const stat = await fs.lstat(file);
    if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1 || stat.size > MAX_MODEL_FILE_BYTES) throw new Error('offline-model-file-invalid');
    const bytes = await fs.readFile(file, { signal });
    if (createHash('sha256').update(bytes).digest('hex') !== expected) throw new Error('offline-model-fingerprint-changed');
  }
  return canonical;
}

export function createOfflineEmbedding({ python = process.env.WORKBENCH_EMBEDDING_PYTHON || 'python', timeoutMs = 60_000, spawnProcess = spawn } = {}) {
  const children = new Set(); let closed = false;
  const embedBatches = async ({ modelDir, batches, kind = 'document', signal }) => {
    if (!Array.isArray(batches) || batches.length < 1 || batches.length > MAX_OFFLINE_EMBEDDING_TEXTS
      || batches.some((texts) => !Array.isArray(texts) || texts.length < 1 || texts.length > OFFLINE_EMBEDDING_BATCH_SIZE
        || texts.some((text) => typeof text !== 'string' || !text.trim() || text.length > 2000))
      || batches.reduce((count, texts) => count + texts.length, 0) > MAX_OFFLINE_EMBEDDING_TEXTS
      || !['document', 'query'].includes(kind) || typeof modelDir !== 'string' || !path.isAbsolute(modelDir)) throw new Error('offline-embedding-input-invalid');
    if (closed) throw new Error('offline-embedding-closed');
    if (signal?.aborted) throw new Error('semantic-operation-cancelled');
    return new Promise((resolve, reject) => {
      const child = spawnProcess(python, ['-X', 'utf8', '-c', OFFLINE_EMBEDDING_PYTHON], { windowsHide: true, shell: false, stdio: ['pipe', 'pipe', 'pipe'], env: { ...process.env, HF_HUB_OFFLINE: '1', TRANSFORMERS_OFFLINE: '1', TOKENIZERS_PARALLELISM: 'false' } });
      children.add(child);
      const received = [];
      let output = ''; let error = ''; let failure = null;
      const stop = (reason) => { if (!failure) failure = reason; child.kill(); };
      const limitBatchTime = () => setTimeout(() => stop(new Error('offline-embedding-timeout')), timeoutMs);
      let timer = limitBatchTime();
      const onAbort = () => stop(new Error('semantic-operation-cancelled'));
      signal?.addEventListener('abort', onAbort, { once: true });
      if (signal?.aborted) onAbort();
      child.once('error', () => { if (!failure) failure = new Error('offline-embedding-runtime-unavailable'); });
      child.stdout.on('data', (chunk) => {
        if (failure) return;
        output += chunk;
        let newline;
        while ((newline = output.indexOf('\n')) !== -1) {
          if (newline > MAX_BATCH_OUTPUT) return stop(new Error('offline-embedding-output-too-large'));
          const batch = batches[received.length];
          try {
            const result = JSON.parse(output.slice(0, newline));
            if (!batch || result.dimensions !== 512 || !Array.isArray(result.vectors) || result.vectors.length !== batch.length
              || result.vectors.some((vector) => !Array.isArray(vector) || vector.length !== 512 || vector.some((value) => !Number.isFinite(value)))) throw new Error();
            received.push(result.vectors);
          } catch { return stop(new Error('offline-embedding-output-invalid')); }
          output = output.slice(newline + 1);
          clearTimeout(timer);
          timer = limitBatchTime();
        }
        if (output.length > MAX_BATCH_OUTPUT) stop(new Error('offline-embedding-output-too-large'));
      });
      child.stderr.on('data', (chunk) => { error = (error + chunk).slice(-4000); });
      child.once('close', (code) => {
        children.delete(child);
        clearTimeout(timer); signal?.removeEventListener('abort', onAbort);
        if (failure) return reject(failure);
        if (code !== 0) return reject(new Error(error.includes('fingerprint-changed') ? 'offline-model-fingerprint-changed' : 'offline-embedding-runtime-failed'));
        if (received.length !== batches.length || output.length) return reject(new Error('offline-embedding-output-invalid'));
        resolve(received);
      });
      child.stdin.on('error', () => {});
      child.stdin.end(JSON.stringify({ modelDir, batches, kind, files: OFFLINE_EMBEDDING_MODEL.files }));
    });
  };
  const embed = async ({ texts, ...options }) => (await embedBatches({ ...options, batches: [texts] }))[0];
  embed.batches = embedBatches;
  embed.close = async () => {
    closed = true;
    const active = [...children];
    if (!active.length) return;
    const closedChildren = active.map((child) => new Promise((resolve) => {
      if (!children.has(child)) resolve();
      else child.once('close', resolve);
    }));
    for (const child of active) child.kill();
    await Promise.all(closedChildren);
  };
  return embed;
}
