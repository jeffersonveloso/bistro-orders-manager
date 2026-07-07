import { performance } from "node:perf_hooks";

import type {
  ProductionRepository,
  ProviderSyncRepository,
} from "@/src/application/ports";

const trackedRepositoryReadMethods = new Set([
  "getOrderAggregate",
  "getProviderOrder",
  "getUnresolvedSyncExceptionForOrder",
  "listKitchens",
  "listOrderAggregates",
  "listOperationalOrderAggregates",
  "listOperationalOrderViews",
  "listSyncExceptionsForOrder",
  "listUnresolvedSyncExceptions",
  "listUnresolvedSyncExceptionsByOrderIds",
] as const);

type TrackedRepositoryReadMethod = (typeof trackedRepositoryReadMethods extends Set<
  infer TValue
>
  ? TValue
  : never) & string;

type TrackableReadRepository = ProductionRepository &
  Partial<
    Pick<
      ProviderSyncRepository,
      | "getProviderOrder"
      | "getUnresolvedSyncExceptionForOrder"
      | "listSyncExceptionsForOrder"
      | "listUnresolvedSyncExceptions"
      | "listUnresolvedSyncExceptionsByOrderIds"
    >
  >;

interface RepositoryCallMetric {
  count: number;
  maxMs: number;
  totalMs: number;
}

export interface RepositoryCallSummary {
  count: number;
  maxMs: number;
  name: string;
  totalMs: number;
}

export interface ReadPerformanceSummary {
  readModelAssemblyMs: number;
  readModelTotalMs: number;
  repositoryCalls: RepositoryCallSummary[];
  repositoryReadMs: number;
  route: string;
  totalMs: number;
  providerRefreshMs: number;
}

export class ReadPerformanceTracker {
  private readonly repositoryCalls = new Map<
    TrackedRepositoryReadMethod,
    RepositoryCallMetric
  >();
  private readonly startedAt = performance.now();
  private providerRefreshMs = 0;
  private readModelTotalMs = 0;
  private repositoryReadMs = 0;

  constructor(
    private readonly route: string,
    private readonly env: NodeJS.ProcessEnv = process.env,
  ) {}

  measureProviderRefresh<T>(work: () => Promise<T> | T) {
    return this.measureAsync("providerRefreshMs", work);
  }

  measureReadModel<T>(work: () => T) {
    return this.measureSync("readModelTotalMs", work);
  }

  recordRepositoryCall<T>(
    name: TrackedRepositoryReadMethod,
    work: () => T,
  ) {
    const startedAt = performance.now();

    try {
      return work();
    } finally {
      const elapsedMs = performance.now() - startedAt;
      const currentMetric = this.repositoryCalls.get(name) ?? {
        count: 0,
        maxMs: 0,
        totalMs: 0,
      };

      currentMetric.count += 1;
      currentMetric.maxMs = Math.max(currentMetric.maxMs, elapsedMs);
      currentMetric.totalMs += elapsedMs;
      this.repositoryReadMs += elapsedMs;
      this.repositoryCalls.set(name, currentMetric);
    }
  }

  finish() {
    const totalMs = performance.now() - this.startedAt;
    const readModelAssemblyMs = Math.max(
      0,
      this.readModelTotalMs - this.repositoryReadMs,
    );

    return {
      providerRefreshMs: roundDuration(this.providerRefreshMs),
      readModelAssemblyMs: roundDuration(readModelAssemblyMs),
      readModelTotalMs: roundDuration(this.readModelTotalMs),
      repositoryCalls: [...this.repositoryCalls.entries()]
        .map(([name, metric]) => ({
          count: metric.count,
          maxMs: roundDuration(metric.maxMs),
          name,
          totalMs: roundDuration(metric.totalMs),
        }))
        .sort((left, right) => right.totalMs - left.totalMs),
      repositoryReadMs: roundDuration(this.repositoryReadMs),
      route: this.route,
      totalMs: roundDuration(totalMs),
    } satisfies ReadPerformanceSummary;
  }

  toHeaders(summary: ReadPerformanceSummary) {
    return {
      "Server-Timing": [
        formatServerTimingMetric("provider-refresh", summary.providerRefreshMs),
        formatServerTimingMetric("repository-read", summary.repositoryReadMs),
        formatServerTimingMetric("read-model-total", summary.readModelTotalMs),
        formatServerTimingMetric(
          "read-model-assembly",
          summary.readModelAssemblyMs,
        ),
        formatServerTimingMetric("total", summary.totalMs),
      ].join(", "),
    };
  }

  logSummary(summary: ReadPerformanceSummary) {
    if (!isReadPerformanceLoggingEnabled(this.env)) {
      return;
    }

    console.info("[read-performance]", JSON.stringify(summary));
  }

  private async measureAsync<T>(
    key: "providerRefreshMs" | "readModelTotalMs",
    work: () => Promise<T> | T,
  ) {
    const startedAt = performance.now();

    try {
      return await work();
    } finally {
      this[key] += performance.now() - startedAt;
    }
  }

  private measureSync<T>(
    key: "providerRefreshMs" | "readModelTotalMs",
    work: () => T,
  ) {
    const startedAt = performance.now();

    try {
      return work();
    } finally {
      this[key] += performance.now() - startedAt;
    }
  }
}

export function instrumentProductionReadRepository<T extends TrackableReadRepository>(
  repository: T,
  tracker: ReadPerformanceTracker,
) {
  return new Proxy(repository, {
    get(target, property, receiver) {
      const value = Reflect.get(target, property, receiver);

      if (
        typeof property !== "string" ||
        !trackedRepositoryReadMethods.has(
          property as TrackedRepositoryReadMethod,
        ) ||
        typeof value !== "function"
      ) {
        return value;
      }

      return (...args: unknown[]) =>
        tracker.recordRepositoryCall(
          property as TrackedRepositoryReadMethod,
          () => value.apply(target, args),
        );
    },
  }) as T;
}

function formatServerTimingMetric(name: string, durationMs: number) {
  return `${name};dur=${durationMs.toFixed(1)}`;
}

function isReadPerformanceLoggingEnabled(
  env: NodeJS.ProcessEnv = process.env,
) {
  const value = env.BISTRO_READ_PERFORMANCE_LOGGING?.trim().toLowerCase();

  return value === "1" || value === "true" || value === "yes";
}

function roundDuration(value: number) {
  return Number(value.toFixed(3));
}
