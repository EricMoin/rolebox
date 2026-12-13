import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { ServiceSupervisor, SUPERVISOR_DEFAULTS } from "../../src/core/service-supervisor.ts";
import type { PluginCoreLike } from "../../src/core/service.ts";
import { fakeServiceName, fakeServiceNames } from "../helpers/service-names.ts";
import { beginLogTest, endLogTest } from "../helpers/log.ts";
import { configureLogging } from "../../src/log/index.ts";
import { createMemorySink } from "../../src/log/sinks/memory.ts";

// ── helpers ────────────────────────────────────────────────────────

/**
 * Create a minimal mock PluginCoreLike that only exposes restartService.
 * The mock records calls and can be configured to resolve or reject.
 */
function makeMockCore(): {
  core: PluginCoreLike;
  restartService: ReturnType<typeof vi.fn<(...args: any[]) => any>>;
} {
  const restartService = vi.fn(() => Promise.resolve());
  const core = {
    getService: vi.fn(() => undefined),
    getServices: vi.fn(() => new Map()),
    restartService,
    isDegraded: vi.fn(() => false),
  } satisfies PluginCoreLike as PluginCoreLike;
  return { core, restartService };
}

// ── tests ──────────────────────────────────────────────────────────

describe("ServiceSupervisor", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  describe("tryRestart – first success", () => {
    it("resets tracking when restart succeeds on first attempt", async () => {
      const { core, restartService } = makeMockCore();
      const supervisor = new ServiceSupervisor(core);

      await supervisor.tryRestart(fakeServiceName("svc1"));

      expect(restartService).toHaveBeenCalledTimes(1);
      expect(restartService).toHaveBeenCalledWith("svc1");

      const status = supervisor.getStatus(fakeServiceName("svc1"));
      expect(status.attempts).toBe(0);
      expect(status.status).toBe("ok");
    });

    it("does not disturb other services' tracking", async () => {
      const { core, restartService } = makeMockCore();
      const supervisor = new ServiceSupervisor(core);

      await supervisor.tryRestart(fakeServiceName("alpha"));
      await supervisor.tryRestart(fakeServiceName("beta"));

      expect(restartService).toHaveBeenCalledTimes(2);
      expect(supervisor.getStatus(fakeServiceName("alpha")).status).toBe("ok");
      expect(supervisor.getStatus(fakeServiceName("beta")).status).toBe("ok");
      expect(supervisor.getStatus(fakeServiceName("gamma")).status).toBe("ok"); // never touched
    });
  });

  describe("tryRestart – backoff", () => {
    it("skips restart when service is in backoff window", async () => {
      const { core, restartService } = makeMockCore();
      // First call fails → enters backoff
      restartService.mockRejectedValueOnce(new Error("temp failure"));
      const supervisor = new ServiceSupervisor(core);

      await supervisor.tryRestart(fakeServiceName("svc2"));

      expect(restartService).toHaveBeenCalledTimes(1);
      let status = supervisor.getStatus(fakeServiceName("svc2"));
      expect(status.attempts).toBe(1);
      expect(status.status).toBe("backoff");
      expect(status.backoffUntil).toBeGreaterThan(Date.now());

      // Second call within backoff window → should be skipped
      await supervisor.tryRestart(fakeServiceName("svc2"));

      expect(restartService).toHaveBeenCalledTimes(1); // not called again
      status = supervisor.getStatus(fakeServiceName("svc2"));
      expect(status.status).toBe("backoff");
    });

    it("doubles backoff after each failed attempt", async () => {
      const { core, restartService } = makeMockCore();
      const supervisor = new ServiceSupervisor(core);
      const origDateNow = Date.now;
      let now = 1_000_000;
      Date.now = () => now;
      try {
        restartService.mockRejectedValueOnce(new Error("fail 1"));
        await supervisor.tryRestart(fakeServiceName("svcBackoff"));
        let status = supervisor.getStatus(fakeServiceName("svcBackoff"));
        expect(status.attempts).toBe(1);
        expect(status.backoffUntil).toBe(now + SUPERVISOR_DEFAULTS.baseBackoffMs * 2);

        now = status.backoffUntil + 1;
        restartService.mockRejectedValueOnce(new Error("fail 2"));
        await supervisor.tryRestart(fakeServiceName("svcBackoff"));
        status = supervisor.getStatus(fakeServiceName("svcBackoff"));
        expect(status.attempts).toBe(2);
        expect(status.backoffUntil).toBe(now + SUPERVISOR_DEFAULTS.baseBackoffMs * 4);
      } finally {
        Date.now = origDateNow;
      }
    });
  });

  describe("tryRestart – permanent degradation", () => {
    it("marks service as permanently_degraded after max restart attempts", async () => {
      const { core, restartService } = makeMockCore();
      const supervisor = new ServiceSupervisor(core);

      // Each failure is a distinct call because backoff must expire first.
      // We circumvent backoff by advancing time between calls.
      const origDateNow = Date.now;
      let fakeNow = 1_000_000;
      Date.now = () => fakeNow;

      try {
        // Attempt 1: fails (attempts → 1, backoff)
        restartService.mockRejectedValueOnce(new Error("fail 1"));
        await supervisor.tryRestart(fakeServiceName("svc3"));
        expect(supervisor.getStatus(fakeServiceName("svc3")).attempts).toBe(1);
        expect(supervisor.getStatus(fakeServiceName("svc3")).status).toBe("backoff");

        // Advance past backoff (2000ms from now)
        fakeNow += SUPERVISOR_DEFAULTS.baseBackoffMs * 2 + 100;

        // Attempt 2: fails (attempts → 2, backoff)
        restartService.mockRejectedValueOnce(new Error("fail 2"));
        await supervisor.tryRestart(fakeServiceName("svc3"));
        expect(supervisor.getStatus(fakeServiceName("svc3")).attempts).toBe(2);
        expect(supervisor.getStatus(fakeServiceName("svc3")).status).toBe("backoff");

        // Advance past backoff (4000ms from now)
        fakeNow += SUPERVISOR_DEFAULTS.baseBackoffMs * 4 + 100;

        // Attempt 3: fails → permanently_degraded
        restartService.mockRejectedValueOnce(new Error("fail 3"));
        await supervisor.tryRestart(fakeServiceName("svc3"));

        const status = supervisor.getStatus(fakeServiceName("svc3"));
        expect(status.attempts).toBe(3);
        expect(status.status).toBe("permanently_degraded");

        // Subsequent calls are no-op
        await supervisor.tryRestart(fakeServiceName("svc3"));
        expect(restartService).toHaveBeenCalledTimes(3);
      } finally {
        Date.now = origDateNow;
      }
    });

    it("further calls to permanently_degraded service are no-op", async () => {
      const { core, restartService } = makeMockCore();
      const supervisor = new ServiceSupervisor(core);

      const origDateNow = Date.now;
      let fakeNow = 2_000_000;
      Date.now = () => fakeNow;

      try {
        // Exhaust 3 attempts
        restartService.mockRejectedValue(new Error("fail"));
        for (let i = 0; i < 3; i++) {
          await supervisor.tryRestart(fakeServiceName("permDeg"));
          fakeNow += 10_000; // advance past each backoff
        }

        expect(supervisor.getStatus(fakeServiceName("permDeg")).status).toBe("permanently_degraded");
        const callCountAfter = restartService.mock.calls.length;

        // Try again — should be no-op
        await supervisor.tryRestart(fakeServiceName("permDeg"));
        expect(restartService.mock.calls.length).toBe(callCountAfter);
      } finally {
        Date.now = origDateNow;
      }
    });
  });

  describe("tryRestart – window expiry", () => {
    it("resets attempt budget when sliding window expires", async () => {
      const { core, restartService } = makeMockCore();
      const supervisor = new ServiceSupervisor(core);

      const origDateNow = Date.now;
      let fakeNow = 5_000_000;
      Date.now = () => fakeNow;

      try {
        // First failure (attempts → 1)
        restartService.mockRejectedValueOnce(new Error("fail 1"));
        await supervisor.tryRestart(fakeServiceName("svcWindow"));
        expect(supervisor.getStatus(fakeServiceName("svcWindow")).attempts).toBe(1);

        // Advance past backoff (so the next restart is attempted)
        fakeNow += SUPERVISOR_DEFAULTS.baseBackoffMs * 2 + 100;

        // Second failure (attempts → 2)
        restartService.mockRejectedValueOnce(new Error("fail 2"));
        await supervisor.tryRestart(fakeServiceName("svcWindow"));
        expect(supervisor.getStatus(fakeServiceName("svcWindow")).attempts).toBe(2);

        // Advance past the full 60-second window
        fakeNow += SUPERVISOR_DEFAULTS.windowMs + 100;

        // Now the window has expired — budget should reset
        // Next failure will be first in the new window
        restartService.mockRejectedValueOnce(new Error("fail after window"));
        await supervisor.tryRestart(fakeServiceName("svcWindow"));

        const status = supervisor.getStatus(fakeServiceName("svcWindow"));
        // Attempts should have been reset to 0 before incrementing
        expect(status.attempts).toBe(1);
        // Status should be 'backoff' (not permanently_degraded)
        expect(status.status).toBe("backoff");
      } finally {
        Date.now = origDateNow;
      }
    });

    it("resets firstAttemptTime when window expires", async () => {
      const { core, restartService } = makeMockCore();
      const supervisor = new ServiceSupervisor(core);

      const origDateNow = Date.now;
      let fakeNow = 10_000_000;
      Date.now = () => fakeNow;

      try {
        const firstAttempt = fakeNow;

        restartService.mockRejectedValueOnce(new Error("fail"));
        await supervisor.tryRestart(fakeServiceName("svcResetTime"));
        let status = supervisor.getStatus(fakeServiceName("svcResetTime"));
        expect(status.firstAttemptTime).toBe(firstAttempt);

        // Advance past window
        fakeNow += SUPERVISOR_DEFAULTS.windowMs + 1;
        // Also advance past backoff
        fakeNow += SUPERVISOR_DEFAULTS.maxBackoffMs + 1;

        restartService.mockRejectedValueOnce(new Error("fail again"));
        await supervisor.tryRestart(fakeServiceName("svcResetTime"));

        status = supervisor.getStatus(fakeServiceName("svcResetTime"));
        // firstAttemptTime should have been updated to the new attempt time
        expect(status.firstAttemptTime).toBe(fakeNow);
      } finally {
        Date.now = origDateNow;
      }
    });
  });

  describe("tryRestart – internal error isolation", () => {
    it("swallows a rejected restart and records backoff", async () => {
      const { core, restartService } = makeMockCore();
      restartService.mockRejectedValue(new Error("unexpected crash"));
      const supervisor = new ServiceSupervisor(core);

      await expect(supervisor.tryRestart(fakeServiceName("svcSafe"))).resolves.toBeUndefined();

      expect(restartService).toHaveBeenCalledWith("svcSafe");
      expect(supervisor.getStatus(fakeServiceName("svcSafe"))).toMatchObject({ attempts: 1, status: "backoff" });
    });

    it("isolates a synchronous restartService throw and records backoff", async () => {
      const brokenCore = {
        getService: vi.fn(() => { throw new Error("boom"); }),
        getServices: vi.fn(() => { throw new Error("boom"); }),
        restartService: vi.fn(() => { throw new Error("boom"); }),
        isDegraded: vi.fn(() => { throw new Error("boom"); }),
      } satisfies PluginCoreLike as PluginCoreLike;
      const supervisor = new ServiceSupervisor(brokenCore);

      await expect(supervisor.tryRestart(fakeServiceName("anything"))).resolves.toBeUndefined();

      expect(brokenCore.restartService).toHaveBeenCalledWith("anything");
      expect(supervisor.getStatus(fakeServiceName("anything"))).toMatchObject({ attempts: 1, status: "backoff" });
    });

    it("delegates an untracked service name to restartService and records ok status", async () => {
      const { core, restartService } = makeMockCore();
      const supervisor = new ServiceSupervisor(core);

      await expect(supervisor.tryRestart(fakeServiceName("ghost"))).resolves.toBeUndefined();

      expect(restartService).toHaveBeenCalledWith("ghost");
      expect(supervisor.getStatus(fakeServiceName("ghost")).status).toBe("ok");
    });
  });

  describe("getStatus", () => {
    it("returns default ok state for a service that was never tracked", () => {
      const { core } = makeMockCore();
      const supervisor = new ServiceSupervisor(core);

      const status = supervisor.getStatus(fakeServiceName("never-seen"));
      expect(status.attempts).toBe(0);
      expect(status.status).toBe("ok");
      expect(status.firstAttemptTime).toBe(0);
      expect(status.lastAttemptTime).toBe(0);
      expect(status.backoffUntil).toBe(0);
    });

    it("returns current tracking state after a failed restart", async () => {
      const { core, restartService } = makeMockCore();
      restartService.mockRejectedValueOnce(new Error("fail"));
      const supervisor = new ServiceSupervisor(core);

      await supervisor.tryRestart(fakeServiceName("track-me"));

      const status = supervisor.getStatus(fakeServiceName("track-me"));
      expect(status.attempts).toBe(1);
      expect(status.status).toBe("backoff");
      expect(status.firstAttemptTime).toBeGreaterThan(0);
      expect(status.lastAttemptTime).toBeGreaterThan(0);
      expect(status.backoffUntil).toBeGreaterThan(Date.now());
    });

    it("returns ok state after a successful restart", async () => {
      const { core, restartService } = makeMockCore();
      const supervisor = new ServiceSupervisor(core);

      const origDateNow = Date.now;
      let fakeNow = 30_000_000;
      Date.now = () => fakeNow;

      try {
        // First call fails (to create tracking)
        restartService.mockRejectedValueOnce(new Error("fail"));
        await supervisor.tryRestart(fakeServiceName("svcOk"));

        let status = supervisor.getStatus(fakeServiceName("svcOk"));
        expect(status.attempts).toBe(1);
        expect(status.status).toBe("backoff");

        // Advance past backoff (2000ms)
        fakeNow += SUPERVISOR_DEFAULTS.baseBackoffMs * 2 + 100;
        restartService.mockResolvedValueOnce(undefined);
        await supervisor.tryRestart(fakeServiceName("svcOk"));

        status = supervisor.getStatus(fakeServiceName("svcOk"));
        expect(status.attempts).toBe(0);
        expect(status.status).toBe("ok");
      } finally {
        Date.now = origDateNow;
      }
    });
  });

  describe("concurrent service isolation", () => {
    it("tracks multiple services independently", async () => {
      const { core, restartService } = makeMockCore();
      restartService.mockRejectedValue(new Error("fail"));
      const supervisor = new ServiceSupervisor(core);

      await supervisor.tryRestart(fakeServiceName("alpha"));
      await supervisor.tryRestart(fakeServiceName("beta"));
      await supervisor.tryRestart(fakeServiceName("alpha")); // skipped (backoff)

      // alpha: 1 attempt then skipped
      // beta: 1 attempt
      const alphaStatus = supervisor.getStatus(fakeServiceName("alpha"));
      expect(alphaStatus.attempts).toBe(1);

      const betaStatus = supervisor.getStatus(fakeServiceName("beta"));
      expect(betaStatus.attempts).toBe(1);
    });
  });

  describe("state accuracy and internal error visibility (P3-17)", () => {
    it("updates lastAttemptTime on a successful retry and clears backoff state", async () => {
      const { core, restartService } = makeMockCore();
      const supervisor = new ServiceSupervisor(core);
      const origDateNow = Date.now;
      let fakeNow = 40_000_000;
      Date.now = () => fakeNow;
      try {
        restartService.mockRejectedValueOnce(new Error("fail"));
        await supervisor.tryRestart(fakeServiceName("svc-success-time"));
        const afterFailure = supervisor.getStatus(fakeServiceName("svc-success-time"));
        expect(afterFailure.status).toBe("backoff");

        fakeNow = afterFailure.backoffUntil + 1;
        await supervisor.tryRestart(fakeServiceName("svc-success-time"));
        const afterSuccess = supervisor.getStatus(fakeServiceName("svc-success-time"));

        expect(afterSuccess.status).toBe("ok");
        expect(afterSuccess.lastAttemptTime).toBe(fakeNow);
        expect(afterSuccess.backoffUntil).toBe(0);
      } finally {
        Date.now = origDateNow;
      }
    });

    it("clears expired backoff status before attempting a restart in a new window", async () => {
      const { core, restartService } = makeMockCore();
      const supervisor = new ServiceSupervisor(core);
      const origDateNow = Date.now;
      let fakeNow = 50_000_000;
      Date.now = () => fakeNow;
      try {
        restartService.mockRejectedValueOnce(new Error("fail"));
        await supervisor.tryRestart(fakeServiceName("svc-window-state"));
        const failed = supervisor.getStatus(fakeServiceName("svc-window-state"));
        fakeNow = failed.firstAttemptTime + SUPERVISOR_DEFAULTS.windowMs + 100;

        let observed: ReturnType<typeof supervisor.getStatus> | undefined;
        restartService.mockImplementationOnce(async () => {
          observed = supervisor.getStatus(fakeServiceName("svc-window-state"));
        });
        await supervisor.tryRestart(fakeServiceName("svc-window-state"));

        expect(observed).toMatchObject({
          status: "ok",
          backoffUntil: 0,
          lastAttemptTime: fakeNow,
        });
      } finally {
        Date.now = origDateNow;
      }
    });

    it("logs an internal supervisor error without throwing", async () => {
      const logState = beginLogTest();
      const memory = createMemorySink({ capacity: 16 });
      configureLogging({ sinks: [memory], level: "debug" });
      const dateSpy = vi.spyOn(Date, "now").mockImplementationOnce(() => {
        throw new Error("clock broken");
      });
      try {
        const { core } = makeMockCore();
        const supervisor = new ServiceSupervisor(core);

        await expect(supervisor.tryRestart(fakeServiceName("svc-internal"))).resolves.toBeUndefined();

        const record = memory.records().find((item) =>
          item.channel === "service-supervisor"
          && item.message === "Service supervisor internal error",
        );
        expect(record).toBeDefined();
        expect(record?.level).toBe("warn");
        expect(record?.fields).toMatchObject({
          service: fakeServiceName("svc-internal"),
          error: "clock broken",
        });
      } finally {
        dateSpy.mockRestore();
        endLogTest(logState);
      }
    });
  });
});
