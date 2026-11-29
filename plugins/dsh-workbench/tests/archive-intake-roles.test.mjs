import { describe, expect, it } from 'vitest';
import { resolveProjectArchiveRoles } from '../src/host/archive-intake-roles.mjs';

function file(base, name, options = {}) {
  return { name, relativePath: `${base}/${name}`, type: options.type ?? 'markdown',
    readAllowed: options.readAllowed ?? true, restricted: options.restricted ?? false };
}

function directory(base, name, options = {}) {
  return { name, relativePath: `${base}/${name}`, type: 'directory',
    readAllowed: false, restricted: options.restricted ?? false };
}

describe('project archive role mapping', () => {
  it('maps legacy nested project files and known sections without reading file bodies', async () => {
    const base = '02-项目档案/老项目';
    const root = [
      file(base, '00-项目入口.md'),
      file(base, 'README.md'),
      file(base, '01-项目目标与范围.md'),
      directory(base, '02-计划与当前状态'),
      directory(base, '03-决策台账'),
      directory(base, '04-需求与调研'),
      directory(base, '06-技术与部署'),
      directory(base, '07-测试与发布'),
      directory(base, '08-执行记录'),
      directory(base, '99-杂项归档', { restricted: true }),
    ];
    const calls = [];
    const result = await resolveProjectArchiveRoles(base, root, async (relativePath) => {
      calls.push(relativePath);
      if (relativePath.endsWith('02-计划与当前状态')) {
        return [file(relativePath, '当前状态.md'), file(relativePath, '旧.md')];
      }
      if (relativePath.endsWith('03-决策台账')) return [file(relativePath, '决策台账.md')];
      throw new Error(`Unexpected directory read ${relativePath}`);
    });

    expect(result.issues).toEqual([]);
    expect(result.sources).toEqual([
      { role: 'entry', relativePath: `${base}/00-项目入口.md`, label: '项目入口' },
      { role: 'readme', relativePath: `${base}/README.md`, label: '项目说明' },
      { role: 'goal', relativePath: `${base}/01-项目目标与范围.md`, label: '项目目标与范围' },
      { role: 'status', relativePath: `${base}/02-计划与当前状态/当前状态.md`, label: '当前状态' },
      { role: 'decisions', relativePath: `${base}/03-决策台账/决策台账.md`, label: '决策台账' },
      { role: 'requirements', relativePath: `${base}/04-需求与调研`, label: '需求与调研' },
      { role: 'technology', relativePath: `${base}/06-技术与部署`, label: '技术与部署' },
      { role: 'acceptance', relativePath: `${base}/07-测试与发布`, label: '测试与发布' },
      { role: 'history', relativePath: `${base}/08-执行记录`, label: '执行记录' },
    ]);
    expect(calls).toEqual([
      `${base}/02-计划与当前状态`,
      `${base}/03-决策台账`,
    ]);
  });

  it('supports generated flat layouts and uses README only as the entry fallback', async () => {
    const base = '04-项目档案/项目-01-示例';
    const result = await resolveProjectArchiveRoles(base, [
      file(base, 'README.md'),
      file(base, '02-项目当前状态.md'),
      file(base, '03-项目决定记录.md'),
      file(base, '04-需求与优化.md', { readAllowed: false }),
      file(base, '附注.txt', { type: 'text' }),
      file(base, '受限.md', { restricted: true }),
    ], async () => { throw new Error('Flat layout must not read nested directories'); });

    expect(result).toEqual({
      sources: [
        { role: 'entry', relativePath: `${base}/README.md`, label: '项目说明' },
        { role: 'status', relativePath: `${base}/02-项目当前状态.md`, label: '当前状态' },
        { role: 'decisions', relativePath: `${base}/03-项目决定记录.md`, label: '决策台账' },
      ],
      issues: [],
    });
  });

  it('reports missing roles and all conflicting status and decision paths', async () => {
    const base = '02-项目档案/冲突项目';
    const result = await resolveProjectArchiveRoles(base, [
      file(base, '00-项目入口.md'),
      file(base, '02-项目当前状态.md'),
      directory(base, '02-计划与当前状态'),
      file(base, '03-已确认决定.md'),
      directory(base, '03-决策台账'),
    ], async (relativePath) => relativePath.endsWith('02-计划与当前状态')
      ? [file(relativePath, '当前状态.md')]
      : [file(relativePath, '决策台账.md')]);

    expect(result.sources.map(({ role }) => role)).toEqual(['entry']);
    expect(result.issues).toEqual([
      { path: `${base}/02-项目当前状态.md`, message: '“当前状态”存在多个候选文件，请先确认应使用哪一份。', code: 'duplicate-role' },
      { path: `${base}/02-计划与当前状态/当前状态.md`, message: '“当前状态”存在多个候选文件，请先确认应使用哪一份。', code: 'duplicate-role' },
      { path: `${base}/03-已确认决定.md`, message: '“决策台账”存在多个候选文件，请先确认应使用哪一份。', code: 'duplicate-role' },
      { path: `${base}/03-决策台账/决策台账.md`, message: '“决策台账”存在多个候选文件，请先确认应使用哪一份。', code: 'duplicate-role' },
    ]);
  });

  it('does not treat invalid files or blocked directories as sources', async () => {
    const base = '02-项目档案/受限项目';
    const result = await resolveProjectArchiveRoles(base, [
      file(base, '00-项目入口.md', { readAllowed: false }),
      file(base, 'README.md', { restricted: true }),
      file(base, '02-项目当前状态.md', { type: 'text' }),
      file(base, '03-已确认决定.md', { readAllowed: false }),
      directory(base, '02-计划与当前状态', { restricted: true }),
      directory(base, '03-决策台账'),
      directory(base, '90-历史归档'),
      directory(base, '99-杂项归档', { restricted: true }),
    ], async (relativePath) => {
      expect(relativePath).toBe(`${base}/03-决策台账`);
      return [file(relativePath, '决策台账.md', { restricted: true })];
    });

    expect(result.sources).toEqual([]);
    expect(result.issues.map(({ path, code }) => [path, code])).toEqual([
      [`${base}/00-项目入口.md`, 'missing-role'],
      [`${base}/02-计划与当前状态/当前状态.md`, 'missing-role'],
      [`${base}/03-决策台账/决策台账.md`, 'missing-role'],
    ]);
  });
});
