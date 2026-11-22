import { describe, expect, it } from 'vitest';

import { parseDecisionLedger } from '../../src/main/archive/decisions';

const LEDGER = `# 决策台账

> 说明段落，不应计入。

## 用户已明确决定

- **D001｜先自用**：先由用户自己使用。
- **D002｜商业路径未定**：后续可能出售或者开源。
- 直接写的普通条目。

## 已被修正或撤回的表述

- **D009 原表述已被修正**：旧说法作废。

## 尚未决定

以下问题仍开放，后续讨论确认前不作为设计或实施前提：

- 首个贯通目标已确认；其他边界仍待核实。
- D038 已确定先做 Windows 版本；交付形态仍待定。
- **D025 相关**：是否设置独立维护 Agent 未定。

### 待评估的用户提议

- **D025｜专职档案维护 Agent（待评估）**：用户提出审查后写入。
`;

describe('parseDecisionLedger', () => {
  it('分别统计已决定、尚未决定与待评估条目', () => {
    const parsed = parseDecisionLedger(LEDGER);
    expect(parsed.decidedCount).toBe(3);
    expect(parsed.pendingCount).toBe(3);
    expect(parsed.proposalCount).toBe(1);
  });

  it('待决条目保留可追溯 ID 与原文', () => {
    const parsed = parseDecisionLedger(LEDGER);
    const withId = parsed.pendingItems.find((item) => item.id === 'D025');
    expect(withId).toBeTruthy();
    expect(parsed.pendingItems.length).toBe(4);
    expect(parsed.pendingItems[0].text).toContain('首个贯通目标已确认');
    expect(parsed.pendingItems[0].id).toBeNull();
  });

  it('引用段落与说明段落不作为条目', () => {
    const parsed = parseDecisionLedger(LEDGER);
    const texts = parsed.pendingItems.map((item) => item.text).join('|');
    expect(texts).not.toContain('说明段落');
    expect(texts).not.toContain('以下问题仍开放');
  });

  it('去掉 markdown 强调并保留可读文本', () => {
    const parsed = parseDecisionLedger(LEDGER);
    expect(parsed.pendingItems.some((item) => item.text.includes('是否设置独立维护 Agent 未定'))).toBe(
      true,
    );
  });

  it('空台账返回零值', () => {
    const parsed = parseDecisionLedger('# 决策台账\n\n无内容');
    expect(parsed).toEqual({ decidedCount: 0, pendingCount: 0, proposalCount: 0, pendingItems: [] });
  });
});
