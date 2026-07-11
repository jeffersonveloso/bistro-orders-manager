import { describe, expect, it, vi } from "vitest";

import type { SyncRunResult } from "@/src/domain/provider-sync";
import {
  defaultProviderSyncReconciliationIntervalMs,
  defaultProviderSyncReconciliationOverlapMs,
  resolveProviderSyncReconciliationConfig,
  startProviderSyncReconciliationScheduler,
} from "@/src/infrastructure/provider-sync-reconciliation-scheduler";

const liveEnv = toEnv({ BISTRO_ORDER_SYNC_PROVIDER_MODE: "anota_ai" });

describe("provider sync reconciliation scheduler", () => {
  it("uses the configured interval and overlap only in live provider mode", () => {
    expect(resolveProviderSyncReconciliationConfig(toEnv({}))).toEqual({
      enabled: false,
      intervalMs: defaultProviderSyncReconciliationIntervalMs,
      overlapMs: defaultProviderSyncReconciliationOverlapMs,
    });

    expect(
      resolveProviderSyncReconciliationConfig({
        ...liveEnv,
        BISTRO_PROVIDER_SYNC_READ_REFRESH_INTERVAL_MS: "45000",
        BISTRO_PROVIDER_SYNC_READ_REFRESH_OVERLAP_MS: "180000",
      }),
    ).toEqual({
      enabled: true,
      intervalMs: 45_000,
      overlapMs: 180_000,
    });
  });

  it("does not schedule external reconciliation in mock mode", () => {
    const setIntervalMock = vi.fn();
    const scheduler = startProviderSyncReconciliationScheduler({
      setInterval: setIntervalMock,
      startImmediately: false,
    });

    expect(scheduler.enabled).toBe(false);
    expect(setIntervalMock).not.toHaveBeenCalled();
  });

  it("reconciles the overlap window immediately and prevents concurrent runs", async () => {
    const now = new Date("2026-07-11T15:00:00.000Z");
    let completeSync: ((result: SyncRunResult) => void) | undefined;
    const reconcileConfirmedOrders = vi.fn(
      () =>
        new Promise<SyncRunResult>((resolve) => {
          completeSync = resolve;
        }),
    );
    const setIntervalMock = vi.fn(() => 42 as never);
    const clearIntervalMock = vi.fn();
    const scheduler = startProviderSyncReconciliationScheduler({
      clearInterval: clearIntervalMock,
      env: liveEnv,
      now: () => now,
      service: { reconcileConfirmedOrders },
      setInterval: setIntervalMock,
      startImmediately: false,
    });

    const firstRun = scheduler.run();
    await Promise.resolve();
    const overlappingRun = scheduler.run();

    expect(reconcileConfirmedOrders).toHaveBeenCalledWith({
      provider: "anota_ai",
      updatedSince: "2026-07-11T14:58:00.000Z",
    });
    expect(reconcileConfirmedOrders).toHaveBeenCalledOnce();

    completeSync?.(completedSyncResult());
    await Promise.all([firstRun, overlappingRun]);

    expect(setIntervalMock).toHaveBeenCalledWith(expect.any(Function), 30_000);
    scheduler.stop();
    expect(clearIntervalMock).toHaveBeenCalledWith(42);
  });
});

function completedSyncResult(): SyncRunResult {
  return {
    errorCount: 0,
    ignored: 0,
    imported: 0,
    openedExceptions: 0,
    processed: 0,
    resolvedExceptions: 0,
    runId: "sync-run-1",
    status: "completed",
  };
}

function toEnv(values: Record<string, string>): NodeJS.ProcessEnv {
  return values as unknown as NodeJS.ProcessEnv;
}
