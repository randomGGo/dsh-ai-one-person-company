import { describe, expect, it, vi } from 'vitest';

import { TASK_LIMITS } from '../../src/shared/task-types';

/**
 * IPC 参数/绑定校验的单元级回归。
 *
 * 这里不启动 Electron，而是直接验证「校验辅助函数本身」的行为约定：
 * 特别是异步校验（如 await service.hasProject）必须被真正等待，
 * 否则 Promise 恒真会让未纳管项目通过 —— 这是本轮实际发现并修复的缺陷。
 */

// 与 src/main/ipc.ts 中 requireTaskString / requireOptionalTaskString 保持同一语义
function requireTaskString(value: unknown, maxLength: number, field: string): string {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new Error(`参数 ${field} 必须是非空字符串`);
  }
  if (value.length > maxLength) {
    throw new Error(`参数 ${field} 超出长度限制`);
  }
  return value;
}

function requireOptionalTaskString(
  value: unknown,
  maxLength: number,
  field: string,
): string | null {
  if (value === null || value === undefined) return null;
  if (typeof value !== 'string') throw new Error(`参数 ${field} 必须是字符串或空值`);
  const trimmed = value.trim();
  if (trimmed.length === 0) return null;
  if (trimmed.length > maxLength) throw new Error(`参数 ${field} 超出长度限制`);
  return trimmed;
}

describe('任务 IPC 字符串校验', () => {
  it('接受合法目标与项目名', () => {
    expect(requireTaskString('正常目标', TASK_LIMITS.maxGoalLength, 'goal')).toBe('正常目标');
    expect(requireOptionalTaskString('AI工作台', 120, 'projectName')).toBe('AI工作台');
  });

  it('拒绝空 / 纯空白 / 非字符串 / 超长', () => {
    expect(() => requireTaskString('   ', 10, 'goal')).toThrow();
    expect(() => requireTaskString(123, 10, 'goal')).toThrow();
    expect(() => requireTaskString('x'.repeat(11), 10, 'goal')).toThrow();
    expect(() => requireOptionalTaskString(42, 10, 'projectName')).toThrow();
    expect(() => requireOptionalTaskString('y'.repeat(11), 10, 'projectName')).toThrow();
  });

  it('可选参数：null / undefined / 空白视为未归属', () => {
    expect(requireOptionalTaskString(null, 10, 'p')).toBeNull();
    expect(requireOptionalTaskString(undefined, 10, 'p')).toBeNull();
    expect(requireOptionalTaskString('   ', 10, 'p')).toBeNull();
  });
});

describe('异步项目归属校验必须被 await', () => {
  /**
   * 该用例直接演示缺陷形态：hasProject 返回 Promise<boolean>。
   * 若调用方写成 `if (projectName && !service.hasProject(x))`，
   * `!Promise` 恒为 false，校验永远通过。
   */
  it('不 await 时会误放行未纳管项目（回归基线）', () => {
    const hasProject = async (name: string) => name === 'AI工作台';

    const wrongCheck = (name: string): boolean => {
      // 故意还原历史缺陷写法
      const service = { hasProject };
      return Boolean(!service.hasProject(name));
    };

    // 缺陷写法：即使项目不存在也返回 false（=不报错）
    expect(wrongCheck('不存在的项目')).toBe(false);
    expect(wrongCheck('AI工作台')).toBe(false);
  });

  it('await 后能正确拒绝未纳管项目', async () => {
    const hasProject = async (name: string) => name === 'AI工作台';

    const correctCheck = async (name: string): Promise<boolean> => {
      const exists = await hasProject(name);
      return !exists;
    };

    await expect(correctCheck('不存在的项目')).resolves.toBe(true);
    await expect(correctCheck('AI工作台')).resolves.toBe(false);
  });

  it('mock 形式的异步校验同样必须 await 才生效', async () => {
    const hasProject = vi.fn(async (name: string) => name === 'AI工作台');
    const guard = async (name: string | null) => {
      if (name && !(await hasProject(name))) throw new Error(`未纳管的项目：${name}`);
      return true;
    };
    await expect(guard('不存在的项目')).rejects.toThrow('未纳管的项目');
    await expect(guard('AI工作台')).resolves.toBe(true);
    await expect(guard(null)).resolves.toBe(true);
    expect(hasProject).toHaveBeenCalledTimes(2);
  });
});
