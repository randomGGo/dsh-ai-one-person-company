import { getSchedulerCapacityRevision, subscribeSchedulerCapacity, notifySchedulerCapacity } from './store.mjs';
import { randomUUID } from 'node:crypto';
import { Later, WorkerSlots } from './vendor/superagent-worker-slots.mjs';
import { UPDATE_MAINTENANCE_ACTIVE } from './update-maintenance.mjs';

export class HandoffScheduler {
  constructor({ store, runClaimed, canAdmit = () => true, canStart = () => true, onTerminal = () => {} }) {
    this.store = store;
    this.runClaimed = runClaimed;
    this.canStart = canStart;
    this.canAdmit = canAdmit;
    this.onTerminal = onTerminal;
    this.closed = false;
    this.pumping = null;
    this.pumpRequested = false;
    this.scannedCapacityRevision = undefined;
    this.launches = new Map();
    this.launchSettlements = new Set();
    this.unsubscribeCapacity = subscribeSchedulerCapacity(store, (revision) => {
      if (!this.closed && (revision === undefined || revision !== this.scannedCapacityRevision)) void this.pump().catch(() => {});
    });
    this.slots = new WorkerSlots(() => store.claimedHandoffIds(), () => store.getMaxExecutionConcurrency());
  }

  async start(handoffId) {
    if (this.closed) throw new Error('execution-adapter-closed');
    if (!this.canAdmit()) throw new Error(UPDATE_MAINTENANCE_ACTIVE);
    let handoff;
    try {
      handoff = this.store.queueHandoffExecution(handoffId);
    } catch (error) {
      if (error?.code === 'ERR_SQLITE_ERROR' && (error.errcode & 0xff) === 5) {
        throw new Error('workbench-start-database-busy', { cause: error });
      }
      throw error;
    }
    if (handoff.execution.status === 'queued') {
      await this.pump();
      await this.launches.get(handoffId);
    }
    return this.store.getHandoff(handoffId);
  }

  enqueueAssignedGoalTask(handoffId, consumeAssignedGoalTask) {
    if (this.closed) throw new Error('execution-adapter-closed');
    if (!this.canAdmit()) throw new Error(UPDATE_MAINTENANCE_ACTIVE);
    if (typeof consumeAssignedGoalTask !== 'function') throw new Error('assigned-task-queue-consumer-invalid');
    const handoff = this.store.queueHandoffExecution(handoffId, { consumeAssignedGoalTask });
    if (handoff.execution.status !== 'queued' || handoff.execution.queue?.state !== 'queued') {
      throw new Error('assigned-task-host-queue-not-confirmed');
    }
    void this.pump().catch(() => {});
    return { handoffId: handoff.id, status: handoff.execution.status, queueState: handoff.execution.queue.state };
  }

  cancel(handoffId) {
    const handoff = this.store.cancelQueuedHandoff(handoffId);
    notifySchedulerCapacity(this.store);
    void this.pump().catch(() => {});
    return handoff;
  }

  pump() {
    if (this.closed || !this.canAdmit()) return Promise.resolve();
    if (this.pumping) {
      this.pumpRequested = true;
      return this.pumping;
    }
    const operation = this.pumpQueue();
    this.pumping = operation.finally(() => {
      this.pumping = null;
      if (this.pumpRequested && !this.closed) {
        this.pumpRequested = false;
        void this.pump().catch(() => {});
      }
    });
    return this.pumping;
  }

  async pumpQueue() {
    // Count only the capacity changes that preceded a successful queue scan.
    const revision = getSchedulerCapacityRevision(this.store);
    this.#scanQueue();
    this.scannedCapacityRevision = revision;
  }

  isLaunching(handoffId) {
    return this.launches.has(handoffId);
  }

  getExecutionQueueWait() {
    const wait = this.queueWait;
    if (!wait || this.closed) return null;
    const binding = this.store.getQueuedExecutionBinding(wait.handoffId);
    return binding?.queueSeq === wait.queueSeq && binding.requestedAt === wait.requestedAt ? wait : null;
  }

  #rememberQueueWait(handoffId, reason) {
    const binding = this.store.getQueuedExecutionBinding?.(handoffId);
    if (binding) this.queueWait = { handoffId, ...binding, checkedAt: new Date().toISOString(), reason };
  }

  #scanQueue() {
    this.queueWait = null;
    while (!this.closed && this.canAdmit()) {
      const nextId = this.store.nextQueuedHandoffId();
      if (!nextId) return;
      if (!this.canStart(nextId)) {
        this.#rememberQueueWait(nextId, 'native-not-ready');
        return;
      }
      try { this.slots.reserve(nextId, 'launch'); }
      catch (error) {
        if (!(error instanceof Later)) throw error;
        this.#rememberQueueWait(nextId, 'worker-slot-full');
        return;
      }
      let handoff;
      try {
        const selectedSessionId = this.store.getManagedSessionReuseSessionIdForClaim?.(nextId);
        handoff = this.store.claimNextQueuedExecution(randomUUID(), selectedSessionId ?? `session-${randomUUID()}`, nextId);
      } catch (error) {
        this.slots.free(nextId);
        throw error;
      }
      if (!handoff) {
        this.slots.free(nextId);
        if (this.store.getHandoff(nextId)?.execution.queue?.state === 'queued_paused') continue;
        return;
      }
      this.#launch(handoff);
    }
  }

  #launch(handoff) {
    if (this.launches.has(handoff.id)) return this.launches.get(handoff.id);
    const operation = Promise.resolve().then(() => this.runClaimed(handoff));
    this.launches.set(handoff.id, operation);
    const settlement = operation.then(
      () => this.#finishLaunch(handoff.id),
      (error) => {
        try {
          const current = this.store.getHandoff(handoff.id);
          if (current && ['starting', 'running'].includes(current.execution.status)) {
            this.store.failHandoffExecution(handoff.id, error?.message ?? error, 'interrupted');
          }
        } finally {
          this.#finishLaunch(handoff.id);
        }
      },
    ).catch(() => {});
    this.launchSettlements.add(settlement);
    void settlement.then(() => this.launchSettlements.delete(settlement));
    return operation;
  }

  #finishLaunch(handoffId) {
    this.launches.delete(handoffId);
    const current = this.store.getHandoff(handoffId);
    if (current && ['failed','interrupted','cancelled','completed'].includes(current.execution.status)) {
      void Promise.resolve().then(() => this.onTerminal(handoffId)).catch(() => {});
    }
    if (!current || ['failed', 'completed', 'cancelled'].includes(current.execution.status)
      || current.execution.queue?.state === 'queued_paused') this.slots.free(handoffId);
    notifySchedulerCapacity(this.store);
    if (!this.closed) void this.pump().catch(() => {});
  }

  terminal(handoffId) {
    if (this.closed) return Promise.resolve();
    if (handoffId) this.slots.free(handoffId);
    notifySchedulerCapacity(this.store);
    return this.pump();
  }

  close() {
    if(this.closed) return;
    this.closed = true;
    this.unsubscribeCapacity?.();
    this.unsubscribeCapacity = null;
    this.pumpRequested = false;
    this.store.pauseQueuedExecutions('Host 已停止；需用户明确继续');
  }

  idle() {
    return Promise.allSettled([this.pumping, ...this.launches.values(), ...this.launchSettlements].filter(Boolean));
  }
}
