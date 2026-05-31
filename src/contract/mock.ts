// In-memory ChromeContract for building/testing Podium before Layer 1 exists.
// Tests drive it directly: set the session list, push events, inspect sent input.

import type { ChromeContract, ContractEvent, Session, SendInputArgs } from "./types.ts";

export class MockChromeContract implements ChromeContract {
  private sessions: Session[];
  private readonly listeners = new Set<(event: ContractEvent) => void>();

  /** Every input relayed through this mock, in order — the test-side audit trail. */
  readonly sentInputs: SendInputArgs[] = [];

  /** surfaceIDs for which sendInput should reject (simulating a busy/blocked surface). */
  readonly rejectInputFor = new Set<string>();

  constructor(sessions: Session[] = []) {
    this.sessions = sessions;
  }

  setSessions(sessions: Session[]): void {
    this.sessions = sessions;
  }

  async listSessions(): Promise<Session[]> {
    return structuredClone(this.sessions);
  }

  async sendInput(args: SendInputArgs): Promise<void> {
    if (this.rejectInputFor.has(args.surfaceID)) {
      throw new Error(`mock: refusing input to ${args.surfaceID}`);
    }
    if (!this.sessions.some((s) => s.surfaceID === args.surfaceID)) {
      throw new Error(`unknown surface: ${args.surfaceID}`);
    }
    this.sentInputs.push(structuredClone(args));
  }

  subscribe(listener: (event: ContractEvent) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  /** Test helper: push an event to all current subscribers. */
  emit(event: ContractEvent): void {
    for (const listener of this.listeners) listener(event);
  }

  close(): void {
    this.listeners.clear();
  }
}
