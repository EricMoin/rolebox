import type { ErrorPattern, RecoveryError, RecoveryErrorCategory } from "./types.ts";
import { createBuiltinErrorPatterns } from "./default-patterns.ts";
import { createSubLogger } from "../logger.ts";

const log = createSubLogger("recovery:detect");

export class PatternRegistry {
  private patterns: ErrorPattern[] = [];

  register(pattern: ErrorPattern): void {
    this.patterns.push(pattern);
    log.debug("Registered error pattern", { name: pattern.name, category: pattern.category });
  }

  /** Detect all matching errors (a single error may match multiple patterns) */
  detect(error: unknown): RecoveryError[] {
    const results: RecoveryError[] = [];
    for (const pattern of this.patterns) {
      try {
        const match = pattern.match(error);
        if (match) results.push(match);
      } catch (err) {
        log.debug("Error pattern threw during match", { name: pattern.name, err });
      }
    }
    return results;
  }

  /** Detect the first matching error */
  detectFirst(error: unknown): RecoveryError | null {
    for (const pattern of this.patterns) {
      try {
        const match = pattern.match(error);
        if (match) return match;
      } catch {
        // Continue to next pattern
      }
    }
    return null;
  }

  /** Detect errors of a specific category */
  detectCategory(error: unknown, category: RecoveryErrorCategory): RecoveryError | null {
    for (const pattern of this.patterns) {
      if (pattern.category !== category) continue;
      try {
        const match = pattern.match(error);
        if (match) return match;
      } catch {
        // Continue
      }
    }
    return null;
  }

  unregister(name: string): boolean {
    const before = this.patterns.length;
    this.patterns = this.patterns.filter((pattern) => pattern.name !== name);
    return this.patterns.length !== before;
  }

  clear(): void {
    this.patterns = [];
  }
}

export function createDefaultPatterns(): ErrorPattern[] {
  return createBuiltinErrorPatterns();
}
