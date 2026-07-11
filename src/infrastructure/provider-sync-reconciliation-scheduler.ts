import type { ProviderSyncService } from "@/src/application/ports";
import { createProviderSyncService } from "@/src/application/provider-sync-service";
import {
  createConfiguredOrderSyncProvider,
  parseOrderSyncProviderMode,
  resolveChangedOrderAutoApplyMode,
} from "@/src/infrastructure/order-provider-factory";
import { getProductionRepository } from "@/src/infrastructure/sqlite";

export const providerSyncReconciliationEnv = {
  intervalMs: "BISTRO_PROVIDER_SYNC_READ_REFRESH_INTERVAL_MS",
  overlapMs: "BISTRO_PROVIDER_SYNC_READ_REFRESH_OVERLAP_MS",
} as const;

export const defaultProviderSyncReconciliationIntervalMs = 30_000;
export const defaultProviderSyncReconciliationOverlapMs = 120_000;

export interface ProviderSyncReconciliationConfig {
  enabled: boolean;
  intervalMs: number;
  overlapMs: number;
}

export interface ProviderSyncReconciliationScheduler {
  readonly enabled: boolean;
  run(): Promise<void>;
  stop(): void;
}

type ReconciliationService = Pick<
  ProviderSyncService,
  "reconcileConfirmedOrders"
>;

interface SchedulerOptions {
  clearInterval?: (timer: ReturnType<typeof setInterval>) => void;
  env?: NodeJS.ProcessEnv;
  now?: () => Date;
  onError?: (error: unknown) => void;
  service?: ReconciliationService;
  setInterval?: (
    callback: () => void,
    intervalMs: number,
  ) => ReturnType<typeof setInterval>;
  startImmediately?: boolean;
}

declare global {
  var bistroProviderSyncReconciliationScheduler:
    | ProviderSyncReconciliationScheduler
    | undefined;
}

/**
 * Resolve the live-provider safety net configuration. The old environment
 * names are preserved to avoid breaking deployments that already define them.
 */
export function resolveProviderSyncReconciliationConfig(
  env: NodeJS.ProcessEnv = process.env,
): ProviderSyncReconciliationConfig {
  return {
    enabled: parseOrderSyncProviderMode(env.BISTRO_ORDER_SYNC_PROVIDER_MODE) === "anota_ai",
    intervalMs: resolvePositiveMilliseconds(
      env[providerSyncReconciliationEnv.intervalMs],
      defaultProviderSyncReconciliationIntervalMs,
    ),
    overlapMs: resolvePositiveMilliseconds(
      env[providerSyncReconciliationEnv.overlapMs],
      defaultProviderSyncReconciliationOverlapMs,
    ),
  };
}

/**
 * Starts one in-process reconciliation loop for the current Node instance.
 * This is intentionally disabled for mock mode, which has no external source
 * of truth to reconcile.
 */
export function startProviderSyncReconciliationScheduler(
  options: SchedulerOptions = {},
): ProviderSyncReconciliationScheduler {
  const config = resolveProviderSyncReconciliationConfig(options.env);

  if (!config.enabled) {
    return createDisabledScheduler();
  }

  const now = options.now ?? (() => new Date());
  const onError = options.onError ?? logReconciliationError;
  const setRecurringInterval = options.setInterval ?? setInterval;
  const clearRecurringInterval = options.clearInterval ?? clearInterval;
  const service = options.service ?? createRuntimeProviderSyncService(options.env);
  let stopped = false;
  let running = false;

  const run = async () => {
    if (stopped || running) {
      return;
    }

    running = true;

    try {
      await service.reconcileConfirmedOrders({
        provider: "anota_ai",
        updatedSince: new Date(now().getTime() - config.overlapMs).toISOString(),
      });
    } catch (error) {
      onError(error);
    } finally {
      running = false;
    }
  };

  const timer = setRecurringInterval(() => {
    void run();
  }, config.intervalMs);

  if (options.startImmediately ?? true) {
    void run();
  }

  return {
    enabled: true,
    run,
    stop() {
      if (stopped) {
        return;
      }

      stopped = true;
      clearRecurringInterval(timer);
    },
  };
}

/** Starts the singleton owned by the Next.js Node runtime bootstrap. */
export function startRuntimeProviderSyncReconciliationScheduler() {
  if (globalThis.bistroProviderSyncReconciliationScheduler) {
    return globalThis.bistroProviderSyncReconciliationScheduler;
  }

  const scheduler = startProviderSyncReconciliationScheduler();

  if (scheduler.enabled) {
    globalThis.bistroProviderSyncReconciliationScheduler = scheduler;
  }

  return scheduler;
}

function createRuntimeProviderSyncService(
  env: NodeJS.ProcessEnv = process.env,
): ReconciliationService {
  return createProviderSyncService({
    changedOrderAutoApplyMode: resolveChangedOrderAutoApplyMode(env),
    provider: createConfiguredOrderSyncProvider(env),
    repository: getProductionRepository(),
  });
}

function createDisabledScheduler(): ProviderSyncReconciliationScheduler {
  return {
    enabled: false,
    async run() {},
    stop() {},
  };
}

function resolvePositiveMilliseconds(value: string | undefined, fallback: number) {
  if (typeof value !== "string" || value.trim().length === 0) {
    return fallback;
  }

  const parsed = Number(value);

  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : fallback;
}

function logReconciliationError(error: unknown) {
  console.error("Provider reconciliation scheduler failed", error);
}
