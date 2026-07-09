import crypto from "node:crypto";

import type {
  OrderSyncProviderPort,
  ProductionRepository,
  ProviderSyncRepository,
  ProviderSyncService,
} from "@/src/application/ports";
import type {
  OrderAggregate,
  OrderItemModifierRecord,
} from "@/src/domain/production";
import { deriveTicketStatus } from "@/src/domain/production";
import type {
  ChangedOrderAutoApplyMode,
  ProviderName,
  ProviderOrderState,
  ProviderOrderSnapshot,
  SyncExceptionKind,
  SyncExceptionRecord,
  SyncRunResult,
  WebhookInput,
  WebhookProcessOutcome,
  WebhookProcessResult,
  ReconcileInput,
} from "@/src/domain/provider-sync";
import {
  MissingKitchenMappingError,
  splitProviderOrder,
  type SplitOrderResult,
} from "@/src/domain/split-order-service";

type ProviderSyncRepositoryBundle = ProductionRepository & ProviderSyncRepository;
const DEFAULT_RECONCILIATION_REPLAY_LIMIT = 50;

interface CreateProviderSyncServiceOptions {
  changedOrderAutoApplyMode?: ChangedOrderAutoApplyMode;
  provider: OrderSyncProviderPort;
  repository: ProviderSyncRepositoryBundle;
  now?: () => string;
}

interface CandidateContext {
  changedOrderAutoApplyMode: ChangedOrderAutoApplyMode;
  provider: ProviderName;
  sourceEventId: string | null;
  syncedAt: string;
}

interface CandidateResult {
  outcome: WebhookProcessOutcome;
  externalOrderId: string | null;
  orderId: string | null;
  exceptionId: string | null;
  exceptionKind: SyncExceptionKind | null;
  importedCount: number;
  ignoredCount: number;
  exceptionCount: number;
  resolvedExceptionCount: number;
  errorCount: number;
  technicalFailure: boolean;
}

interface RelevantChangeDiff {
  type:
    | "item_added"
    | "item_removed"
    | "menu_item_changed"
    | "name_changed"
    | "quantity_changed"
    | "item_notes_changed"
    | "order_notes_changed"
    | "modifiers_changed";
  externalItemId?: string;
  matchKey?: string;
  before?: unknown;
  after?: unknown;
}

interface SnapshotComparisonModifier {
  name: string;
  notes: string | null;
  quantity: number | null;
}

interface SnapshotComparisonItem {
  externalItemId: string;
  matchKey: string;
  routingKey: string | null;
  catalogExternalId: string | null;
  name: string;
  notes: string | null;
  quantity: number;
  modifiers: SnapshotComparisonModifier[];
}

interface SnapshotComparisonState {
  externalOrderId: string;
  notes: string | null;
  items: SnapshotComparisonItem[];
}

interface RelevantChangeResult {
  baseline: SnapshotComparisonState;
  current: SnapshotComparisonState;
  diffs: RelevantChangeDiff[];
  relevant: boolean;
}

interface ImportedOrderContext {
  aggregate: OrderAggregate;
  importedOrderId: string;
}

interface ReplayCandidate {
  externalOrderId: string;
  priorityCursor: string;
}

export class ApplyChangedExceptionError extends Error {
  constructor(
    message: string,
    readonly code:
      | "invalid_exception"
      | "missing_provider_state"
      | "missing_mapping"
      | "locally_canceled",
  ) {
    super(message);
    this.name = "ApplyChangedExceptionError";
  }
}

export function createProviderSyncService(
  options: CreateProviderSyncServiceOptions,
): ProviderSyncService {
  const now = options.now ?? (() => new Date().toISOString());
  const changedOrderAutoApplyMode =
    options.changedOrderAutoApplyMode ?? "safe_only";

  return {
    async handleWebhook(input: WebhookInput): Promise<WebhookProcessResult> {
      const normalizedInput = {
        ...input,
        externalOrderId: normalizeOptionalString(input.externalOrderId),
        receivedAt: input.receivedAt ?? now(),
      };

      try {
        const event = options.repository.recordInboundEvent({
          provider: normalizedInput.provider,
          deliveryKey: normalizedInput.deliveryKey,
          eventType: normalizedInput.eventType,
          externalOrderId: normalizedInput.externalOrderId,
          payload: normalizedInput.payload,
          receivedAt: normalizedInput.receivedAt,
        });
        return runWebhookSync({
          externalOrderId: normalizedInput.externalOrderId,
          now,
          provider: options.provider,
          providerName: normalizedInput.provider,
          receivedAt: normalizedInput.receivedAt,
          repository: options.repository,
          changedOrderAutoApplyMode,
          sourceEvent: {
            externalOrderId: event.externalOrderId,
            id: event.id,
          },
        });
      } catch (error) {
        if (isUniqueConstraintError(error)) {
          const existingEvent = options.repository.getInboundEventByDeliveryKey({
            provider: normalizedInput.provider,
            deliveryKey: normalizedInput.deliveryKey,
          });

          if (!existingEvent) {
            throw error;
          }

          if (existingEvent.processStatus === "processed") {
            const externalOrderId =
              normalizedInput.externalOrderId ?? existingEvent.externalOrderId;
            const importedOrder = externalOrderId
              ? findImportedOrderByExternalId(
                  options.repository,
                  normalizedInput.provider,
                  externalOrderId,
                )
              : null;

            return {
              runId: null,
              eventId: null,
              status: "completed",
              outcome: "duplicate_ignored",
              externalOrderId,
              orderId: importedOrder?.importedOrderId ?? null,
              exceptionId: null,
              exceptionKind: null,
            };
          }

          return runWebhookSync({
            externalOrderId:
              normalizedInput.externalOrderId ?? existingEvent.externalOrderId,
            now,
            provider: options.provider,
            providerName: normalizedInput.provider,
            receivedAt: normalizedInput.receivedAt,
            repository: options.repository,
            changedOrderAutoApplyMode,
            sourceEvent: {
              externalOrderId: existingEvent.externalOrderId,
              id: existingEvent.id,
            },
          });
        }

        throw error;
      }
    },

    async reconcileConfirmedOrders(
      input: ReconcileInput,
    ): Promise<SyncRunResult> {
      const replayExternalOrderId = normalizeOptionalString(input.externalOrderId);
      const startedAt = now();
      const trigger = replayExternalOrderId ? "replay" : "reconciliation";
      const run = options.repository.startSyncRun({
        provider: input.provider,
        trigger,
        candidateCount: replayExternalOrderId ? 1 : 0,
        startedAt,
      });

      let confirmedCandidates: ProviderOrderSnapshot[] = [];
      let importedExternalOrderIdsToReplay: string[] = [];
      let candidateCount = replayExternalOrderId ? 1 : 0;
      let processed = 0;
      let imported = 0;
      let ignored = 0;
      let openedExceptions = 0;
      let resolvedExceptions = 0;
      let errorCount = 0;
      const applyResult = (result: CandidateResult) => {
        processed += 1;
        imported += result.importedCount;
        ignored += result.ignoredCount;
        openedExceptions += result.exceptionCount;
        resolvedExceptions += result.resolvedExceptionCount;
        errorCount += result.errorCount;
      };

      try {
        if (!replayExternalOrderId) {
          confirmedCandidates = await options.provider.listConfirmedOrders({
            updatedSince: input.updatedSince,
            limit: input.limit,
          });

          importedExternalOrderIdsToReplay =
            selectImportedReplayExternalOrderIds({
              confirmedCandidates,
              input,
              repository: options.repository,
            });
          candidateCount =
            confirmedCandidates.length + importedExternalOrderIdsToReplay.length;
        }

        if (replayExternalOrderId) {
          const result = await syncSingleExternalOrder({
            context: {
              changedOrderAutoApplyMode,
              provider: input.provider,
              sourceEventId: null,
              syncedAt: now(),
            },
            externalOrderId: replayExternalOrderId,
            provider: options.provider,
            repository: options.repository,
          });

          applyResult(result);
        } else {
          for (const snapshot of confirmedCandidates) {
            const result = syncCanonicalSnapshot({
              context: {
                changedOrderAutoApplyMode,
                provider: input.provider,
                sourceEventId: null,
                syncedAt: now(),
              },
              provider: options.provider,
              repository: options.repository,
              snapshot,
            });

            applyResult(result);
          }

          for (const externalOrderId of importedExternalOrderIdsToReplay) {
            const result = await syncSingleExternalOrder({
              context: {
                changedOrderAutoApplyMode,
                provider: input.provider,
                sourceEventId: null,
                syncedAt: now(),
              },
              externalOrderId,
              provider: options.provider,
              repository: options.repository,
            });

            applyResult(result);
          }
        }
      } catch (error) {
        const finishedAt = now();

        options.repository.finishSyncRun({
          syncRunId: run.id,
          status: "failed",
          finishedAt,
          candidateCount,
          importedCount: imported,
          ignoredCount: ignored,
          exceptionCount: openedExceptions,
          errorCount: errorCount + 1,
        });

        throw error;
      }

      const status = errorCount > 0 ? "failed" : "completed";
      options.repository.finishSyncRun({
        syncRunId: run.id,
        status,
        finishedAt: now(),
        candidateCount,
        importedCount: imported,
        ignoredCount: ignored,
        exceptionCount: openedExceptions,
        errorCount,
      });

      return {
        runId: run.id,
        status,
        processed,
        imported,
        ignored,
        openedExceptions,
        resolvedExceptions,
        errorCount,
      };
    },

    async acknowledgeException(input) {
      options.repository.runInTransaction(() => {
        options.repository.acknowledgeException(input);
      });
    },

    async applyChangedException(input) {
      options.repository.runInTransaction(() => {
        applyChangedException({
          appliedAt: input.appliedAt ?? now(),
          appliedVia: input.appliedVia,
          exceptionId: input.exceptionId,
          orderId: input.orderId,
          provider: options.provider,
          repository: options.repository,
          resolutionNote: input.resolutionNote,
        });
      });
    },
  };
}

function applyChangedException({
  appliedAt,
  appliedVia,
  exceptionId,
  orderId,
  provider,
  repository,
  resolutionNote,
}: {
  appliedAt: string;
  appliedVia: string;
  exceptionId: string;
  orderId: string;
  provider: OrderSyncProviderPort;
  repository: ProviderSyncRepositoryBundle;
  resolutionNote?: string;
}) {
  const exception = repository
    .listSyncExceptionsForOrder(orderId)
    .find((candidate) => candidate.id === exceptionId);

  if (!exception || exception.status === "resolved") {
    throw new ApplyChangedExceptionError(
      `Sync exception "${exceptionId}" is not linked to order "${orderId}" or is already resolved`,
      "invalid_exception",
    );
  }

  if (exception.kind !== "changed_externally") {
    throw new ApplyChangedExceptionError(
      `Sync exception "${exceptionId}" cannot be applied`,
      "invalid_exception",
    );
  }

  const aggregate = repository.getOrderAggregate(orderId);

  if (!aggregate) {
    throw new ApplyChangedExceptionError(
      `Order "${orderId}" no longer exists locally`,
      "invalid_exception",
    );
  }

  if (aggregate.order.localCanceledAt) {
    throw new ApplyChangedExceptionError(
      `Order "${orderId}" was removed from the local workflow`,
      "locally_canceled",
    );
  }

  const externalOrderId = exception.externalOrderId ?? aggregate.order.externalId;
  const providerState = repository.getProviderOrder({
    provider: exception.provider,
    externalOrderId,
  });

  if (!providerState) {
    throw new ApplyChangedExceptionError(
      `Provider state for "${externalOrderId}" is unavailable`,
      "missing_provider_state",
    );
  }

  let nextSplitOrder: SplitOrderResult;

  try {
    nextSplitOrder = splitProviderOrder(
      normalizeSnapshotOrThrow(provider, providerState.snapshot),
      repository.listKitchenMappings(),
    );
  } catch (error) {
    if (error instanceof MissingKitchenMappingError) {
      throw new ApplyChangedExceptionError(
        error.message,
        "missing_mapping",
      );
    }

    throw error;
  }

  repository.replaceImportedOrder(
    buildAppliedSplitOrderResult({
      aggregate,
      appliedAt,
      changeDetails: exception.details,
      nextSplitOrder,
      previousProviderStatus: providerState.providerStatus,
    }),
  );
  repository.upsertProviderOrder({
    ...providerState,
    importedOrderId: orderId,
    lastAppliedAt: appliedAt,
  });
  repository.resolveException({
    provider: exception.provider,
    kind: exception.kind,
    externalOrderId: exception.externalOrderId,
    orderId,
    resolvedAt: appliedAt,
    resolvedVia: appliedVia,
    resolutionNote:
      resolutionNote ??
      "Latest provider snapshot was applied to the local production order.",
  });
}

function buildAppliedSplitOrderResult({
  aggregate,
  appliedAt,
  changeDetails,
  nextSplitOrder,
  previousProviderStatus,
}: {
  aggregate: OrderAggregate;
  appliedAt: string;
  changeDetails: unknown;
  nextSplitOrder: SplitOrderResult;
  previousProviderStatus?: string | null;
}) {
  const existingItemsByExternalId = new Map(
    aggregate.items.map((item) => [item.externalItemId, item] as const),
  );
  const existingActiveItemsByLookupKey = new Map<
    string,
    OrderAggregate["items"][number][]
  >();
  const existingTicketsByKitchenId = new Map(
    aggregate.tickets.map((ticket) => [ticket.kitchenId, ticket] as const),
  );
  const claimedExistingItemIds = new Set<string>();
  const priorReadyKitchenIds = collectPriorReadyKitchenIds(
    aggregate,
    previousProviderStatus,
  );
  const reopenedKitchenIds = collectReopenedKitchenIdsFromChangeDetails(
    changeDetails,
    aggregate,
    nextSplitOrder,
  );
  const reopeningItemIds = collectReopenedItemIdsFromChangeDetails(
    changeDetails,
    aggregate,
  );

  for (const item of aggregate.items) {
    if (item.providerRemovedAt) {
      continue;
    }

    const lookupKey = buildReconciliationItemLookupKey(item);
    const existingItems = existingActiveItemsByLookupKey.get(lookupKey);

    if (existingItems) {
      existingItems.push(item);
      continue;
    }

    existingActiveItemsByLookupKey.set(lookupKey, [item]);
  }

  const addedExternalItemIds =
    collectAddedExternalItemIdsFromChangeDetails(changeDetails);
  const removedItems = collectRemovedItemsFromChangeDetails(
    changeDetails,
    aggregate,
  );
  const previouslyRemovedItems = aggregate.items.filter(
    (item) => item.providerRemovedAt,
  );
  const nextItems = nextSplitOrder.items.map((item) => {
    const existingItem = resolveExistingItemForApply({
      claimedExistingItemIds,
      existingActiveItemsByLookupKey,
      existingItemsByExternalId,
      nextItem: item,
    });

    return {
      ...item,
      id: existingItem?.id ?? item.id,
      createdAt: existingItem?.createdAt ?? appliedAt,
      externalItemId: item.externalItemId,
      modifiers: mergeAppliedModifiers({
        existingModifiers: existingItem?.modifiers ?? [],
        nextModifiers: item.modifiers ?? [],
      }),
      providerAddedAt:
        existingItem?.providerAddedAt ??
        (addedExternalItemIds.has(item.externalItemId) ? appliedAt : null),
      providerRemovedAt: null,
      status: resolveAppliedItemStatus(existingItem?.status ?? null, {
        reopenItem:
          existingItem?.id != null && reopeningItemIds.has(existingItem.id),
      }),
      updatedAt: appliedAt,
    };
  });
  const preservedRemovedItems = [
    ...new Map(
      [...previouslyRemovedItems, ...removedItems].map((item) => [item.id, item] as const),
    ).values(),
  ]
    .filter(
      (removedItem) =>
        !nextItems.some((nextItem) => nextItem.id === removedItem.id),
    )
    .map((removedItem) => ({
      ...removedItem,
      providerRemovedAt: removedItem.providerRemovedAt ?? appliedAt,
      status: resolveAppliedItemStatus(removedItem.status, {
        reopenItem: reopeningItemIds.has(removedItem.id),
      }),
      updatedAt: appliedAt,
    }));
  const nextTickets = nextSplitOrder.tickets.map((ticket) => {
    const existingTicket = existingTicketsByKitchenId.get(ticket.kitchenId);
    const preserveProjectedReady =
      priorReadyKitchenIds.has(ticket.kitchenId) &&
      !reopenedKitchenIds.has(ticket.kitchenId);

    return {
      ...ticket,
      createdAt: existingTicket?.createdAt ?? appliedAt,
      providerReadyAt: preserveProjectedReady
        ? existingTicket?.providerReadyAt ?? appliedAt
        : null,
      startedAt:
        existingTicket?.startedAt ??
        (reopenedKitchenIds.has(ticket.kitchenId) ? appliedAt : null),
      updatedAt: appliedAt,
    };
  });
  const removedTicketKitchenIds = new Set(
    preservedRemovedItems.map((item) => item.kitchenId),
  );
  const preservedRemovedTickets = aggregate.tickets
    .filter(
      (ticket) =>
        removedTicketKitchenIds.has(ticket.kitchenId) &&
        !nextTickets.some((candidate) => candidate.id === ticket.id),
    )
    .map((ticket) => ({
      ...ticket,
      providerReadyAt:
        priorReadyKitchenIds.has(ticket.kitchenId) &&
        !reopenedKitchenIds.has(ticket.kitchenId)
          ? ticket.providerReadyAt ?? appliedAt
          : null,
      updatedAt: appliedAt,
    }));

  return {
    order: {
      ...nextSplitOrder.order,
      createdAt: aggregate.order.createdAt,
      localCanceledAt: aggregate.order.localCanceledAt,
      localCanceledByAreaId: aggregate.order.localCanceledByAreaId,
      localCanceledByRole: aggregate.order.localCanceledByRole,
      localCancellationReason: aggregate.order.localCancellationReason,
      updatedAt: appliedAt,
    },
    items: [...nextItems, ...preservedRemovedItems],
    tickets: [...nextTickets, ...preservedRemovedTickets],
  } satisfies SplitOrderResult;
}

function resolveExistingItemForApply({
  claimedExistingItemIds,
  existingActiveItemsByLookupKey,
  existingItemsByExternalId,
  nextItem,
}: {
  claimedExistingItemIds: Set<string>;
  existingActiveItemsByLookupKey: Map<
    string,
    OrderAggregate["items"][number][]
  >;
  existingItemsByExternalId: Map<string, OrderAggregate["items"][number]>;
  nextItem: SplitOrderResult["items"][number];
}) {
  const exactMatch = existingItemsByExternalId.get(nextItem.externalItemId);

  if (exactMatch && !claimedExistingItemIds.has(exactMatch.id)) {
    claimedExistingItemIds.add(exactMatch.id);
    return exactMatch;
  }

  const lookupKey = buildReconciliationItemLookupKey(nextItem);
  const logicalMatches =
    existingActiveItemsByLookupKey
      .get(lookupKey)
      ?.filter((item) => !claimedExistingItemIds.has(item.id)) ?? [];

  if (logicalMatches.length !== 1) {
    return null;
  }

  claimedExistingItemIds.add(logicalMatches[0].id);
  return logicalMatches[0];
}

function mergeAppliedModifiers({
  existingModifiers,
  nextModifiers,
}: {
  existingModifiers: OrderItemModifierRecord[];
  nextModifiers: OrderItemModifierRecord[];
}) {
  const mergedModifiers: OrderItemModifierRecord[] = [...nextModifiers].map((modifier) => ({
    ...modifier,
    status: "active" as const,
  }));
  const activeModifierKeys = new Set(
    mergedModifiers.map((modifier) => buildOperationalModifierKey(modifier)),
  );

  for (const modifier of existingModifiers) {
    const modifierKey = buildOperationalModifierKey(modifier);

    if (activeModifierKeys.has(modifierKey)) {
      continue;
    }

    mergedModifiers.push({
      ...modifier,
      status: "canceled",
    });
  }

  return mergedModifiers.sort((left, right) => {
    if (left.status !== right.status) {
      return left.status === "active" ? -1 : 1;
    }

    return left.name.localeCompare(right.name, undefined, {
      numeric: true,
      sensitivity: "base",
    });
  });
}

function buildOperationalModifierKey(
  modifier: Pick<OrderItemModifierRecord, "name" | "notes" | "quantity">,
) {
  return buildModifierSortKey({
    name: modifier.name.trim(),
    notes: normalizeNullableText(modifier.notes),
    quantity: modifier.quantity,
  });
}

function buildReconciliationItemLookupKey(
  item: Pick<
    OrderAggregate["items"][number],
    "kitchenId" | "menuItemId" | "name" | "notes"
  >,
) {
  return [
    item.kitchenId,
    item.menuItemId,
    item.name.trim().toLowerCase(),
    normalizeNullableText(item.notes) ?? "",
  ].join("::");
}

function collectPriorReadyKitchenIds(
  aggregate: OrderAggregate,
  previousProviderStatus?: string | null,
) {
  const readyKitchenIds = new Set<string>();

  for (const ticket of aggregate.tickets) {
    const kitchenItems = aggregate.items.filter(
      (item) => item.kitchenId === ticket.kitchenId,
    );
    const activeItems = kitchenItems.filter((item) => !item.providerRemovedAt);
    const localStatus = deriveTicketStatus(
      activeItems.length === 0 ? kitchenItems : activeItems,
      {
        hasStarted: Boolean(ticket.startedAt),
      },
    );
    const effectiveStatus = projectProviderStatusToLocalTicketStatus(
      localStatus,
      previousProviderStatus,
      ticket.providerReadyAt,
    );

    if (effectiveStatus === "ready") {
      readyKitchenIds.add(ticket.kitchenId);
    }
  }

  return readyKitchenIds;
}

function collectReopenedKitchenIdsFromChangeDetails(
  details: unknown,
  aggregate: OrderAggregate,
  nextSplitOrder: SplitOrderResult,
) {
  if (!isRecord(details)) {
    return new Set<string>();
  }

  const diffs = Array.isArray(details.diffs) ? details.diffs : [];
  const kitchenIds = new Set<string>();
  const nextItemsByExternalId = new Map(
    nextSplitOrder.items.map((item) => [item.externalItemId, item] as const),
  );

  for (const rawDiff of diffs) {
    if (!isRecord(rawDiff)) {
      continue;
    }

    const type = normalizeOptionalString(
      typeof rawDiff.type === "string" ? rawDiff.type : null,
    );

    if (type === "item_added") {
      const externalItemId = normalizeOptionalString(
        typeof rawDiff.externalItemId === "string"
          ? rawDiff.externalItemId
          : null,
      );

      if (!externalItemId) {
        continue;
      }

      const nextItem = nextItemsByExternalId.get(externalItemId);

      if (nextItem) {
        kitchenIds.add(nextItem.kitchenId);
      }

      continue;
    }

    if (type !== "modifiers_changed") {
      continue;
    }

    if (isRemovalOnlyModifierDiff(rawDiff.before, rawDiff.after)) {
      continue;
    }

    for (const item of resolveAggregateItemsForDiff(aggregate, rawDiff)) {
      kitchenIds.add(item.kitchenId);
    }
  }

  return kitchenIds;
}

function collectReopenedItemIdsFromChangeDetails(
  details: unknown,
  aggregate: OrderAggregate,
) {
  if (!isRecord(details)) {
    return new Set<string>();
  }

  const diffs = Array.isArray(details.diffs) ? details.diffs : [];
  const itemIds = new Set<string>();

  for (const rawDiff of diffs) {
    if (!isRecord(rawDiff)) {
      continue;
    }

    const type = normalizeOptionalString(
      typeof rawDiff.type === "string" ? rawDiff.type : null,
    );

    if (type !== "modifiers_changed") {
      continue;
    }

    if (isRemovalOnlyModifierDiff(rawDiff.before, rawDiff.after)) {
      continue;
    }

    for (const item of resolveAggregateItemsForDiff(aggregate, rawDiff)) {
      itemIds.add(item.id);
    }
  }

  return itemIds;
}

function collectAddedExternalItemIdsFromChangeDetails(details: unknown) {
  if (!isRecord(details)) {
    return new Set<string>();
  }

  const diffs = Array.isArray(details.diffs) ? details.diffs : [];
  const externalItemIds = new Set<string>();

  for (const rawDiff of diffs) {
    if (!isRecord(rawDiff)) {
      continue;
    }

    const type = normalizeOptionalString(
      typeof rawDiff.type === "string" ? rawDiff.type : null,
    );
    const externalItemId = normalizeOptionalString(
      typeof rawDiff.externalItemId === "string"
        ? rawDiff.externalItemId
        : null,
    );

    if (type === "item_added" && externalItemId) {
      externalItemIds.add(externalItemId);
    }
  }

  return externalItemIds;
}

function collectRemovedItemsFromChangeDetails(
  details: unknown,
  aggregate: OrderAggregate,
) {
  if (!isRecord(details)) {
    return [] as OrderAggregate["items"];
  }

  const diffs = Array.isArray(details.diffs) ? details.diffs : [];
  const removedItems = new Map<string, OrderAggregate["items"][number]>();

  for (const rawDiff of diffs) {
    if (!isRecord(rawDiff)) {
      continue;
    }

    const type = normalizeOptionalString(
      typeof rawDiff.type === "string" ? rawDiff.type : null,
    );

    if (type !== "item_removed") {
      continue;
    }

    for (const item of resolveAggregateItemsForDiff(aggregate, rawDiff)) {
      removedItems.set(item.id, item);
    }
  }

  return [...removedItems.values()];
}

function resolveAggregateItemsForDiff(
  aggregate: OrderAggregate,
  diff: Record<string, unknown>,
) {
  const externalItemId = normalizeOptionalString(
    typeof diff.externalItemId === "string" ? diff.externalItemId : null,
  );

  if (externalItemId) {
    const exactExternalIdMatches = aggregate.items.filter(
      (item) => item.externalItemId === externalItemId,
    );

    if (exactExternalIdMatches.length === 1) {
      return exactExternalIdMatches;
    }
  }

  const before = isRecord(diff.before) ? diff.before : null;
  const after = isRecord(diff.after) ? diff.after : null;
  const menuItemId =
    normalizeOptionalString(
      typeof before?.menuItemId === "string" ? before.menuItemId : null,
    ) ??
    normalizeOptionalString(
      typeof after?.menuItemId === "string" ? after.menuItemId : null,
    );
  const itemName =
    normalizeOptionalString(typeof before?.name === "string" ? before.name : null) ??
    normalizeOptionalString(typeof after?.name === "string" ? after.name : null);
  const itemNotes =
    normalizeOptionalString(
      typeof before?.notes === "string" ? before.notes : null,
    ) ??
    normalizeOptionalString(typeof after?.notes === "string" ? after.notes : null);

  if (!menuItemId && !itemName) {
    return [];
  }

  let matches = aggregate.items;

  if (menuItemId) {
    matches = matches.filter((item) => item.menuItemId === menuItemId);
  }

  if (itemName) {
    matches = matches.filter((item) => item.name === itemName);
  }

  if (itemNotes) {
    matches = matches.filter((item) => item.notes === itemNotes);
  }

  return matches;
}

function shouldAutoApplyRelevantChange(
  change: RelevantChangeResult,
  mode: ChangedOrderAutoApplyMode,
) {
  if (change.diffs.length === 0 || mode === "off") {
    return false;
  }

  if (mode === "all") {
    return true;
  }

  return change.diffs.every((diff) =>
    isAutoApplicableRelevantChangeDiff(diff, change.current),
  );
}

function isAutoApplicableRelevantChangeDiff(
  diff: RelevantChangeDiff,
  current: SnapshotComparisonState,
) {
  switch (diff.type) {
    case "item_removed":
      return (
        typeof diff.externalItemId === "string" &&
        !current.items.some(
          (item) => item.externalItemId === diff.externalItemId,
        )
      );
    case "modifiers_changed":
      return isRemovalOnlyModifierDiff(diff.before, diff.after);
    default:
      return false;
  }
}

function isRemovalOnlyModifierDiff(before: unknown, after: unknown) {
  const beforeModifiers = readSnapshotComparisonModifiers(before);
  const afterModifiers = readSnapshotComparisonModifiers(after);

  if (beforeModifiers.length === 0 || afterModifiers.length >= beforeModifiers.length) {
    return false;
  }

  const remainingBeforeCounts = buildModifierKeyCountMap(beforeModifiers);

  for (const modifier of afterModifiers) {
    const key = buildModifierSortKey(modifier);
    const currentCount = remainingBeforeCounts.get(key) ?? 0;

    if (currentCount <= 0) {
      return false;
    }

    remainingBeforeCounts.set(key, currentCount - 1);
  }

  return true;
}

function readSnapshotComparisonModifiers(value: unknown) {
  if (!Array.isArray(value)) {
    return [] as SnapshotComparisonModifier[];
  }

  return value.flatMap((entry) => {
    if (!isRecord(entry)) {
      return [];
    }

    const name = normalizeOptionalString(
      typeof entry.name === "string" ? entry.name : null,
    );

    if (!name) {
      return [];
    }

    return [
      {
        name,
        notes: normalizeNullableText(
          typeof entry.notes === "string" ? entry.notes : null,
        ),
        quantity: asNullableNumber(entry.quantity),
      } satisfies SnapshotComparisonModifier,
    ];
  });
}

function buildModifierKeyCountMap(modifiers: SnapshotComparisonModifier[]) {
  const counts = new Map<string, number>();

  for (const modifier of modifiers) {
    const key = buildModifierSortKey(modifier);
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }

  return counts;
}

function resolveAppliedItemStatus(
  currentStatus: OrderAggregate["items"][number]["status"] | null,
  options: {
    reopenItem: boolean;
  },
) {
  if (!currentStatus) {
    return "new" as const;
  }

  if (options.reopenItem) {
    if (currentStatus === "in_preparation") {
      return "in_preparation";
    }

    if (currentStatus === "ready") {
      return "in_preparation";
    }
  }

  return currentStatus;
}

function projectProviderStatusToLocalTicketStatus(
  localStatus: ReturnType<typeof deriveTicketStatus>,
  providerStatus: string | null | undefined,
  providerReadyAt?: string | null,
) {
  if (localStatus !== "new") {
    return localStatus;
  }

  if (providerReadyAt) {
    return "ready" as const;
  }

  if (providerStatus === "in_production") {
    return "in_preparation" as const;
  }

  if (providerStatus === "ready" || providerStatus === "finalized") {
    return "ready" as const;
  }

  return localStatus;
}

async function runWebhookSync({
  changedOrderAutoApplyMode,
  externalOrderId,
  now,
  provider,
  providerName,
  receivedAt,
  repository,
  sourceEvent,
}: {
  changedOrderAutoApplyMode: ChangedOrderAutoApplyMode;
  externalOrderId: string | null;
  now: () => string;
  provider: OrderSyncProviderPort;
  providerName: ProviderName;
  receivedAt: string;
  repository: ProviderSyncRepositoryBundle;
  sourceEvent: {
    id: string;
    externalOrderId: string | null;
  };
}): Promise<WebhookProcessResult> {
  const run = repository.startSyncRun({
    provider: providerName,
    trigger: "webhook",
    candidateCount: 1,
    startedAt: receivedAt,
    sourceEventId: sourceEvent.id,
  });

  try {
    const result = await syncSingleExternalOrder({
      context: {
        changedOrderAutoApplyMode,
        provider: providerName,
        sourceEventId: sourceEvent.id,
        syncedAt: now(),
      },
      externalOrderId: externalOrderId ?? sourceEvent.externalOrderId,
      provider,
      repository,
    });

    const status = result.technicalFailure ? "failed" : "completed";
    const finishedAt = now();

    repository.finishSyncRun({
      syncRunId: run.id,
      status,
      finishedAt,
      candidateCount: 1,
      importedCount: result.importedCount,
      ignoredCount: result.ignoredCount,
      exceptionCount: result.exceptionCount,
      errorCount: result.errorCount,
      event: {
        eventId: sourceEvent.id,
        processStatus: result.technicalFailure ? "failed" : "processed",
        processedAt: finishedAt,
        errorCode: result.technicalFailure ? "ingestion_failed" : null,
        errorMessage:
          result.technicalFailure && result.exceptionKind
            ? `Sync failed with ${result.exceptionKind}`
            : null,
      },
    });

    return {
      runId: run.id,
      eventId: sourceEvent.id,
      status,
      outcome: result.outcome,
      externalOrderId: result.externalOrderId,
      orderId: result.orderId,
      exceptionId: result.exceptionId,
      exceptionKind: result.exceptionKind,
    };
  } catch (error) {
    const finishedAt = now();

    repository.finishSyncRun({
      syncRunId: run.id,
      status: "failed",
      finishedAt,
      candidateCount: 1,
      importedCount: 0,
      ignoredCount: 0,
      exceptionCount: 0,
      errorCount: 1,
      event: {
        eventId: sourceEvent.id,
        processStatus: "failed",
        processedAt: finishedAt,
        errorCode: "sync_apply_failed",
        errorMessage: extractErrorMessage(error),
      },
    });

    throw error;
  }
}

async function syncSingleExternalOrder({
  context,
  externalOrderId,
  provider,
  repository,
}: {
  context: CandidateContext;
  externalOrderId: string | null;
  provider: OrderSyncProviderPort;
  repository: ProviderSyncRepositoryBundle;
}): Promise<CandidateResult> {
  if (!externalOrderId) {
    return repository.runInTransaction(() =>
      openIngestionFailure({
        context,
        errorCode: "missing_external_order_id",
        errorMessage:
          "Inbound provider signal is missing externalOrderId and cannot be fetched canonically",
        externalOrderId: null,
        repository,
      }),
    );
  }

  let snapshot: ProviderOrderSnapshot | null;

  try {
    snapshot = await provider.fetchOrderById(externalOrderId);
  } catch (error) {
    return repository.runInTransaction(() =>
      openIngestionFailure({
        context,
        errorCode: "canonical_fetch_failed",
        errorMessage: extractErrorMessage(error),
        externalOrderId,
        repository,
      }),
    );
  }

  if (!snapshot) {
    return repository.runInTransaction(() =>
      openIngestionFailure({
        context,
        errorCode: "provider_order_not_found",
        errorMessage: `Provider did not return a canonical snapshot for external order "${externalOrderId}"`,
        externalOrderId,
        repository,
      }),
    );
  }

  return syncCanonicalSnapshot({
    context,
    provider,
    repository,
    snapshot,
  });
}

function syncCanonicalSnapshot({
  context,
  provider,
  repository,
  snapshot,
}: {
  context: CandidateContext;
  provider: OrderSyncProviderPort;
  repository: ProviderSyncRepositoryBundle;
  snapshot: ProviderOrderSnapshot;
}): CandidateResult {
  return repository.runInTransaction(() => {
    const importedContext = findImportedOrderByExternalId(
      repository,
      snapshot.provider,
      snapshot.externalOrderId,
    );

    if (!importedContext) {
      return applyNotYetImportedSnapshot({
        context,
        provider,
        repository,
        snapshot,
      });
    }

    return applyImportedSnapshot({
      context,
      importedContext,
      provider,
      repository,
      snapshot,
    });
  });
}

function applyNotYetImportedSnapshot({
  context,
  provider,
  repository,
  snapshot,
}: {
  context: CandidateContext;
  provider: OrderSyncProviderPort;
  repository: ProviderSyncRepositoryBundle;
  snapshot: ProviderOrderSnapshot;
}): CandidateResult {
  const state = buildProviderOrderState({
    context,
    importedOrderId: null,
    snapshot,
  });
  let resolvedExceptionCount = resolveTechnicalFailureIfPresent(
    repository,
    snapshot.provider,
    snapshot.externalOrderId,
  );

  if (snapshot.lifecycle !== "confirmed_ready") {
    repository.upsertProviderOrder(state);

    return {
      outcome: "ignored",
      externalOrderId: snapshot.externalOrderId,
      orderId: null,
      exceptionId: null,
      exceptionKind: null,
      importedCount: 0,
      ignoredCount: 1,
      exceptionCount: 0,
      resolvedExceptionCount,
      errorCount: 0,
      technicalFailure: false,
    };
  }

  try {
    const normalizedOrder = normalizeSnapshotOrThrow(provider, snapshot);
    const splitResult = splitProviderOrder(
      normalizedOrder,
      repository.listKitchenMappings(),
    );
    repository.saveImportedOrder(splitResult);
    repository.upsertProviderOrder({
      ...state,
      importedOrderId: splitResult.order.id,
    });

    resolvedExceptionCount += resolveMatchingExceptionIfPresent(repository, {
      externalOrderId: snapshot.externalOrderId,
      kind: "missing_mapping",
      orderId: null,
      provider: snapshot.provider,
      resolvedVia: "sync_apply_success",
      resolutionNote: "Replay imported the order successfully after mappings were fixed.",
    });

    return {
      outcome: "imported",
      externalOrderId: snapshot.externalOrderId,
      orderId: splitResult.order.id,
      exceptionId: null,
      exceptionKind: null,
      importedCount: 1,
      ignoredCount: 0,
      exceptionCount: 0,
      resolvedExceptionCount,
      errorCount: 0,
      technicalFailure: false,
    };
  } catch (error) {
    if (!(error instanceof MissingKitchenMappingError)) {
      return openIngestionFailure({
        context,
        errorCode: "normalization_failed",
        errorMessage: extractErrorMessage(error),
        externalOrderId: snapshot.externalOrderId,
        repository,
      });
    }

    repository.upsertProviderOrder(state);

    const exception = openOrRefreshException(repository, {
      provider: snapshot.provider,
      kind: "missing_mapping",
      externalOrderId: snapshot.externalOrderId,
      sourceEventId: context.sourceEventId,
      summary: `Pedido ${snapshot.reference} bloqueado por item sem mapeamento de cozinha`,
      details: {
        providerExternalId: error.providerExternalId,
        menuItemName: error.menuItemName,
        reference: snapshot.reference,
      },
      detectedAt: context.syncedAt,
      lastSeenAt: context.syncedAt,
    });

    return {
      outcome: exception.action,
      externalOrderId: snapshot.externalOrderId,
      orderId: null,
      exceptionId: exception.record.id,
      exceptionKind: exception.record.kind,
      importedCount: 0,
      ignoredCount: 0,
      exceptionCount: 1,
      resolvedExceptionCount,
      errorCount: 0,
      technicalFailure: false,
    };
  }
}

function applyImportedSnapshot({
  context,
  importedContext,
  provider,
  repository,
  snapshot,
}: {
  context: CandidateContext;
  importedContext: ImportedOrderContext;
  provider: OrderSyncProviderPort;
  repository: ProviderSyncRepositoryBundle;
  snapshot: ProviderOrderSnapshot;
}): CandidateResult {
  const existingState = repository.getProviderOrder({
    provider: snapshot.provider,
    externalOrderId: snapshot.externalOrderId,
  });
  const state = buildProviderOrderState({
    context,
    importedOrderId: importedContext.importedOrderId,
    snapshot,
  });
  let resolvedExceptionCount = resolveTechnicalFailureIfPresent(
    repository,
    snapshot.provider,
    snapshot.externalOrderId,
  );

  if (snapshot.lifecycle !== "confirmed_ready") {
    resolvedExceptionCount += resolveMatchingExceptionIfPresent(repository, {
      externalOrderId: snapshot.externalOrderId,
      kind: "changed_externally",
      orderId: importedContext.importedOrderId,
      provider: snapshot.provider,
      resolvedVia: "snapshot_superseded",
      resolutionNote:
        "Changed externally was superseded by an external cancellation state.",
    });

    repository.upsertProviderOrder(state);

    const exception = openOrRefreshException(repository, {
      provider: snapshot.provider,
      kind: "canceled_externally",
      externalOrderId: snapshot.externalOrderId,
      orderId: importedContext.importedOrderId,
      sourceEventId: context.sourceEventId,
      summary: `Pedido ${snapshot.reference} saiu de confirmed_ready no provedor`,
      details: {
        lifecycle: snapshot.lifecycle,
        providerStatus: snapshot.providerStatus,
        providerUpdatedAt: snapshot.providerUpdatedAt,
      },
      detectedAt: context.syncedAt,
      lastSeenAt: context.syncedAt,
    });

    return {
      outcome: exception.action,
      externalOrderId: snapshot.externalOrderId,
      orderId: importedContext.importedOrderId,
      exceptionId: exception.record.id,
      exceptionKind: exception.record.kind,
      importedCount: 0,
      ignoredCount: 0,
      exceptionCount: 1,
      resolvedExceptionCount,
      errorCount: 0,
      technicalFailure: false,
    };
  }

  resolvedExceptionCount += resolveMatchingExceptionIfPresent(repository, {
    externalOrderId: snapshot.externalOrderId,
    kind: "canceled_externally",
    orderId: importedContext.importedOrderId,
    provider: snapshot.provider,
    resolvedVia: "snapshot_confirmed_ready",
    resolutionNote: "Provider snapshot returned to a production-valid confirmed state.",
  });

  const currentSnapshotHash = state.snapshotHash;

  if (existingState?.snapshotHash === currentSnapshotHash) {
    repository.upsertProviderOrder(state);

    return {
      outcome: "duplicate_ignored",
      externalOrderId: snapshot.externalOrderId,
      orderId: importedContext.importedOrderId,
      exceptionId: null,
      exceptionKind: null,
      importedCount: 0,
      ignoredCount: 1,
      exceptionCount: 0,
      resolvedExceptionCount,
      errorCount: 0,
      technicalFailure: false,
    };
  }

  const currentChangedException = findMatchingUnresolvedException(repository, {
    provider: snapshot.provider,
    kind: "changed_externally",
    externalOrderId: snapshot.externalOrderId,
    orderId: importedContext.importedOrderId,
  });
  const baseline = readComparisonStateFromException(
    currentChangedException,
    "baseline",
  ) ?? buildComparisonState(existingState?.snapshot);
  const relevantChange = classifyRelevantChange({
    baseline,
    importedOrder: importedContext.aggregate,
    snapshot,
  });
  const changedExceptionDetails = {
    baseline: relevantChange.baseline,
    current: relevantChange.current,
    diffs: relevantChange.diffs,
  };
  const metadataChanged = hasImportedOrderMetadataChange(
    importedContext.aggregate,
    snapshot,
  );

  repository.upsertProviderOrder(state);

  if (!relevantChange.relevant) {
    if (metadataChanged) {
      repository.replaceImportedOrder(
        buildAppliedSplitOrderResult({
          aggregate: importedContext.aggregate,
          appliedAt: context.syncedAt,
          changeDetails: changedExceptionDetails,
          nextSplitOrder: splitProviderOrder(
            normalizeSnapshotOrThrow(provider, snapshot),
            repository.listKitchenMappings(),
          ),
          previousProviderStatus: existingState?.providerStatus,
        }),
      );

      return {
        outcome: "applied",
        externalOrderId: snapshot.externalOrderId,
        orderId: importedContext.importedOrderId,
        exceptionId: null,
        exceptionKind: null,
        importedCount: 0,
        ignoredCount: 0,
        exceptionCount: 0,
        resolvedExceptionCount,
        errorCount: 0,
        technicalFailure: false,
      };
    }

    resolvedExceptionCount += resolveMatchingExceptionIfPresent(repository, {
      externalOrderId: snapshot.externalOrderId,
      kind: "changed_externally",
      orderId: importedContext.importedOrderId,
      provider: snapshot.provider,
      resolvedVia: "snapshot_reconciled",
      resolutionNote: "Canonical snapshot no longer diverges from the imported production order.",
    });

    return {
      outcome:
        existingState?.snapshotHash === currentSnapshotHash
          ? "duplicate_ignored"
          : "ignored",
      externalOrderId: snapshot.externalOrderId,
      orderId: importedContext.importedOrderId,
      exceptionId: null,
      exceptionKind: null,
      importedCount: 0,
      ignoredCount: 1,
      exceptionCount: 0,
      resolvedExceptionCount,
      errorCount: 0,
      technicalFailure: false,
    };
  }

  if (
    shouldAutoApplyRelevantChange(
      relevantChange,
      context.changedOrderAutoApplyMode,
    )
  ) {
    let nextSplitOrder: SplitOrderResult;

    try {
      nextSplitOrder = splitProviderOrder(
        normalizeSnapshotOrThrow(provider, snapshot),
        repository.listKitchenMappings(),
      );
    } catch (error) {
      if (!(error instanceof MissingKitchenMappingError)) {
        throw error;
      }

      const exception = openChangedExternallyException(repository, {
        context,
        details: {
          ...changedExceptionDetails,
          autoApply: {
            attempted: true,
            blockedBy: "missing_mapping",
            mode: context.changedOrderAutoApplyMode,
            menuItemName: error.menuItemName,
            providerExternalId: error.providerExternalId,
          },
        },
        importedOrderId: importedContext.importedOrderId,
        snapshot,
      });

      return {
        outcome: exception.action,
        externalOrderId: snapshot.externalOrderId,
        orderId: importedContext.importedOrderId,
        exceptionId: exception.record.id,
        exceptionKind: exception.record.kind,
        importedCount: 0,
        ignoredCount: 0,
        exceptionCount: 1,
        resolvedExceptionCount,
        errorCount: 0,
        technicalFailure: false,
      };
    }

    openChangedExternallyException(repository, {
      context,
      details: {
        ...changedExceptionDetails,
        autoApply: {
          appliedAt: context.syncedAt,
          mode: context.changedOrderAutoApplyMode,
        },
      },
      importedOrderId: importedContext.importedOrderId,
      snapshot,
    });

    repository.replaceImportedOrder(
      buildAppliedSplitOrderResult({
        aggregate: importedContext.aggregate,
        appliedAt: context.syncedAt,
        changeDetails: changedExceptionDetails,
        nextSplitOrder,
        previousProviderStatus: existingState?.providerStatus,
      }),
    );

    repository.resolveException({
      externalOrderId: snapshot.externalOrderId,
      kind: "changed_externally",
      orderId: importedContext.importedOrderId,
      provider: snapshot.provider,
      resolvedAt: context.syncedAt,
      resolvedVia: "sync_auto_apply",
      resolutionNote: describeAutoApplyResolution(
        context.changedOrderAutoApplyMode,
      ),
    });
    resolvedExceptionCount += 1;

    return {
      outcome: "applied",
      externalOrderId: snapshot.externalOrderId,
      orderId: importedContext.importedOrderId,
      exceptionId: null,
      exceptionKind: null,
      importedCount: 0,
      ignoredCount: 0,
      exceptionCount: 0,
      resolvedExceptionCount,
      errorCount: 0,
      technicalFailure: false,
    };
  }

  const exception = openChangedExternallyException(repository, {
    context,
    details: changedExceptionDetails,
    importedOrderId: importedContext.importedOrderId,
    snapshot,
  });

  return {
    outcome: exception.action,
    externalOrderId: snapshot.externalOrderId,
    orderId: importedContext.importedOrderId,
    exceptionId: exception.record.id,
    exceptionKind: exception.record.kind,
    importedCount: 0,
    ignoredCount: 0,
    exceptionCount: 1,
    resolvedExceptionCount,
    errorCount: 0,
    technicalFailure: false,
  };
}

function buildProviderOrderState({
  context,
  importedOrderId,
  snapshot,
}: {
  context: CandidateContext;
  importedOrderId: string | null;
  snapshot: ProviderOrderSnapshot;
}) {
  return {
    provider: snapshot.provider,
    externalOrderId: snapshot.externalOrderId,
    providerStatus: snapshot.providerStatus,
    lifecycle: snapshot.lifecycle,
    snapshotHash: hashSnapshot(snapshot),
    snapshot,
    lastSeenAt: snapshot.providerUpdatedAt,
    lastAppliedAt: context.syncedAt,
    importedOrderId,
  } as const;
}

function openIngestionFailure({
  context,
  errorCode,
  errorMessage,
  externalOrderId,
  repository,
}: {
  context: CandidateContext;
  errorCode: string;
  errorMessage: string;
  externalOrderId: string | null;
  repository: ProviderSyncRepositoryBundle;
}): CandidateResult {
  const importedContext = externalOrderId
    ? findImportedOrderByExternalId(
        repository,
        context.provider,
        externalOrderId,
      )
    : null;
  const exception = openOrRefreshException(repository, {
    provider: context.provider,
    kind: "ingestion_failed",
    externalOrderId,
    orderId: importedContext?.importedOrderId ?? null,
    sourceEventId: context.sourceEventId,
    summary: "Falha técnica na sincronização do pedido externo",
    details: {
      errorCode,
      errorMessage,
      stage: errorCode.includes("normalization") ? "normalize" : "fetch",
    },
    detectedAt: context.syncedAt,
    lastSeenAt: context.syncedAt,
  });

  return {
    outcome: exception.action,
    externalOrderId,
    orderId: importedContext?.importedOrderId ?? null,
    exceptionId: exception.record.id,
    exceptionKind: exception.record.kind,
    importedCount: 0,
    ignoredCount: 0,
    exceptionCount: 1,
    resolvedExceptionCount: 0,
    errorCount: 1,
    technicalFailure: true,
  };
}

function normalizeSnapshotOrThrow(
  provider: OrderSyncProviderPort,
  snapshot: ProviderOrderSnapshot,
) {
  const normalizedOrder = provider.toProductionInput(snapshot);

  if (!normalizedOrder) {
    throw new Error(
      `Provider "${provider.providerName()}" returned no production input for "${snapshot.externalOrderId}"`,
    );
  }

  return normalizedOrder;
}

function resolveTechnicalFailureIfPresent(
  repository: ProviderSyncRepositoryBundle,
  provider: ProviderName,
  externalOrderId: string,
) {
  return resolveExceptionsByExternalOrder(repository, {
    externalOrderId,
    kind: "ingestion_failed",
    provider,
    resolvedVia: "sync_apply_success",
    resolutionNote:
      "Canonical fetch, normalization, and apply completed successfully.",
  });
}

function resolveMatchingExceptionIfPresent(
  repository: ProviderSyncRepositoryBundle,
  input: {
    provider: ProviderName;
    kind: SyncExceptionKind;
    externalOrderId: string | null;
    orderId: string | null;
    resolvedVia: string;
    resolutionNote: string;
  },
) {
  const existing = findMatchingUnresolvedException(repository, {
    provider: input.provider,
    kind: input.kind,
    externalOrderId: input.externalOrderId,
    orderId: input.orderId,
  });

  if (!existing) {
    return 0;
  }

  repository.resolveException({
    provider: existing.provider,
    kind: existing.kind,
    externalOrderId: existing.externalOrderId,
    orderId: existing.orderId,
    resolvedVia: input.resolvedVia,
    resolutionNote: input.resolutionNote,
  });

  return 1;
}

function openOrRefreshException(
  repository: ProviderSyncRepositoryBundle,
  input: Parameters<ProviderSyncRepository["openOrRefreshException"]>[0],
) {
  const existing = findMatchingUnresolvedException(repository, {
    provider: input.provider,
    kind: input.kind,
    externalOrderId: normalizeOptionalString(input.externalOrderId),
    orderId: normalizeOptionalString(input.orderId),
  });
  const record = repository.openOrRefreshException(input);

  return {
    action: existing ? ("exception_refreshed" as const) : ("exception_opened" as const),
    record,
  };
}

function openChangedExternallyException(
  repository: ProviderSyncRepositoryBundle,
  {
    context,
    details,
    importedOrderId,
    snapshot,
  }: {
    context: CandidateContext;
    details: unknown;
    importedOrderId: string;
    snapshot: ProviderOrderSnapshot;
  },
) {
  return openOrRefreshException(repository, {
    provider: snapshot.provider,
    kind: "changed_externally",
    externalOrderId: snapshot.externalOrderId,
    orderId: importedOrderId,
    sourceEventId: context.sourceEventId,
    summary: `Pedido ${snapshot.reference} divergiu externamente após a importação`,
    details,
    detectedAt: context.syncedAt,
    lastSeenAt: context.syncedAt,
  });
}

function describeAutoApplyResolution(mode: ChangedOrderAutoApplyMode) {
  if (mode === "all") {
    return "Provider change auto-apply mode applied the latest provider snapshot to the local production order.";
  }

  return "Provider removals or cancellation-only changes were applied automatically to the local production order.";
}

function resolveExceptionsByExternalOrder(
  repository: ProviderSyncRepositoryBundle,
  input: {
    provider: ProviderName;
    kind: SyncExceptionKind;
    externalOrderId: string | null;
    resolvedVia: string;
    resolutionNote: string;
  },
) {
  const matches = repository.listUnresolvedSyncExceptions().filter((exception) => {
    return (
      exception.provider === input.provider &&
      exception.kind === input.kind &&
      normalizeOptionalString(exception.externalOrderId) ===
        normalizeOptionalString(input.externalOrderId)
    );
  });

  for (const exception of matches) {
    repository.resolveException({
      provider: exception.provider,
      kind: exception.kind,
      externalOrderId: exception.externalOrderId,
      orderId: exception.orderId,
      resolvedVia: input.resolvedVia,
      resolutionNote: input.resolutionNote,
    });
  }

  return matches.length;
}

function findMatchingUnresolvedException(
  repository: ProviderSyncRepositoryBundle,
  input: {
    provider: ProviderName;
    kind: SyncExceptionKind;
    externalOrderId: string | null;
    orderId: string | null;
  },
) {
  return repository.listUnresolvedSyncExceptions().find((exception) => {
    return (
      exception.provider === input.provider &&
      exception.kind === input.kind &&
      normalizeOptionalString(exception.externalOrderId) ===
        normalizeOptionalString(input.externalOrderId) &&
      normalizeOptionalString(exception.orderId) ===
        normalizeOptionalString(input.orderId)
    );
  });
}

function findImportedOrderByExternalId(
  repository: ProviderSyncRepositoryBundle,
  provider: ProviderName,
  externalOrderId: string,
): ImportedOrderContext | null {
  const existingState = repository.getProviderOrder({
    provider,
    externalOrderId,
  });

  if (existingState?.importedOrderId) {
    const aggregate = repository.getOrderAggregate(existingState.importedOrderId);

    if (aggregate) {
      return {
        aggregate,
        importedOrderId: aggregate.order.id,
      };
    }
  }

  const aggregate = repository
    .listOrderAggregates()
    .find((entry) => entry.order.externalId === externalOrderId);

  if (!aggregate) {
    return null;
  }

  return {
    aggregate,
    importedOrderId: aggregate.order.id,
  };
}

function classifyRelevantChange({
  baseline,
  importedOrder,
  snapshot,
}: {
  baseline: SnapshotComparisonState | null;
  importedOrder: OrderAggregate;
  snapshot: ProviderOrderSnapshot;
}): RelevantChangeResult {
  const current = buildComparisonState(snapshot)!;
  const expectedBaseline =
    baseline ??
    buildComparisonStateFromImportedOrder(
      importedOrder,
      snapshot.externalOrderId,
    );
  const baselineItemsByMatchKey = groupComparisonItemsByMatchKey(
    expectedBaseline.items,
  );
  const currentItemsByMatchKey = groupComparisonItemsByMatchKey(current.items);
  const diffs: RelevantChangeDiff[] = [];

  const allMatchKeys = new Set([
    ...baselineItemsByMatchKey.keys(),
    ...currentItemsByMatchKey.keys(),
  ]);

  for (const matchKey of allMatchKeys) {
    const comparison = pairComparisonItems(
      baselineItemsByMatchKey.get(matchKey) ?? [],
      currentItemsByMatchKey.get(matchKey) ?? [],
    );

    for (const { baselineItem, currentItem } of comparison.pairs) {
      if (
        baselineItem.catalogExternalId &&
        currentItem.catalogExternalId !== baselineItem.catalogExternalId
      ) {
        diffs.push({
          type: "menu_item_changed",
          externalItemId: baselineItem.externalItemId,
          matchKey,
          before: baselineItem.catalogExternalId,
          after: currentItem.catalogExternalId,
        });
      }

      if (currentItem.name !== baselineItem.name) {
        diffs.push({
          type: "name_changed",
          externalItemId: baselineItem.externalItemId,
          matchKey,
          before: baselineItem.name,
          after: currentItem.name,
        });
      }

      if (currentItem.quantity !== baselineItem.quantity) {
        diffs.push({
          type: "quantity_changed",
          externalItemId: baselineItem.externalItemId,
          matchKey,
          before: baselineItem.quantity,
          after: currentItem.quantity,
        });
      }

      if (normalizeNullableText(currentItem.notes) !== baselineItem.notes) {
        diffs.push({
          type: "item_notes_changed",
          externalItemId: baselineItem.externalItemId,
          matchKey,
          before: baselineItem.notes,
          after: normalizeNullableText(currentItem.notes),
        });
      }

      if (
        modifiersSignature(currentItem.modifiers) !==
        modifiersSignature(baselineItem.modifiers)
      ) {
        diffs.push({
          type: "modifiers_changed",
          externalItemId: baselineItem.externalItemId,
          matchKey,
          before: baselineItem.modifiers,
          after: currentItem.modifiers,
        });
      }
    }

    for (const baselineItem of comparison.removed) {
      diffs.push({
        type: "item_removed",
        externalItemId: baselineItem.externalItemId,
        matchKey,
        before: {
          menuItemId: baselineItem.routingKey,
          name: baselineItem.name,
          notes: baselineItem.notes,
          quantity: baselineItem.quantity,
        },
      });
    }

    for (const currentItem of comparison.added) {
      diffs.push({
        type: "item_added",
        externalItemId: currentItem.externalItemId,
        matchKey,
        after: {
          menuItemId: currentItem.routingKey,
          name: currentItem.name,
          notes: currentItem.notes,
          quantity: currentItem.quantity,
        },
      });
    }
  }

  if (expectedBaseline.notes !== current.notes) {
    diffs.push({
      type: "order_notes_changed",
      before: expectedBaseline.notes,
      after: current.notes,
    });
  }

  return {
    baseline: expectedBaseline,
    current,
    diffs,
    relevant: diffs.length > 0,
  };
}

function groupComparisonItemsByMatchKey(items: SnapshotComparisonItem[]) {
  const groups = new Map<string, SnapshotComparisonItem[]>();

  for (const item of items) {
    const group = groups.get(item.matchKey);

    if (group) {
      group.push(item);
      continue;
    }

    groups.set(item.matchKey, [item]);
  }

  return groups;
}

function pairComparisonItems(
  baselineItems: SnapshotComparisonItem[],
  currentItems: SnapshotComparisonItem[],
) {
  const currentPool = [...currentItems];
  const pairs: Array<{
    baselineItem: SnapshotComparisonItem;
    currentItem: SnapshotComparisonItem;
  }> = [];
  const removed: SnapshotComparisonItem[] = [];

  for (const baselineItem of baselineItems) {
    const exactExternalIdIndex = currentPool.findIndex(
      (currentItem) => currentItem.externalItemId === baselineItem.externalItemId,
    );

    if (exactExternalIdIndex >= 0) {
      pairs.push({
        baselineItem,
        currentItem: currentPool.splice(exactExternalIdIndex, 1)[0],
      });
      continue;
    }

    const matchingContentIndex = currentPool.findIndex(
      (currentItem) =>
        buildComparisonItemContentSignature(currentItem) ===
        buildComparisonItemContentSignature(baselineItem),
    );

    if (matchingContentIndex >= 0) {
      pairs.push({
        baselineItem,
        currentItem: currentPool.splice(matchingContentIndex, 1)[0],
      });
      continue;
    }

    if (currentPool.length > 0) {
      pairs.push({
        baselineItem,
        currentItem: currentPool.shift()!,
      });
      continue;
    }

    removed.push(baselineItem);
  }

  return {
    pairs,
    removed,
    added: currentPool,
  };
}

function buildComparisonItemContentSignature(item: SnapshotComparisonItem) {
  return [
    item.routingKey ?? "",
    item.catalogExternalId ?? "",
    item.name,
    item.notes ?? "",
    String(item.quantity),
    modifiersSignature(item.modifiers),
  ].join("::");
}

function buildComparisonState(
  snapshot: ProviderOrderSnapshot | undefined,
): SnapshotComparisonState | null {
  if (!snapshot) {
    return null;
  }

  return {
    externalOrderId: snapshot.externalOrderId,
    notes: normalizeNullableText(snapshot.notes),
    items: snapshot.items
      .map((item) => ({
        externalItemId: item.externalItemId,
        matchKey: buildSnapshotItemMatchKey(
          item.catalogExternalId ?? item.providerItemId ?? null,
          item.name,
        ),
        routingKey: item.catalogExternalId ?? item.providerItemId ?? null,
        catalogExternalId: item.catalogExternalId,
        name: item.name,
        notes: normalizeNullableText(item.notes),
        quantity: item.quantity,
        modifiers: [...item.modifiers]
          .map((modifier) => ({
            name: modifier.name,
            notes: normalizeNullableText(modifier.notes),
            quantity:
              typeof modifier.quantity === "number" ? modifier.quantity : null,
          }))
          .sort((left, right) =>
            buildModifierSortKey(left).localeCompare(buildModifierSortKey(right)),
          ),
      }))
      .sort((left, right) => left.externalItemId.localeCompare(right.externalItemId)),
  };
}

function buildComparisonStateFromImportedOrder(
  importedOrder: OrderAggregate,
  externalOrderId: string,
): SnapshotComparisonState {
  return {
    externalOrderId,
    notes: null,
    items: importedOrder.items
      .map((item) => ({
        externalItemId: item.externalItemId,
        matchKey: buildSnapshotItemMatchKey(item.menuItemId, item.name),
        routingKey: item.menuItemId,
        catalogExternalId: null,
        name: item.name,
        notes: item.notes,
        quantity: item.quantity,
        modifiers: [...(item.modifiers ?? [])]
          .filter((modifier) => modifier.status !== "canceled")
          .map((modifier) => ({
            name: modifier.name,
            notes: normalizeNullableText(modifier.notes),
            quantity: modifier.quantity,
          }))
          .sort((left, right) =>
            buildModifierSortKey(left).localeCompare(buildModifierSortKey(right)),
          ),
      }))
      .sort((left, right) => left.externalItemId.localeCompare(right.externalItemId)),
  };
}

function readComparisonStateFromException(
  exception: SyncExceptionRecord | undefined,
  field: "baseline" | "current",
) {
  if (!exception || !isRecord(exception.details)) {
    return null;
  }

  const value = exception.details[field];

  return isSnapshotComparisonState(value) ? value : null;
}

function isSnapshotComparisonState(
  value: unknown,
): value is SnapshotComparisonState {
  return (
    isRecord(value) &&
    typeof value.externalOrderId === "string" &&
    Array.isArray(value.items)
  );
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function hasImportedOrderMetadataChange(
  importedOrder: OrderAggregate,
  snapshot: ProviderOrderSnapshot,
) {
  return (
    normalizeReferenceValue(importedOrder.order.reference) !==
      normalizeReferenceValue(snapshot.reference) ||
    normalizeNullableText(importedOrder.order.customerName) !==
      normalizeNullableText(snapshot.customerName) ||
    normalizeNullableText(importedOrder.order.waiterName) !==
      normalizeNullableText(snapshot.waiterName) ||
    normalizeNullableText(importedOrder.order.source) !==
      normalizeNullableText(snapshot.channel)
  );
}

function hashSnapshot(snapshot: ProviderOrderSnapshot) {
  return crypto
    .createHash("sha256")
    .update(
      JSON.stringify({
        channel: normalizeNullableText(snapshot.channel),
        comparison: buildComparisonState(snapshot),
        customerName: normalizeNullableText(snapshot.customerName),
        reference: normalizeReferenceValue(snapshot.reference),
        waiterName: normalizeNullableText(snapshot.waiterName),
      }),
    )
    .digest("hex");
}

function modifiersSignature(
  modifiers: SnapshotComparisonModifier[] | undefined,
) {
  if (!modifiers || modifiers.length === 0) {
    return "";
  }

  return modifiers
    .map((modifier) => buildModifierSortKey(modifier))
    .sort((left, right) => left.localeCompare(right))
    .join("|");
}

function buildModifierSortKey(modifier: SnapshotComparisonModifier) {
  return `${modifier.name}::${modifier.quantity ?? ""}::${modifier.notes ?? ""}`;
}

function buildSnapshotItemMatchKey(
  routingKey: string | null,
  name: string,
) {
  if (routingKey) {
    return `route:${routingKey}`;
  }

  return `name:${name.trim().toLowerCase()}`;
}

function normalizeReferenceValue(value: string | null | undefined) {
  return typeof value === "string" ? value.trim() : "";
}

function selectImportedReplayExternalOrderIds({
  confirmedCandidates,
  input,
  repository,
}: {
  confirmedCandidates: ProviderOrderSnapshot[];
  input: ReconcileInput;
  repository: ProviderSyncRepositoryBundle;
}) {
  const replayBudget = resolveReplayBudget({
    confirmedCandidateCount: confirmedCandidates.length,
    limit: input.limit,
  });

  if (replayBudget === 0) {
    return [];
  }

  const confirmedExternalOrderIds = new Set(
    confirmedCandidates.map((snapshot) => snapshot.externalOrderId),
  );
  const updatedSinceMs = parseTimestampMs(input.updatedSince);
  const compareReplayCandidates =
    updatedSinceMs === null
      ? compareReplayCandidatesAsc
      : compareReplayCandidatesDesc;

  return [...new Set(repository.listImportedExternalOrderIds())]
    .filter((externalOrderId) => !confirmedExternalOrderIds.has(externalOrderId))
    .map((externalOrderId) => {
      const state = repository.getProviderOrder({
        provider: input.provider,
        externalOrderId,
      });

      if (!state) {
        return null;
      }

      const replayFilterCursor = selectReplayFilterCursor(state);
      const replayFilterCursorMs = parseTimestampMs(replayFilterCursor);

      if (
        updatedSinceMs !== null &&
        replayFilterCursorMs !== null &&
        replayFilterCursorMs < updatedSinceMs
      ) {
        return null;
      }

      return {
        externalOrderId,
        priorityCursor: selectReplayPriorityCursor({
          hasUpdatedSince: updatedSinceMs !== null,
          state,
        }),
      } satisfies ReplayCandidate;
    })
    .filter((candidate): candidate is ReplayCandidate => candidate !== null)
    .sort(compareReplayCandidates)
    .slice(0, replayBudget)
    .map((candidate) => candidate.externalOrderId);
}

function resolveReplayBudget({
  confirmedCandidateCount,
  limit,
}: {
  confirmedCandidateCount: number;
  limit: number | undefined;
}) {
  if (typeof limit === "number") {
    return Math.max(limit - confirmedCandidateCount, 0);
  }

  return DEFAULT_RECONCILIATION_REPLAY_LIMIT;
}

function selectReplayFilterCursor(state: ProviderOrderState) {
  return state.lastSeenAt;
}

function selectReplayPriorityCursor({
  hasUpdatedSince,
  state,
}: {
  hasUpdatedSince: boolean;
  state: ProviderOrderState;
}) {
  return hasUpdatedSince ? state.lastSeenAt : state.lastAppliedAt ?? state.lastSeenAt;
}

function compareReplayCandidatesAsc(
  left: ReplayCandidate,
  right: ReplayCandidate,
) {
  const leftTimestamp = parseTimestampMs(left.priorityCursor) ?? 0;
  const rightTimestamp = parseTimestampMs(right.priorityCursor) ?? 0;

  if (leftTimestamp === rightTimestamp) {
    return left.externalOrderId.localeCompare(right.externalOrderId);
  }

  return leftTimestamp - rightTimestamp;
}

function compareReplayCandidatesDesc(
  left: ReplayCandidate,
  right: ReplayCandidate,
) {
  const leftTimestamp = parseTimestampMs(left.priorityCursor) ?? 0;
  const rightTimestamp = parseTimestampMs(right.priorityCursor) ?? 0;

  if (leftTimestamp === rightTimestamp) {
    return left.externalOrderId.localeCompare(right.externalOrderId);
  }

  return rightTimestamp - leftTimestamp;
}

function parseTimestampMs(value: string | null | undefined) {
  if (!value) {
    return null;
  }

  const parsedValue = Date.parse(value);

  return Number.isNaN(parsedValue) ? null : parsedValue;
}

function normalizeOptionalString(value: string | null | undefined) {
  if (typeof value !== "string") {
    return null;
  }

  const normalizedValue = value.trim();

  return normalizedValue.length > 0 ? normalizedValue : null;
}

function normalizeNullableText(value: string | null | undefined) {
  const normalizedValue = normalizeOptionalString(value);

  return normalizedValue ?? null;
}

function asNullableNumber(value: unknown) {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function extractErrorMessage(error: unknown) {
  return error instanceof Error ? error.message : String(error);
}

function isUniqueConstraintError(error: unknown) {
  return (
    error instanceof Error && /unique|constraint/i.test(error.message)
  );
}
