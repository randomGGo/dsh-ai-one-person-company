import { describe, expect, it, vi } from 'vitest';
import { createActionableUpdateNoticeController } from '../src/client/update-toast.mjs';

const stableUpdate = {
  channel: 'stable',
  currentVersion: '0.1.66',
  updateAvailable: true,
  latest: { channel: 'stable', version: '0.1.67', status: 'available' },
};

describe('actionable update notice controller', () => {
  it('ignores release notices without a verified actionable update', () => {
    const controller = createActionableUpdateNoticeController();
    controller.observe({
      ...stableUpdate,
      updateAvailable: false,
      newerReleasePublished: true,
      latest: undefined,
      latestPublished: { channel: 'stable', version: '0.1.67', source: 'notice' },
    });
    expect(controller.getSnapshot()).toBeNull();
  });

  it('notifies once per channel and version, and respects dismissal', () => {
    const controller = createActionableUpdateNoticeController();
    const listener = vi.fn();
    controller.subscribe(listener);

    controller.observe(stableUpdate);
    expect(controller.getSnapshot()).toEqual({ channel: 'stable', version: '0.1.67' });
    controller.observe(stableUpdate);
    expect(listener).toHaveBeenCalledTimes(1);

    controller.dismiss();
    expect(controller.getSnapshot()).toBeNull();
    controller.observe(stableUpdate);
    expect(controller.getSnapshot()).toBeNull();

    controller.observe({ ...stableUpdate, latest: { ...stableUpdate.latest, version: '0.1.68' } });
    expect(controller.getSnapshot()).toEqual({ channel: 'stable', version: '0.1.68' });
    controller.observe({ ...stableUpdate, channel: 'test', latest: { channel: 'test', version: '0.2.0', status: 'available' } });
    expect(controller.getSnapshot()).toEqual({ channel: 'test', version: '0.2.0' });
  });

  it('keeps an actionable notice visible until the user dismisses it', () => {
    const controller = createActionableUpdateNoticeController();
    controller.observe(stableUpdate);
    controller.observe({ ...stableUpdate, updateAvailable: false });
    expect(controller.getSnapshot()).toEqual({ channel: 'stable', version: '0.1.67' });
    controller.dismiss();
    expect(controller.getSnapshot()).toBeNull();
  });

  it('accepts only version metadata for the active channel in an actionable state', () => {
    const controller = createActionableUpdateNoticeController();
    controller.observe({ ...stableUpdate, latest: { ...stableUpdate.latest, channel: 'test' } });
    controller.observe({ ...stableUpdate, latest: { ...stableUpdate.latest, status: 'up-to-date' } });
    controller.observe({ ...stableUpdate, latest: { ...stableUpdate.latest, version: 'latest' } });
    expect(controller.getSnapshot()).toBeNull();
  });
});
