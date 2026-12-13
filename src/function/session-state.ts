import type { FunctionCall } from "./parser.ts";

export class FunctionSessionState {
  private sessions: Map<string, Set<string>> = new Map();
  private callArgs: Map<string, Map<string, FunctionCall>> = new Map();
  private locked: Map<string, Set<string>> = new Map();

  activate(sessionID: string, functionNames: string[], calls?: FunctionCall[]): void {
    if (!this.sessions.has(sessionID)) {
      this.sessions.set(sessionID, new Set());
    }
    const active = this.sessions.get(sessionID)!;
    for (const name of functionNames) {
      active.add(name);
    }

    if (calls && calls.length > 0) {
      if (!this.callArgs.has(sessionID)) {
        this.callArgs.set(sessionID, new Map());
      }
      const argsMap = this.callArgs.get(sessionID)!;
      for (const call of calls) {
        argsMap.set(call.name, call);
      }
    }
  }

  activateDefaults(sessionID: string, functionNames: string[], lockedNames?: string[]): void {
    this.activate(sessionID, functionNames);
    if (lockedNames && lockedNames.length > 0) {
      if (!this.locked.has(sessionID)) {
        this.locked.set(sessionID, new Set());
      }
      const lockedSet = this.locked.get(sessionID)!;
      for (const name of lockedNames) {
        if (functionNames.includes(name)) {
          lockedSet.add(name);
        }
      }
    }
  }

  getActive(sessionID: string): Set<string> {
    return this.sessions.get(sessionID) ?? new Set();
  }

  getCall(sessionID: string, functionName: string): FunctionCall | undefined {
    return this.callArgs.get(sessionID)?.get(functionName);
  }

  isActive(sessionID: string, functionName: string): boolean {
    return this.sessions.get(sessionID)?.has(functionName) ?? false;
  }

  deactivate(sessionID: string, functionName: string): void {
    const lockedSet = this.locked.get(sessionID);
    if (lockedSet?.has(functionName)) return;
    if (!this.sessions.get(sessionID)?.delete(functionName)) return;
    // A deactivated function's call arguments must not survive into a later
    // activation that carries no arguments of its own.
    const argsMap = this.callArgs.get(sessionID);
    if (argsMap?.delete(functionName) && argsMap.size === 0) {
      this.callArgs.delete(sessionID);
    }
  }

  clear(sessionID: string): void {
    this.sessions.delete(sessionID);
    this.callArgs.delete(sessionID);
    this.locked.delete(sessionID);
  }

  /**
   * Clear every session in place so callers holding the shared singleton keep
   * a live reference (no split-brain copies after a reset).
   */
  resetAll(): void {
    this.sessions.clear();
    this.callArgs.clear();
    this.locked.clear();
  }
}

export const functionSessionState = new FunctionSessionState();
