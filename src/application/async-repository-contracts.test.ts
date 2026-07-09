import { describe, expect, it } from "vitest";

import {
  createAsyncCatalogMappingRepositoryContractView,
  createAsyncKitchenManagementRepositoryContractView,
  createAsyncProductionRepositoryContractView,
  createAsyncProviderSyncRepositoryPortContractView,
  type AsyncProviderSyncRepository,
  type AsyncProviderSyncRepositoryPort,
} from "@/src/application/async-repository-contracts";
import type {
  FinishSyncRunInput,
  InboundProviderEvent,
  ProviderOrderState,
} from "@/src/domain/provider-sync";
import type { ProviderSyncRepository } from "@/src/application/ports";
import { splitProviderOrder } from "@/src/domain/split-order-service";
import { createProductionTestContext } from "@/src/infrastructure/sqlite";

describe("async repository contract review", () => {
  it("wraps the current production repository behind promise-based reads and writes", async () => {
    const context = createProductionTestContext();

    try {
      context.repository.saveImportedOrder(
        splitProviderOrder(
          {
            externalId: "phase7-review-101",
            reference: "Pedido phase7-review-101",
            customerName: "Mesa 9",
            channel: "review-test",
            createdAt: "2026-07-09T12:00:00.000Z",
            items: [
              {
                externalItemId: "phase7-review-101-drink",
                menuItemId: "iced-coffee",
                name: "Cafe gelado",
                quantity: 1,
              },
              {
                externalItemId: "phase7-review-101-bakery",
                menuItemId: "croissant",
                name: "Croissant",
                quantity: 1,
              },
            ],
          },
          context.repository.listKitchenMappings(),
        ),
      );

      const repository = createAsyncProductionRepositoryContractView(
        context.repository,
      );
      const kitchens = await repository.listKitchens();
      const orders = await repository.listOrderAggregates();

      expect(kitchens.length).toBeGreaterThanOrEqual(2);
      expect(orders.length).toBeGreaterThan(0);

      const orderId = orders[0]?.order.id;

      expect(orderId).toBeTruthy();
      await expect(repository.getOrderAggregate(orderId!)).resolves.toEqual(
        orders[0],
      );
    } finally {
      context.close();
    }
  });

  it("covers kitchen management and catalog maintenance repositories with the same reviewed async shape", async () => {
    const context = createProductionTestContext();

    try {
      const kitchenRepository = createAsyncKitchenManagementRepositoryContractView(
        context.repository,
      );
      const catalogRepository = createAsyncCatalogMappingRepositoryContractView(
        context.repository,
      );

      const kitchens = await kitchenRepository.listKitchensForManagement();
      const mappings = await catalogRepository.listKitchenMappings();

      expect(kitchens.length).toBeGreaterThanOrEqual(2);
      expect(mappings.length).toBeGreaterThan(0);

      await expect(
        kitchenRepository.getKitchen(kitchens[0]!.id),
      ).resolves.toMatchObject({
        id: kitchens[0]!.id,
        name: kitchens[0]!.name,
      });
    } finally {
      context.close();
    }
  });

  it("documents the reviewed async provider sync contract with an explicit async transaction boundary", async () => {
    const events = new Map<string, ReturnType<AsyncProviderSyncRepositoryPort["recordInboundEvent"]>>();
    const runs = new Map<
      string,
      Awaited<ReturnType<AsyncProviderSyncRepositoryPort["startSyncRun"]>>
    >();
    const providerOrders = new Map<string, ProviderOrderState>();

    const basePort = {
      async recordInboundEvent(event: InboundProviderEvent) {
        const record = {
          id: `event-${events.size + 1}`,
          provider: event.provider,
          deliveryKey: event.deliveryKey,
          eventType: event.eventType,
          externalOrderId: event.externalOrderId ?? null,
          payload: event.payload,
          receivedAt: event.receivedAt,
          processedAt: null,
          processStatus: "received" as const,
          syncRunId: null,
          errorCode: null,
          errorMessage: null,
        };

        events.set(`${event.provider}:${event.deliveryKey}`, Promise.resolve(record));

        return record;
      },
      async getInboundEventByDeliveryKey(input) {
        return (
          (await events.get(`${input.provider}:${input.deliveryKey}`)) ??
          undefined
        );
      },
      async startSyncRun(input) {
        const run = {
          id: `run-${runs.size + 1}`,
          provider: input.provider,
          trigger: input.trigger,
          status: "running" as const,
          startedAt: input.startedAt ?? "2026-07-09T12:00:00.000Z",
          finishedAt: null,
          candidateCount: input.candidateCount ?? 0,
          importedCount: 0,
          ignoredCount: 0,
          exceptionCount: 0,
          errorCount: 0,
        };

        runs.set(run.id, run);

        return run;
      },
      async finishSyncRun(input: FinishSyncRunInput) {
        const current = runs.get(input.syncRunId);

        if (!current) {
          return;
        }

        runs.set(input.syncRunId, {
          ...current,
          status: input.status,
          finishedAt: input.finishedAt ?? "2026-07-09T12:05:00.000Z",
          candidateCount: input.candidateCount ?? current.candidateCount,
          importedCount: input.importedCount ?? current.importedCount,
          ignoredCount: input.ignoredCount ?? current.ignoredCount,
          exceptionCount: input.exceptionCount ?? current.exceptionCount,
          errorCount: input.errorCount ?? current.errorCount,
        });
      },
      async getProviderOrder(input) {
        return providerOrders.get(`${input.provider}:${input.externalOrderId}`);
      },
      async upsertProviderOrder(state: ProviderOrderState) {
        providerOrders.set(`${state.provider}:${state.externalOrderId}`, state);
      },
      async openOrRefreshException(input) {
        return {
          id: "exception-1",
          provider: input.provider,
          externalOrderId: input.externalOrderId ?? null,
          orderId: input.orderId ?? null,
          sourceEventId: input.sourceEventId ?? null,
          kind: input.kind,
          status: "open" as const,
          summary: input.summary,
          details: input.details ?? null,
          detectedAt: input.detectedAt ?? "2026-07-09T12:00:00.000Z",
          lastSeenAt: input.lastSeenAt ?? "2026-07-09T12:00:00.000Z",
          acknowledgedAt: null,
          acknowledgedVia: null,
          resolvedAt: null,
          resolvedVia: null,
          resolutionNote: null,
        };
      },
      async acknowledgeException() {},
      async resolveException() {},
      async listUnresolvedSyncExceptions() {
        return [];
      },
      async listUnresolvedSyncExceptionsByOrderIds() {
        return [];
      },
      async getUnresolvedSyncExceptionForOrder() {
        return undefined;
      },
      async listSyncExceptionsForOrder() {
        return [];
      },
    } satisfies AsyncProviderSyncRepositoryPort;

    const repository = {
      ...basePort,
      async withTransaction<TValue>(
        work: (repository: AsyncProviderSyncRepositoryPort) => Promise<TValue>,
      ) {
        return work(basePort);
      },
    } satisfies AsyncProviderSyncRepository;

    const result = await repository.withTransaction(async (transaction) => {
      const run = await transaction.startSyncRun({
        provider: "anota_ai",
        trigger: "reconciliation",
        candidateCount: 1,
      });

      await transaction.finishSyncRun({
        syncRunId: run.id,
        status: "completed",
        importedCount: 1,
      });

      return run.id;
    });

    expect(result).toBe("run-1");
    await expect(
      createAsyncProviderSyncRepositoryPortContractView(contextlessProviderSyncPort())
        .startSyncRun({
          provider: "anota_ai",
          trigger: "webhook",
        }),
    ).resolves.toMatchObject({
      status: "running",
      trigger: "webhook",
    });
  });
});

function contextlessProviderSyncPort(): Omit<
  ProviderSyncRepository,
  "runInTransaction"
> {
  let runCount = 0;

  return {
    recordInboundEvent(event: InboundProviderEvent) {
      return {
        id: "event-1",
        provider: event.provider,
        deliveryKey: event.deliveryKey,
        eventType: event.eventType,
        externalOrderId: event.externalOrderId ?? null,
        payload: event.payload,
        receivedAt: event.receivedAt,
        processedAt: null,
        processStatus: "received" as const,
        syncRunId: null,
        errorCode: null,
        errorMessage: null,
      };
    },
    getInboundEventByDeliveryKey() {
      return undefined;
    },
    startSyncRun(input) {
      runCount += 1;

      return {
        id: `sync-run-${runCount}`,
        provider: input.provider,
        trigger: input.trigger,
        status: "running" as const,
        startedAt: input.startedAt ?? "2026-07-09T12:00:00.000Z",
        finishedAt: null,
        candidateCount: input.candidateCount ?? 0,
        importedCount: 0,
        ignoredCount: 0,
        exceptionCount: 0,
        errorCount: 0,
      };
    },
    finishSyncRun() {},
    getProviderOrder() {
      return undefined;
    },
    upsertProviderOrder() {},
    openOrRefreshException(input) {
      return {
        id: "exception-1",
        provider: input.provider,
        externalOrderId: input.externalOrderId ?? null,
        orderId: input.orderId ?? null,
        sourceEventId: input.sourceEventId ?? null,
        kind: input.kind,
        status: "open" as const,
        summary: input.summary,
        details: input.details ?? null,
        detectedAt: input.detectedAt ?? "2026-07-09T12:00:00.000Z",
        lastSeenAt: input.lastSeenAt ?? "2026-07-09T12:00:00.000Z",
        acknowledgedAt: null,
        acknowledgedVia: null,
        resolvedAt: null,
        resolvedVia: null,
        resolutionNote: null,
      };
    },
    acknowledgeException() {},
    resolveException() {},
    listUnresolvedSyncExceptions() {
      return [];
    },
    listUnresolvedSyncExceptionsByOrderIds() {
      return [];
    },
    getUnresolvedSyncExceptionForOrder() {
      return undefined;
    },
    listSyncExceptionsForOrder() {
      return [];
    },
  };
}
