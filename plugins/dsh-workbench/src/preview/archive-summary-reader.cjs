'use strict';

const fs = require('node:fs/promises');
const readline = require('node:readline');

const input = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
input.once('line', async (line) => {
  try {
    const request = JSON.parse(line);
    if (!request || typeof request.targetPath !== 'string') throw new Error('invalid-target');
    const content = await fs.readFile(request.targetPath, 'utf8');
    process.stdout.write(JSON.stringify({ ok: true, content }));
  } catch (error) {
    process.stdout.write(JSON.stringify({ ok: false, error: error?.code === 'ERR_ACCESS_DENIED' ? 'read-denied' : 'read-failed' }));
    process.exitCode = 1;
  }
  input.close();
});
