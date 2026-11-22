import { describe, expect, it } from 'vitest';
import { handoffsForCard, latestHandoffForCard } from '../src/client/actions.mjs';

describe('card handoff ownership display helpers', () => {
  it('filters and sorts two cards independently and reports each card latest status', () => {
    const handoffs = [
      { id: 'a-old', cardId: 'card-a', createdAt: '2026-11-03T10:00:00.000Z', execution: { status: 'completed' } },
      { id: 'b-only', cardId: 'card-b', createdAt: '2026-11-03T10:30:00.000Z', execution: { status: 'failed' } },
      { id: 'a-latest', cardId: 'card-a', createdAt: '2026-11-03T11:00:00.000Z', execution: { status: 'running' } },
    ];

    expect(handoffsForCard(handoffs, 'card-a').map((handoff) => handoff.id)).toEqual(['a-latest', 'a-old']);
    expect(handoffsForCard(handoffs, 'card-b').map((handoff) => handoff.id)).toEqual(['b-only']);
    expect(latestHandoffForCard(handoffs, 'card-a').execution.status).toBe('running');
    expect(latestHandoffForCard(handoffs, 'card-b').execution.status).toBe('failed');
    expect(latestHandoffForCard(handoffs, 'card-c')).toBeNull();
    expect(handoffsForCard(handoffs, null)).toEqual([]);
  });
});
