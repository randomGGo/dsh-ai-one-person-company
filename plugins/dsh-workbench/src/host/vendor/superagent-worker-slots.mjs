// MIT-licensed, mechanical JavaScript translation of WorkerSlots from
// deepseek-ai/dsh-superagent-prototype at 8c32a9dc5d72c033816c6a8110b37f40cf94fba4.
// The local Later error replaces the upstream Effects module dependency.
export class Later extends Error {}

export class WorkerSlots {
  starting = new Map();
  constructor(running, max) { this.running = running; this.max = max; }
  used() { return new Set([...this.running(), ...this.starting.keys()]).size; }
  launches() {
    const wakes = [...this.starting].flatMap(([ticketId, by]) => by !== 'launch' ? [ticketId] : []);
    return this.max() - new Set([...this.running(), ...wakes]).size;
  }
  reserve(ticketId, by) {
    if (this.starting.has(ticketId)) return;
    if (this.used() >= this.max() + (by === 'person' ? 1 : 0)) throw new Later('No worker slot is free');
    this.starting.set(ticketId, by);
  }
  free(ticketId) { this.starting.delete(ticketId); }
}
