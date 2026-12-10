import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import './check-release-metadata.mjs';
import { verifyReleaseProvenance } from './release-provenance.mjs';
import { developmentDistPath, mainRepositoryRoot, pluginRoot } from './artifact-paths.mjs';

const root = pluginRoot;
const repo = mainRepositoryRoot(root);
const dist = developmentDistPath(repo);
const require = createRequire(path.join(repo, 'package.json'));
const { transform } = require('esbuild');

function javascriptFiles(directory, recursive = false) {
  const files = [];
  for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
    const file = path.join(directory, entry.name);
    if (entry.isDirectory() && recursive) files.push(...javascriptFiles(file, true));
    if (entry.isFile() && /\.(?:[cm]?js|jsx)$/u.test(entry.name)) files.push(file);
  }
  return files;
}

const sources = [
  ...javascriptFiles(root),
  ...javascriptFiles(path.join(root, 'src'), true),
  ...javascriptFiles(path.join(root, 'scripts'), true),
].sort();
for (const file of sources) {
  const contents = fs.readFileSync(file, 'utf8');
  await transform(contents, { loader: file.endsWith('.jsx') ? 'jsx' : 'js', sourcefile: file, target: 'es2022' });
}
const provenance = verifyReleaseProvenance(path.join(dist, 'release-provenance.json'));
const { startedAt, completedAt } = provenance.build;
assert.ok(typeof startedAt === 'string' && typeof completedAt === 'string' && Date.parse(startedAt) <= Date.parse(completedAt),
  'release provenance must record matching build start and completion times');
for (const output of ['index.mjs', 'client.bundle.js']) {
  const contents = fs.readFileSync(path.join(dist, output), 'utf8');
  if (contents.includes('../../src/main/') || contents.includes('F:\\AI\\ai-workbench')) {
    throw new Error(`Built artifact retains a workspace path: ${output}`);
  }
  assert.ok(contents.includes(JSON.stringify(startedAt)), `${output} does not contain the recorded build start time`);
}
process.stdout.write(`syntax and package-path checks passed (${sources.length} source files)\n`);

const clientBundle = fs.readFileSync(path.join(dist, 'client.bundle.js'), 'utf8');
process.stdout.write('release provenance, build time and output asset integrity checks passed\n');
let moduleDefinition;
let mountedStyle;
vm.runInNewContext(clientBundle, {
  window: { __ModuleLoader__: { load(definition) { moduleDefinition = definition; } } },
  document: {
    createElement() { return { dataset: {}, remove() {} }; },
    head: { append(element) { if ('dshWorkbench' in element.dataset) mountedStyle = element; } },
  },
});
assert.equal(moduleDefinition?.id, '@local/dsh-workbench', 'built Client module id is missing');
const plugin = moduleDefinition.factory((name) => {
  if (name === 'react') return require('react');
  throw new Error(`unexpected Client external: ${name}`);
});
const ctx = {
  remote: {
    async $mount(info) {
      const descriptors = info?.descriptors;
      assert.ok(Array.isArray(descriptors), 'built Client remote descriptors are missing');
      const productAction = descriptors.find(({ namespace, method }) => namespace === 'workbench' && method === 'pageInvokeProductAction');
      assert.ok(productAction, 'invokeProductAction remote method is missing');
      const createPersonalArchive = descriptors.find(({ namespace, method }) => namespace === 'workbench' && method === 'pageCreatePersonalArchive');
      assert.ok(createPersonalArchive, 'createPersonalArchive remote method is missing');
      for (const strict of [false, true]) {
        const inputSchema = productAction.input({ strict }).create();
        const input = { input: { method: 'getWorkspaceTaskHistory', args: [null, ['task'], '01445a35-8d34-4808-bcc8-8645ef64a34e'] },
          hostInstanceId: 'ba52b30a-e1e7-441b-8e22-d16f2e595b83' };
        assert.equal(inputSchema.safeParse({ input: input.input }).success, false);
        assert.deepEqual(JSON.stringify(inputSchema.parse(input)), JSON.stringify(input));
        assert.equal(inputSchema.safeParse({ ...input, extra: true }).success, false);

        const archiveSchema = createPersonalArchive.input({ strict }).create();
        const legacy = { background: null, preference: '', bounds: '', goal: '样例任务', status: '', project: '样例项目' };
        const multi = { background: '', preference: '', bounds: '', projects: [{ name: '样例项目', scope: '', status: '', nextStep: '' }],
          tasks: [{ name: '样例任务', goal: '', status: '', nextStep: '', projectIndex: 1 }] };
        for (const draft of [legacy, multi]) {
          const args = { input: draft, hostInstanceId: input.hostInstanceId };
          assert.deepEqual(JSON.stringify(archiveSchema.parse(args)), JSON.stringify(args));
        }
        assert.equal(archiveSchema.safeParse({ input: { ...multi, projects: [] }, hostInstanceId: input.hostInstanceId }).success, false);
      }
      let codecCount = 0;
      for (const descriptor of descriptors) for (const [index, parameter] of descriptor.parameters.entries()) {
        const create = parameter.codec?.create;
        assert.equal(typeof create, 'function', `${descriptor.namespace}/${descriptor.method} parameter ${index} codec factory is missing`);
        assert.equal(typeof create().parse, 'function', `${descriptor.namespace}/${descriptor.method} parameter ${index} codec did not create a schema`);
        codecCount++;
      }
      assert.ok(codecCount > 0, 'built Client remote codecs are missing');
      process.stdout.write(`built Client codec checks passed (${codecCount} codecs; product actions and archive drafts checked)\n`);
      return async () => {};
    },
  },
  inject() { return { async dispose() {} }; },
  effect() {},
};
await plugin.apply(ctx);
for (const file of ['video-editing-page.css', 'TaskMemoryManifest.css']) {
  const expected = fs.readFileSync(path.join(root, 'src/client', file), 'utf8');
  assert.ok(mountedStyle?.textContent.includes(expected), `built DSH Client did not mount ${file}`);
}
process.stdout.write('built DSH Client mounts video editing and task memory styles\n');
