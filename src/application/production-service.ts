import type {
  OperationalOrderViewRecord,
  ProductionRepository,
  ProviderSyncRepository,
} from "@/src/application/ports";
import {
  deriveOrderStatus,
  deriveTicketStatus,
  type ItemStatus,
  isLocallyCanceledOrder,
  type KitchenId,
  type OrderItemModifierRecord,
  type OrderAggregate,
  type OrderStatus,
  ORDER_STATUS_LABELS,
  resolveKitchenReference,
  type TicketStatus,
  TICKET_STATUS_LABELS,
} from "@/src/domain/production";
import { type AccessRole, type AreaId } from "@/src/domain/area-access";
import type {
  ProviderOrderState,
  SyncExceptionKind,
  SyncExceptionRecord,
  SyncExceptionStatus,
} from "@/src/domain/provider-sync";
import {
  getOperationalDayKey,
  getOperationalDayStartIso,
} from "@/src/lib/operational-time";

type ProductionReadRepository = ProductionRepository &
  Pick<
    ProviderSyncRepository,
    | "getProviderOrder"
    | "getUnresolvedSyncExceptionForOrder"
    | "listSyncExceptionsForOrder"
    | "listUnresolvedSyncExceptions"
    | "listUnresolvedSyncExceptionsByOrderIds"
  >;

export interface SyncExceptionPresentation {
  id: string;
  kind: SyncExceptionKind;
  status: SyncExceptionStatus;
  label: string;
  statusLabel: string;
  summary: string;
  detail: string | null;
  orderId: string | null;
  externalOrderId: string | null;
  detectedAt: string;
  lastSeenAt: string;
  acknowledgedAt: string | null;
  acknowledgedVia: string | null;
  resolvedAt: string | null;
  resolvedVia: string | null;
  resolutionNote: string | null;
}

export interface SyncTrailEntry {
  id: string;
  exceptionId: string;
  event: "detected" | "acknowledged" | "resolved";
  label: string;
  summary: string;
  detail: string | null;
  occurredAt: string;
  actor: string | null;
}

export interface LocalCancellationPresentation {
  actor: string;
  canceledAt: string;
  detail: string;
  label: string;
  reason: string;
  role: Extract<AccessRole, "manager" | "admin">;
  sourceAreaId: AreaId;
}

export interface SyncAlert {
  id: string;
  kind: SyncExceptionKind;
  label: string;
  statusLabel: string;
  summary: string;
  detail: string | null;
  status: SyncExceptionStatus;
  orderId: string | null;
  externalOrderId: string | null;
  reference: string;
  customerName: string | null;
  waiterName: string | null;
  focusKitchenId: KitchenId | null;
  detectedAt: string;
  lastSeenAt: string;
}

export interface ExternalItemStatusPresentation {
  kind: "canceled" | "changed";
  label: string;
  detail: string | null;
}

export interface OrderItemPresentation {
  id: string;
  name: string;
  quantity: number;
  notes: string | null;
  observation?: string | null;
  modifiers?: OrderItemModifierPresentation[];
  status: ItemStatus;
  externalStatus: ExternalItemStatusPresentation | null;
}

export interface OrderItemModifierPresentation {
  name: string;
  quantity: number | null;
  notes: string | null;
  status: OrderItemModifierRecord["status"];
}

const SYNC_EXCEPTION_LABELS: Record<SyncExceptionKind, string> = {
  missing_mapping: "Item sem mapeamento",
  changed_externally: "Mudança externa",
  canceled_externally: "Cancelado no provedor",
  ingestion_failed: "Falha de sincronização",
};

const SYNC_EXCEPTION_STATUS_LABELS: Record<
  Exclude<SyncExceptionStatus, "acknowledged">,
  string
> = {
  open: "Ação pendente",
  resolved: "Resolvida",
};

const SYNC_DIFF_LABELS: Record<string, string> = {
  item_added: "item incluído",
  item_removed: "item removido",
  menu_item_changed: "item trocado",
  name_changed: "nome alterado",
  quantity_changed: "quantidade alterada",
  item_notes_changed: "observação do item alterada",
  order_notes_changed: "observação do pedido alterada",
  modifiers_changed: "modificadores alterados",
};

const PROVIDER_STATE_LABELS: Record<string, string> = {
  canceled: "cancelado",
  cancellation_requested: "cancelamento solicitado",
  confirmed: "confirmado",
  confirmed_ready: "confirmado para produção",
  denied: "negado",
  finalized: "finalizado",
  in_production: "em produção",
  pending_confirmation: "aguardando confirmação",
  ready: "pronto",
  under_review: "em análise",
};

export interface BoardTicketCard {
  orderId: string;
  ticketId: string;
  kitchenId: KitchenId;
  kitchenName: string;
  reference: string;
  customerName: string | null;
  waiterName: string | null;
  ticketStatus: keyof typeof TICKET_STATUS_LABELS;
  ticketStatusLabel: string;
  orderStatus: keyof typeof ORDER_STATUS_LABELS;
  orderStatusLabel: string;
  ageLabel: string;
  currentItems: OrderItemPresentation[];
  otherKitchenStatus: string | null;
  otherKitchenName: string | null;
  localCancellation: LocalCancellationPresentation | null;
  hasOpenSyncException: boolean;
  syncExceptionId: string | null;
  syncExceptionKind: SyncExceptionKind | null;
  syncExceptionLabel: string | null;
  syncExceptionStatus: SyncExceptionStatus | null;
  syncExceptionStatusLabel: string | null;
}

export interface BoardKitchenColumn {
  status: "new" | "in_preparation" | "ready" | "canceled";
  label: string;
  tickets: BoardTicketCard[];
}

export interface BoardKitchenData {
  id: KitchenId;
  name: string;
  description: string;
  columns: BoardKitchenColumn[];
}

export interface SalonSummaryOrder {
  orderId: string;
  reference: string;
  customerName: string | null;
  waiterName: string | null;
  orderStatus: string;
  hasOpenSyncException: boolean;
  syncExceptionLabel: string | null;
  syncException: SyncExceptionPresentation | null;
  ticketBreakdown: Array<{
    kitchenName: string;
    statusLabel: string;
  }>;
}

export interface DashboardMetrics {
  activeOrders: number;
  partiallyReadyOrders: number;
  readyToServeOrders: number;
}

export interface DashboardData {
  kitchens: BoardKitchenData[];
  openSyncExceptions: number;
  syncAlerts: SyncAlert[];
  salonSummary: SalonSummaryOrder[];
  metrics: DashboardMetrics;
  generatedAt: string;
}

export interface SalonData {
  summary: SalonSummaryOrder[];
  metrics: DashboardMetrics;
  openSyncExceptions: number;
  generatedAt: string;
}

export interface OrderDetailData {
  orderId: string;
  externalOrderId: string | null;
  reference: string;
  customerName: string | null;
  waiterName: string | null;
  focusKitchenId: KitchenId;
  focusKitchenName: string;
  focusTicketStatus: TicketStatus;
  focusKitchenStatus: string;
  orderStatusKey: OrderStatus;
  orderStatus: string;
  focusItems: OrderItemPresentation[];
  otherKitchens: Array<{
    id: KitchenId;
    name: string;
    statusKey: TicketStatus;
    status: string;
    items: OrderItemPresentation[];
  }>;
  otherKitchen: {
    id: KitchenId;
    name: string;
    statusKey: TicketStatus;
    status: string;
    items: OrderItemPresentation[];
  } | null;
  localCancellation: LocalCancellationPresentation | null;
  syncException: SyncExceptionPresentation | null;
  syncTrail: SyncTrailEntry[];
}

interface OperationalOrderViewPayload {
  boardCards: BoardTicketCard[];
  salonSummary: SalonSummaryOrder;
}

function formatAgeLabel(createdAt: string) {
  const diffInMinutes = Math.max(
    0,
    Math.round((Date.now() - new Date(createdAt).getTime()) / 60_000),
  );

  if (diffInMinutes < 1) {
    return "agora";
  }

  return `${diffInMinutes} min`;
}

function hasSyncReadSupport(
  repository: ProductionRepository,
): repository is ProductionReadRepository {
  return (
    "getProviderOrder" in repository &&
    "listUnresolvedSyncExceptions" in repository &&
    "listUnresolvedSyncExceptionsByOrderIds" in repository &&
    "getUnresolvedSyncExceptionForOrder" in repository &&
    "listSyncExceptionsForOrder" in repository
  );
}

function hasOperationalOrderViewsSupport(
  repository: ProductionRepository,
): repository is ProductionRepository & {
  listOperationalOrderViews(): OperationalOrderViewRecord[];
} {
  return "listOperationalOrderViews" in repository;
}

interface ProductionReadContext {
  repository: ProductionRepository;
  kitchens: ReturnType<ProductionRepository["listKitchens"]>;
  kitchenById: Map<KitchenId, ProductionReadContext["kitchens"][number]>;
  aggregates: OrderAggregate[];
  syncRepository: ProductionReadRepository | null;
  unresolvedExceptions: SyncExceptionRecord[];
  aggregateByOrderId: Map<string, OrderAggregate>;
  aggregateByExternalOrderId: Map<string, OrderAggregate>;
  latestExceptionByOrderId: Map<string, SyncExceptionRecord>;
  providerStateByOrderId: Map<string, ProviderOrderState>;
  readSnapshotByOrderId: Map<string, AggregateReadSnapshot>;
}

type ProductionReadScope = "all" | "operational";

interface AggregateReadSnapshot {
  aggregate: OrderAggregate;
  itemStatuses: Map<string, ExternalItemStatusPresentation>;
  itemsByKitchenId: Map<KitchenId, OrderAggregate["items"]>;
  localCancellation: LocalCancellationPresentation | null;
  orderStatus: OrderStatus;
  providerState: ProviderOrderState | undefined;
  syncException: SyncExceptionRecord | undefined;
  syncPresentation: SyncExceptionPresentation | null;
  ticketByKitchenId: Map<KitchenId, OrderAggregate["tickets"][number]>;
  ticketStatusesByKitchenId: Map<KitchenId, TicketStatus>;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return null;
  }

  return value as Record<string, unknown>;
}

function asString(value: unknown) {
  return typeof value === "string" && value.trim().length > 0
    ? value.trim()
    : null;
}

function asNumber(value: unknown) {
  if (typeof value === "number" && Number.isFinite(value)) {
    return value;
  }

  if (typeof value === "string") {
    const parsed = Number(value);

    return Number.isFinite(parsed) ? parsed : null;
  }

  return null;
}

function normalizeSyncSummary(value: string) {
  return translateProviderStateCodes(
    value.replace(/^Pedido\s+Pedido\s+/i, "Pedido "),
  );
}

function humanizeProviderState(value: string) {
  const normalized = value.trim().toLowerCase();

  return (
    PROVIDER_STATE_LABELS[normalized] ??
    normalized.replace(/[_-]+/g, " ")
  );
}

function translateProviderStateCodes(value: string) {
  return [...Object.entries(PROVIDER_STATE_LABELS)]
    .sort((left, right) => right[0].length - left[0].length)
    .reduce(
    (nextValue, [code, label]) =>
      nextValue.replace(new RegExp(code, "gi"), label),
    value,
  );
}

function describeChangedDiffs(details: unknown) {
  const record = asRecord(details);
  const diffValues = Array.isArray(record?.diffs) ? record.diffs : [];
  const labels = diffValues
    .map((diff) => asRecord(diff))
    .map((diff) => (diff ? asString(diff.type) : null))
    .filter((type): type is string => type !== null)
    .map((type) => SYNC_DIFF_LABELS[type] ?? type)
    .filter((label, index, values) => values.indexOf(label) === index);

  if (labels.length === 0) {
    return null;
  }

  if (labels.length === 1) {
    return `Alteração detectada: ${labels[0]}.`;
  }

  const preview = labels.slice(0, 3).join(", ");

  return `Alterações detectadas: ${preview}${
    labels.length > 3 ? ` e mais ${labels.length - 3}` : ""
  }.`;
}

function describeSyncExceptionDetail(exception: SyncExceptionRecord) {
  const details = asRecord(exception.details);

  switch (exception.kind) {
    case "missing_mapping": {
      const menuItemName = asString(details?.menuItemName);
      const menuItemId = asString(details?.menuItemId);

      if (menuItemName || menuItemId) {
        return `Item sem cozinha mapeada: ${menuItemName ?? menuItemId}.`;
      }

      return "O pedido ficou fora da produção por falta de roteamento local.";
    }
    case "changed_externally":
      return (
        describeChangedDiffs(exception.details) ??
        "O provedor informou uma mudança operacional após a importação."
      );
    case "canceled_externally": {
      const providerStatus = asString(details?.providerStatus);
      const lifecycle = asString(details?.lifecycle);

      if (providerStatus || lifecycle) {
        return `Estado atual no provedor: ${
          humanizeProviderState(providerStatus ?? lifecycle ?? "")
        }.`;
      }

      return "O pedido saiu do estado válido para produção no provedor.";
    }
    case "ingestion_failed": {
      const stage = asString(details?.stage);

      if (stage) {
        return `Falha técnica durante a etapa de ${stage}.`;
      }

      return "A sincronização técnica falhou antes de consolidar o pedido.";
    }
    default:
      return null;
  }
}

function humanizeExceptionActor(value: string | null) {
  switch (value) {
    case "salon_ui":
      return "Salão";
    case "manager_ui":
      return "Gerência";
    case "admin_ui":
      return "Administração";
    case "manager_apply":
      return "Gerência";
    case "admin_apply":
      return "Administração";
    case "sync_apply_success":
      return "Replay aplicado";
    case "sync_auto_apply":
      return "Aplicação automática";
    case "snapshot_reconciled":
      return "Reconciliação";
    case "snapshot_confirmed_ready":
      return "Confirmação restaurada";
    case "snapshot_superseded":
      return "Estado substituído";
    default:
      return value;
  }
}

function getAcknowledgedStatusLabel(acknowledgedVia: string | null) {
  switch (acknowledgedVia) {
    case "salon_ui":
      return "Salão ciente";
    case "manager_ui":
    case "admin_ui":
      return "Gestão ciente";
    default:
      return "Ciente";
  }
}

function humanizeAccessRole(
  role: Extract<AccessRole, "manager" | "admin">,
) {
  return role === "admin" ? "Administração" : "Gerência";
}

function humanizeAreaId(
  areaId: AreaId,
  kitchens: Array<{ id: string; name: string; slug?: string }>,
) {
  if (areaId === "salon") {
    return "Salão";
  }

  return resolveKitchenReference(kitchens, areaId)?.name ?? areaId;
}

function toLocalCancellationPresentation(
  order: Pick<
    OrderAggregate["order"],
    | "localCanceledAt"
    | "localCanceledByAreaId"
    | "localCanceledByRole"
    | "localCancellationReason"
  >,
  kitchens: Array<{ id: string; name: string }>,
): LocalCancellationPresentation | null {
  if (
    !order.localCanceledAt ||
    !order.localCanceledByAreaId ||
    !order.localCanceledByRole ||
    (order.localCanceledByRole !== "manager" &&
      order.localCanceledByRole !== "admin")
  ) {
    return null;
  }

  const actor = `${humanizeAccessRole(order.localCanceledByRole)} • ${humanizeAreaId(
    order.localCanceledByAreaId,
    kitchens,
  )}`;
  const reason = order.localCancellationReason ?? "Sem motivo informado.";

  return {
    actor,
    canceledAt: order.localCanceledAt,
    detail: `${actor} retirou este pedido do fluxo operacional.`,
    label: "Retirado do fluxo",
    reason,
    role: order.localCanceledByRole,
    sourceAreaId: order.localCanceledByAreaId,
  };
}

function toSyncExceptionPresentation(
  exception: SyncExceptionRecord,
): SyncExceptionPresentation {
  return {
    id: exception.id,
    kind: exception.kind,
    status: exception.status,
    label: SYNC_EXCEPTION_LABELS[exception.kind],
    statusLabel:
      exception.status === "acknowledged"
        ? getAcknowledgedStatusLabel(exception.acknowledgedVia)
        : SYNC_EXCEPTION_STATUS_LABELS[exception.status],
    summary: normalizeSyncSummary(exception.summary),
    detail: describeSyncExceptionDetail(exception),
    orderId: exception.orderId,
    externalOrderId: exception.externalOrderId,
    detectedAt: exception.detectedAt,
    lastSeenAt: exception.lastSeenAt,
    acknowledgedAt: exception.acknowledgedAt,
    acknowledgedVia: exception.acknowledgedVia,
    resolvedAt: exception.resolvedAt,
    resolvedVia: exception.resolvedVia,
    resolutionNote: exception.resolutionNote,
  };
}

function buildSyncTrail(exceptions: SyncExceptionRecord[]) {
  return exceptions
    .flatMap<SyncTrailEntry>((exception) => {
      const presentation = toSyncExceptionPresentation(exception);
      const entries: SyncTrailEntry[] = [
        {
          id: `${exception.id}:detected`,
          exceptionId: exception.id,
          event: "detected",
          label: presentation.label,
          summary: presentation.summary,
          detail: presentation.detail,
          occurredAt: exception.detectedAt,
          actor: "Integração externa",
        },
      ];

      if (exception.acknowledgedAt) {
        entries.push({
          id: `${exception.id}:acknowledged`,
          exceptionId: exception.id,
          event: "acknowledged",
          label: getAcknowledgedStatusLabel(exception.acknowledgedVia),
          summary:
            exception.resolutionNote ??
            "A exceção segue visível até replay ou reconciliação.",
          detail: null,
          occurredAt: exception.acknowledgedAt,
          actor: humanizeExceptionActor(exception.acknowledgedVia),
        });
      }

      if (exception.resolvedAt) {
        entries.push({
          id: `${exception.id}:resolved`,
          exceptionId: exception.id,
          event: "resolved",
          label: "Exceção resolvida",
          summary:
            exception.resolutionNote ??
            "A divergência deixou de exigir atenção operacional.",
          detail: null,
          occurredAt: exception.resolvedAt,
          actor: humanizeExceptionActor(exception.resolvedVia),
        });
      }

      return entries;
    })
    .sort((left, right) => right.occurredAt.localeCompare(left.occurredAt));
}

function selectItemStatusSyncException(
  currentException: SyncExceptionRecord | undefined,
  history: SyncExceptionRecord[],
) {
  if (
    currentException?.kind === "changed_externally" ||
    currentException?.kind === "canceled_externally"
  ) {
    return currentException;
  }

  return history.find(
    (exception) =>
      exception.kind === "changed_externally" &&
      exception.status === "resolved",
  );
}

function buildItemExternalStatuses(
  exception: SyncExceptionRecord | undefined,
  aggregate: OrderAggregate,
) {
  const statuses = new Map<string, ExternalItemStatusPresentation>();

  for (const item of aggregate.items) {
    if (item.providerRemovedAt) {
      statuses.set(item.id, {
        kind: "canceled",
        label: "Cancelado",
        detail: "Item removido do pedido no provedor.",
      });
      continue;
    }

    if (item.providerAddedAt) {
      statuses.set(item.id, {
        kind: "changed",
        label: "Adicionado depois",
        detail: "Item incluído no pedido no provedor após a importação.",
      });
    }
  }

  if (!exception) {
    return statuses;
  }

  if (exception.kind === "canceled_externally") {
    for (const item of aggregate.items) {
      statuses.set(item.id, {
        kind: "canceled",
        label: "Cancelado",
        detail: "Pedido cancelado no provedor.",
      });
    }

    return statuses;
  }

  if (exception.kind !== "changed_externally") {
    return statuses;
  }

  const details = asRecord(exception.details);
  const diffs = Array.isArray(details?.diffs) ? details.diffs : [];

  for (const rawDiff of diffs) {
    const diff = asRecord(rawDiff);

    if (!diff) {
      continue;
    }

    const type = asString(diff?.type);
    const matchingItems = resolveAggregateItemsForDiff(aggregate, diff);

    if (!type || matchingItems.length === 0) {
      continue;
    }

    const nextStatus = toExternalItemStatusPresentation(type, diff);

    if (!nextStatus) {
      continue;
    }

    for (const item of matchingItems) {
      const existingStatus = statuses.get(item.id);

      if (existingStatus?.kind === "canceled" && nextStatus.kind !== "canceled") {
        continue;
      }

      statuses.set(item.id, nextStatus);
    }
  }

  return statuses;
}

function resolveAggregateItemsForDiff(
  aggregate: OrderAggregate,
  diff: Record<string, unknown>,
) {
  const externalItemId = asString(diff.externalItemId);

  if (externalItemId) {
    const exactExternalIdMatches = aggregate.items.filter(
      (item) => item.externalItemId === externalItemId,
    );

    if (exactExternalIdMatches.length === 1) {
      return exactExternalIdMatches;
    }
  }

  const before = asRecord(diff.before);
  const after = asRecord(diff.after);
  const menuItemId =
    asString(before?.menuItemId) ??
    asString(after?.menuItemId);
  const itemName =
    asString(before?.name) ??
    asString(after?.name);
  const itemNotes =
    asString(before?.notes) ??
    asString(after?.notes);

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

function toExternalItemStatusPresentation(
  type: string,
  diff: Record<string, unknown>,
): ExternalItemStatusPresentation | null {
  switch (type) {
    case "item_added":
      return {
        kind: "changed",
        label: "Adicionado depois",
        detail: "Item incluído no pedido no provedor após a importação.",
      };
    case "item_removed":
      return {
        kind: "canceled",
        label: "Cancelado",
        detail: "Item removido do pedido no provedor.",
      };
    case "quantity_changed": {
      const before = asNumber(diff.before);
      const after = asNumber(diff.after);

      if (
        before !== null &&
        after !== null &&
        after >= 0 &&
        after < before
      ) {
        return {
          kind: "changed",
          label: `Qtd. agora ${after}`,
          detail: "Quantidade reduzida no provedor.",
        };
      }

      return {
        kind: "changed",
        label: "Quantidade alterada",
        detail: "Quantidade alterada no provedor após a importação.",
      };
    }
    case "menu_item_changed":
      return {
        kind: "changed",
        label: "Item alterado",
        detail: "O item foi trocado no provedor após a importação.",
      };
    case "name_changed":
      return {
        kind: "changed",
        label: "Nome alterado",
        detail: "O nome do item mudou no provedor após a importação.",
      };
    case "item_notes_changed":
      return {
        kind: "changed",
        label: "Observação alterada",
        detail: "A observação do item foi alterada no provedor.",
      };
    case "modifiers_changed":
      return {
        kind: "changed",
        label: "Modificador alterado",
        detail: "Os modificadores do item foram alterados no provedor.",
      };
    default:
      return null;
  }
}

function isCanceledExternalStatus(
  status: ExternalItemStatusPresentation | null | undefined,
) {
  return status?.kind === "canceled";
}

function deriveOperationalTicketStatus(
  order: Pick<OrderAggregate["order"], "localCanceledAt">,
  ticket:
    | Pick<OrderAggregate["tickets"][number], "startedAt" | "providerReadyAt">
    | undefined,
  items: OrderAggregate["items"],
  itemStatuses: Map<string, ExternalItemStatusPresentation>,
  exception?: SyncExceptionRecord,
): TicketStatus {
  if (isLocallyCanceledOrder(order)) {
    return "canceled";
  }

  if (exception?.kind === "canceled_externally") {
    return "canceled";
  }

  const activeItems = items.filter(
    (item) => !isCanceledExternalStatus(itemStatuses.get(item.id)),
  );

  if (activeItems.length === 0) {
    return deriveTicketStatus(items, {
      hasStarted: Boolean(ticket?.startedAt),
    });
  }

  return deriveTicketStatus(activeItems, {
    hasStarted: Boolean(ticket?.startedAt),
  });
}

function projectProviderStatusToTicketStatus(
  localStatus: TicketStatus,
  providerStatus: string | null | undefined,
  providerReadyAt?: string | null,
) {
  if (localStatus === "canceled" || localStatus !== "new") {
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

function buildOperationalTicketStatuses(
  aggregate: OrderAggregate,
  itemStatuses: Map<string, ExternalItemStatusPresentation>,
  exception?: SyncExceptionRecord,
  providerStatus?: string | null,
) {
  return new Map(
    aggregate.tickets.map((ticket) => [
      ticket.kitchenId,
      projectProviderStatusToTicketStatus(
        deriveOperationalTicketStatus(
          aggregate.order,
          ticket,
          aggregate.items.filter((item) => item.kitchenId === ticket.kitchenId),
          itemStatuses,
          exception,
        ),
        providerStatus,
        ticket.providerReadyAt,
      ),
    ]),
  );
}

function toOrderItemPresentation(
  items: OrderAggregate["items"],
  itemStatuses: Map<string, ExternalItemStatusPresentation>,
): OrderItemPresentation[] {
  return [...items]
    .map((item) => ({
      id: item.id,
      name: item.name,
      quantity: item.quantity,
      notes: item.notes,
      observation: deriveDisplayedItemObservation(item),
      modifiers: [...(item.modifiers ?? [])],
      status: item.status,
      externalStatus: itemStatuses.get(item.id) ?? null,
    }))
    .sort((left, right) => {
      const leftPriority = left.externalStatus?.kind === "canceled" ? 1 : 0;
      const rightPriority = right.externalStatus?.kind === "canceled" ? 1 : 0;

      if (leftPriority !== rightPriority) {
        return leftPriority - rightPriority;
      }

      return left.name.localeCompare(right.name, undefined, {
        numeric: true,
      });
    });
}

function deriveDisplayedItemObservation(
  item: Pick<OrderAggregate["items"][number], "notes" | "modifiers">,
) {
  const notes = item.notes?.trim() || null;

  if (!notes) {
    return null;
  }

  if (!item.modifiers || item.modifiers.length === 0) {
    return notes;
  }

  const sanitized = notes
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => !/^adicionais?\s*:/i.test(line))
    .join("\n")
    .trim();

  return sanitized.length > 0 ? sanitized : null;
}

function compareQueuePriority(
  left: Pick<OrderAggregate["order"], "createdAt" | "reference" | "id">,
  right: Pick<OrderAggregate["order"], "createdAt" | "reference" | "id">,
) {
  const createdAtComparison = left.createdAt.localeCompare(right.createdAt);

  if (createdAtComparison !== 0) {
    return createdAtComparison;
  }

  const referenceComparison = left.reference.localeCompare(
    right.reference,
    undefined,
    { numeric: true },
  );

  if (referenceComparison !== 0) {
    return referenceComparison;
  }

  return left.id.localeCompare(right.id, undefined, { numeric: true });
}

function buildProductionReadContext(
  repository: ProductionRepository,
  scope: ProductionReadScope = "all",
): ProductionReadContext {
  const kitchens = repository.listKitchens();
  const kitchenById = new Map(
    kitchens.map((kitchen) => [kitchen.id, kitchen] as const),
  );
  const aggregates = loadScopedOrderAggregates(repository, scope)
    .slice()
    .sort((left, right) => compareQueuePriority(left.order, right.order));
  const syncRepository = hasSyncReadSupport(repository) ? repository : null;
  const orderIds = aggregates.map((aggregate) => aggregate.order.id);
  const unresolvedExceptions = syncRepository
    ? syncRepository.listUnresolvedSyncExceptions()
    : [];
  const orderExceptions = syncRepository
    ? syncRepository.listUnresolvedSyncExceptionsByOrderIds(orderIds)
    : [];
  const aggregateByOrderId = new Map(
    aggregates.map((aggregate) => [aggregate.order.id, aggregate] as const),
  );
  const aggregateByExternalOrderId = new Map(
    aggregates.map((aggregate) => [aggregate.order.externalId, aggregate] as const),
  );
  const latestExceptionByOrderId = new Map<string, SyncExceptionRecord>();

  for (const exception of orderExceptions) {
    if (!exception.orderId || latestExceptionByOrderId.has(exception.orderId)) {
      continue;
    }

    latestExceptionByOrderId.set(exception.orderId, exception);
  }

  const providerStateByOrderId = new Map<string, ProviderOrderState>();

  if (syncRepository) {
    for (const aggregate of aggregates) {
      const providerState = syncRepository.getProviderOrder({
        provider: "anota_ai",
        externalOrderId: aggregate.order.externalId,
      });

      if (providerState) {
        providerStateByOrderId.set(aggregate.order.id, providerState);
      }
    }
  }

  const readSnapshotByOrderId = new Map<string, AggregateReadSnapshot>();

  for (const aggregate of aggregates) {
    const syncException = latestExceptionByOrderId.get(aggregate.order.id);
    const providerState = providerStateByOrderId.get(aggregate.order.id);

    readSnapshotByOrderId.set(
      aggregate.order.id,
      createAggregateReadSnapshot({
        aggregate,
        kitchens,
        providerState,
        syncException,
      }),
    );
  }

  return {
    repository,
    kitchens,
    kitchenById,
    aggregates,
    syncRepository,
    unresolvedExceptions,
    aggregateByOrderId,
    aggregateByExternalOrderId,
    latestExceptionByOrderId,
    providerStateByOrderId,
    readSnapshotByOrderId,
  };
}

function loadScopedOrderAggregates(
  repository: ProductionRepository,
  scope: ProductionReadScope,
) {
  if (scope === "operational" && "listOperationalOrderAggregates" in repository) {
    return (
      repository.listOperationalOrderAggregates?.({
        operationalDayStartAt: getOperationalDayStartIso(),
      }) ?? repository.listOrderAggregates()
    );
  }

  return repository.listOrderAggregates();
}

function isTerminalOrderStatus(status: OrderStatus) {
  return status === "ready_to_serve" || status === "canceled";
}

function loadOperationalOrderViews(repository: ProductionRepository) {
  if (!hasOperationalOrderViewsSupport(repository)) {
    return null;
  }

  const operationalDayStartAt = getOperationalDayStartIso();

  return repository
    .listOperationalOrderViews()
    .filter(
      (view) =>
        view.updatedAt >= operationalDayStartAt ||
        !isTerminalOrderStatus(view.orderStatus),
    )
    .map((view) => ({
      ...view,
      payload: parseOperationalOrderViewPayload(view.payloadJson),
    }));
}

function parseOperationalOrderViewPayload(payloadJson: string) {
  return JSON.parse(payloadJson) as OperationalOrderViewPayload;
}

function createAggregateReadSnapshot({
  aggregate,
  kitchens,
  providerState,
  syncException,
}: {
  aggregate: OrderAggregate;
  kitchens: Array<{ id: string; name: string }>;
  providerState?: ProviderOrderState;
  syncException?: SyncExceptionRecord;
}) {
  const itemsByKitchenId = groupItemsByKitchenId(aggregate.items);
  const ticketByKitchenId = groupTicketsByKitchenId(aggregate.tickets);
  const syncPresentation = syncException
    ? toSyncExceptionPresentation(syncException)
    : null;
  const localCancellation = toLocalCancellationPresentation(
    aggregate.order,
    kitchens,
  );
  const itemStatuses = buildItemExternalStatuses(syncException, aggregate);
  const ticketStatusesByKitchenId = buildOperationalTicketStatuses(
    aggregate,
    itemStatuses,
    syncException,
    providerState?.providerStatus,
  );
  const orderStatus = deriveOrderStatus(
    aggregate.tickets.map((ticket) => ({
      ...ticket,
      status: ticketStatusesByKitchenId.get(ticket.kitchenId) ?? "new",
    })),
  );

  return {
    aggregate,
    itemStatuses,
    itemsByKitchenId,
    localCancellation,
    orderStatus,
    providerState,
    syncException,
    syncPresentation,
    ticketByKitchenId,
    ticketStatusesByKitchenId,
  } satisfies AggregateReadSnapshot;
}

function groupItemsByKitchenId(items: OrderAggregate["items"]) {
  const itemsByKitchenId = new Map<KitchenId, OrderAggregate["items"]>();

  for (const item of items) {
    const kitchenItems = itemsByKitchenId.get(item.kitchenId);

    if (kitchenItems) {
      kitchenItems.push(item);
      continue;
    }

    itemsByKitchenId.set(item.kitchenId, [item]);
  }

  return itemsByKitchenId;
}

function groupTicketsByKitchenId(tickets: OrderAggregate["tickets"]) {
  return new Map(
    tickets.map((ticket) => [ticket.kitchenId, ticket] as const),
  );
}

function buildSalonSummary(
  context: ProductionReadContext,
  {
    scope = "all",
    sortDirection = "ascending",
  }: {
    scope?: "all" | "current_day";
    sortDirection?: "ascending" | "descending";
  } = {},
): SalonSummaryOrder[] {
  const todayKey = scope === "current_day" ? getOperationalDayKey(new Date()) : null;
  const aggregates = context.aggregates.filter((aggregate) => {
    if (!todayKey) {
      return true;
    }

    return getOperationalDayKey(aggregate.order.createdAt) === todayKey;
  });
  const orderedAggregates =
    sortDirection === "descending" ? aggregates.slice().reverse() : aggregates;

  return orderedAggregates
    .map((aggregate) => {
      const snapshot = context.readSnapshotByOrderId.get(aggregate.order.id);
      const syncException = snapshot?.syncException;

      const ticketBreakdown = aggregate.tickets.map((ticket) => {
        const kitchen = context.kitchenById.get(ticket.kitchenId);
        const status = snapshot?.ticketStatusesByKitchenId.get(ticket.kitchenId) ?? "new";

        return {
          kitchenName: kitchen?.name ?? ticket.kitchenId,
          statusLabel: TICKET_STATUS_LABELS[status],
        };
      });

      return {
        orderId: aggregate.order.id,
        reference: aggregate.order.reference,
        customerName: aggregate.order.customerName,
        waiterName: aggregate.order.waiterName,
        orderStatus: ORDER_STATUS_LABELS[snapshot?.orderStatus ?? "new"],
        hasOpenSyncException: Boolean(syncException),
        syncExceptionLabel: syncException
          ? SYNC_EXCEPTION_LABELS[syncException.kind]
          : null,
        syncException: syncException
          ? toSyncExceptionPresentation(syncException)
          : null,
        ticketBreakdown,
      };
    });
}

function getOperationalUnresolvedExceptions(context: ProductionReadContext) {
  return context.unresolvedExceptions.filter((exception) => {
    if (!exception.orderId) {
      return true;
    }

    const aggregate = context.aggregateByOrderId.get(exception.orderId);

    if (!aggregate) {
      return false;
    }

    return !isLocallyCanceledOrder(aggregate.order);
  });
}

function getOperationalUnresolvedExceptionsForViews(
  repository: ProductionRepository,
  orderViews: Array<{ orderId: string }>,
) {
  if (!hasSyncReadSupport(repository)) {
    return [];
  }

  const visibleOrderIds = new Set(orderViews.map((view) => view.orderId));

  return repository.listUnresolvedSyncExceptions().filter((exception) => {
    if (!exception.orderId) {
      return true;
    }

    return visibleOrderIds.has(exception.orderId);
  });
}

function buildDashboardMetrics(
  salonSummary: SalonSummaryOrder[],
): DashboardMetrics {
  return {
    activeOrders: salonSummary.filter(
      (order) => order.orderStatus !== ORDER_STATUS_LABELS.canceled,
    ).length,
    partiallyReadyOrders: salonSummary.filter(
      (order) => order.orderStatus === ORDER_STATUS_LABELS.partially_ready,
    ).length,
    readyToServeOrders: salonSummary.filter(
      (order) => order.orderStatus === ORDER_STATUS_LABELS.ready_to_serve,
    ).length,
  };
}

function buildSyncAlerts(context: ProductionReadContext): SyncAlert[] {
  return getOperationalUnresolvedExceptions(context).map<SyncAlert>((exception) => {
    const presentation = toSyncExceptionPresentation(exception);
    const aggregate = exception.orderId
      ? context.aggregateByOrderId.get(exception.orderId)
      : undefined;

    return {
      id: exception.id,
      kind: presentation.kind,
      label: presentation.label,
      statusLabel: presentation.statusLabel,
      summary: presentation.summary,
      detail: presentation.detail,
      status: presentation.status,
      orderId: exception.orderId,
      externalOrderId: exception.externalOrderId,
      reference:
        aggregate?.order.reference ??
        (exception.externalOrderId
          ? `Pedido externo ${exception.externalOrderId}`
          : "Pedido externo sem vínculo"),
      customerName: aggregate?.order.customerName ?? null,
      waiterName: aggregate?.order.waiterName ?? null,
      focusKitchenId: aggregate?.tickets[0]?.kitchenId ?? null,
      detectedAt: exception.detectedAt,
      lastSeenAt: exception.lastSeenAt,
    };
  });
}

function buildSyncAlertsFromOrderViews(
  repository: ProductionRepository,
  orderViews: Array<
    OperationalOrderViewRecord & {
      payload: OperationalOrderViewPayload;
    }
  >,
  unresolvedExceptions: SyncExceptionRecord[],
) {
  const orderViewById = new Map(
    orderViews.map((view) => [view.orderId, view] as const),
  );

  return unresolvedExceptions.map<SyncAlert>((exception) => {
    const presentation = toSyncExceptionPresentation(exception);
    const orderView = exception.orderId
      ? orderViewById.get(exception.orderId)
      : undefined;

    return {
      id: exception.id,
      kind: presentation.kind,
      label: presentation.label,
      statusLabel: presentation.statusLabel,
      summary: presentation.summary,
      detail: presentation.detail,
      status: presentation.status,
      orderId: exception.orderId,
      externalOrderId: exception.externalOrderId,
      reference:
        orderView?.reference ??
        (exception.externalOrderId
          ? `Pedido externo ${exception.externalOrderId}`
          : "Pedido externo sem vínculo"),
      customerName: orderView?.customerName ?? null,
      waiterName: orderView?.waiterName ?? null,
      focusKitchenId: orderView?.primaryKitchenId ?? null,
      detectedAt: exception.detectedAt,
      lastSeenAt: exception.lastSeenAt,
    };
  });
}

export function getDashboardData(repository: ProductionRepository): DashboardData {
  const orderViews = loadOperationalOrderViews(repository);

  if (orderViews) {
    const kitchens = repository.listKitchens();
    const columnStatuses = ["new", "in_preparation", "ready", "canceled"] as const;
    const currentOperationalDayKey = getOperationalDayKey(new Date());
    const cardsByKitchenId = new Map<KitchenId, BoardTicketCard[]>();

    for (const kitchen of kitchens) {
      cardsByKitchenId.set(kitchen.id, []);
    }

    for (const view of orderViews) {
      for (const card of view.payload.boardCards) {
        cardsByKitchenId.get(card.kitchenId)?.push(card);
      }
    }

    const kitchenBoards = kitchens.map((kitchen) => {
      const cards = cardsByKitchenId.get(kitchen.id) ?? [];

      return {
        id: kitchen.id,
        name: kitchen.name,
        description: kitchen.description,
        columns: columnStatuses.map((status) => {
          const tickets = cards.filter(
            (card) =>
              card.ticketStatus === status &&
              (status !== "ready" ||
                getOperationalDayKey(
                  orderViews.find((view) => view.orderId === card.orderId)?.createdAt ??
                    "",
                ) === currentOperationalDayKey),
          );

          return {
            status,
            label: TICKET_STATUS_LABELS[status],
            tickets: status === "ready" ? tickets.slice().reverse() : tickets,
          };
        }),
      };
    });
    const salonSummary = orderViews.map((view) => view.payload.salonSummary);
    const unresolvedExceptions = getOperationalUnresolvedExceptionsForViews(
      repository,
      orderViews,
    );

    return {
      kitchens: kitchenBoards,
      openSyncExceptions: unresolvedExceptions.length,
      syncAlerts: buildSyncAlertsFromOrderViews(
        repository,
        orderViews,
        unresolvedExceptions,
      ),
      salonSummary,
      metrics: buildDashboardMetrics(salonSummary),
      generatedAt: new Date().toISOString(),
    };
  }

  const context = buildProductionReadContext(repository, "operational");
  const columnStatuses = ["new", "in_preparation", "ready", "canceled"] as const;
  const currentOperationalDayKey = getOperationalDayKey(new Date());
  const currentOperationalDayOrderIds = new Set(
    context.aggregates
      .filter(
        (aggregate) =>
          getOperationalDayKey(aggregate.order.createdAt) ===
          currentOperationalDayKey,
      )
      .map((aggregate) => aggregate.order.id),
  );
  const cardsByKitchenId = new Map<KitchenId, BoardTicketCard[]>();

  for (const kitchen of context.kitchens) {
    cardsByKitchenId.set(kitchen.id, []);
  }

  for (const aggregate of context.aggregates) {
    const snapshot = context.readSnapshotByOrderId.get(aggregate.order.id);

    if (!snapshot) {
      continue;
    }

    for (const ticket of aggregate.tickets) {
      const kitchen = context.kitchenById.get(ticket.kitchenId);

      if (!kitchen) {
        continue;
      }

      const currentItems = snapshot.itemsByKitchenId.get(ticket.kitchenId) ?? [];
      const otherTicket = aggregate.tickets.find(
        (candidate) => candidate.kitchenId !== ticket.kitchenId,
      );
      const otherKitchenStatus = otherTicket
        ? snapshot.ticketStatusesByKitchenId.get(otherTicket.kitchenId) ?? "new"
        : null;

      cardsByKitchenId.get(ticket.kitchenId)?.push({
        orderId: aggregate.order.id,
        ticketId: ticket.id,
        kitchenId: kitchen.id,
        kitchenName: kitchen.name,
        reference: aggregate.order.reference,
        customerName: aggregate.order.customerName,
        waiterName: aggregate.order.waiterName,
        ticketStatus: snapshot.ticketStatusesByKitchenId.get(ticket.kitchenId) ?? "new",
        ticketStatusLabel:
          TICKET_STATUS_LABELS[
            snapshot.ticketStatusesByKitchenId.get(ticket.kitchenId) ?? "new"
          ],
        orderStatus: snapshot.orderStatus,
        orderStatusLabel: ORDER_STATUS_LABELS[snapshot.orderStatus],
        ageLabel: formatAgeLabel(aggregate.order.createdAt),
        currentItems: toOrderItemPresentation(currentItems, snapshot.itemStatuses),
        localCancellation: snapshot.localCancellation,
        otherKitchenStatus: otherKitchenStatus
          ? TICKET_STATUS_LABELS[otherKitchenStatus]
          : null,
        otherKitchenName: otherTicket
          ? context.kitchenById.get(otherTicket.kitchenId)?.name ?? null
          : null,
        hasOpenSyncException: Boolean(snapshot.syncPresentation),
        syncExceptionId: snapshot.syncPresentation?.id ?? null,
        syncExceptionKind: snapshot.syncPresentation?.kind ?? null,
        syncExceptionLabel: snapshot.syncPresentation?.label ?? null,
        syncExceptionStatus: snapshot.syncPresentation?.status ?? null,
        syncExceptionStatusLabel: snapshot.syncPresentation?.statusLabel ?? null,
      });
    }
  }

  const kitchenBoards = context.kitchens.map((kitchen) => {
    const cards = cardsByKitchenId.get(kitchen.id) ?? [];

    return {
      id: kitchen.id,
      name: kitchen.name,
      description: kitchen.description,
      columns: columnStatuses.map((status) => {
        const tickets = cards.filter(
          (card) =>
            card.ticketStatus === status &&
            (status !== "ready" ||
              currentOperationalDayOrderIds.has(card.orderId)),
        );

        return {
          status,
          label: TICKET_STATUS_LABELS[status],
          tickets: status === "ready" ? tickets.slice().reverse() : tickets,
        };
      }),
    };
  });

  const salonSummary = buildSalonSummary(context);

  return {
    kitchens: kitchenBoards,
    openSyncExceptions: getOperationalUnresolvedExceptions(context).length,
    syncAlerts: buildSyncAlerts(context),
    salonSummary,
    metrics: buildDashboardMetrics(salonSummary),
    generatedAt: new Date().toISOString(),
  };
}

export function getSalonData(repository: ProductionRepository): SalonData {
  const orderViews = loadOperationalOrderViews(repository);

  if (orderViews) {
    const currentOperationalDayKey = getOperationalDayKey(new Date());
    const summary = orderViews
      .filter(
        (view) => getOperationalDayKey(view.createdAt) === currentOperationalDayKey,
      )
      .slice()
      .reverse()
      .map((view) => view.payload.salonSummary);
    const unresolvedExceptions = getOperationalUnresolvedExceptionsForViews(
      repository,
      orderViews,
    );

    return {
      summary,
      metrics: buildDashboardMetrics(summary),
      openSyncExceptions: unresolvedExceptions.length,
      generatedAt: new Date().toISOString(),
    };
  }

  const context = buildProductionReadContext(repository, "operational");
  const summary = buildSalonSummary(context, {
    scope: "current_day",
    sortDirection: "descending",
  });

  return {
    summary,
    metrics: buildDashboardMetrics(summary),
    openSyncExceptions: getOperationalUnresolvedExceptions(context).length,
    generatedAt: new Date().toISOString(),
  };
}

export function getOrderDetailData(
  repository: ProductionRepository,
  orderId: string,
  requestedKitchenId?: string,
): OrderDetailData | undefined {
  const aggregate = repository.getOrderAggregate(orderId);
  if (!aggregate) {
    return undefined;
  }

  const kitchens = repository.listKitchens();
  const availableKitchenIds = aggregate.tickets.map((ticket) => ticket.kitchenId);
  const resolvedRequestedKitchenId = resolveKitchenReference(
    kitchens,
    requestedKitchenId,
  )?.id;
  const focusKitchenId =
    resolvedRequestedKitchenId &&
    availableKitchenIds.includes(resolvedRequestedKitchenId)
      ? resolvedRequestedKitchenId
      : availableKitchenIds[0];

  if (!focusKitchenId) {
    return undefined;
  }

  const focusKitchen = kitchens.find((kitchen) => kitchen.id === focusKitchenId);
  const kitchenById = new Map(
    kitchens.map((kitchen) => [kitchen.id, kitchen] as const),
  );
  const itemsByKitchenId = groupItemsByKitchenId(aggregate.items);
  const ticketByKitchenId = groupTicketsByKitchenId(aggregate.tickets);
  const focusItems = itemsByKitchenId.get(focusKitchenId) ?? [];
  const otherTickets = aggregate.tickets.filter(
    (ticket) => ticket.kitchenId !== focusKitchenId,
  );
  const syncRepository = hasSyncReadSupport(repository) ? repository : null;
  const syncException = syncRepository
    ? syncRepository.getUnresolvedSyncExceptionForOrder(orderId)
    : undefined;
  const syncHistory = syncRepository
    ? syncRepository.listSyncExceptionsForOrder(orderId)
    : [];
  const itemStatusException = selectItemStatusSyncException(
    syncException,
    syncHistory,
  );
  const providerState = syncRepository
    ? syncRepository.getProviderOrder({
        provider: "anota_ai",
        externalOrderId: aggregate.order.externalId,
      })
    : undefined;
  const syncTrail = buildSyncTrail(syncHistory);
  const localCancellation = toLocalCancellationPresentation(
    aggregate.order,
    kitchens,
  );
  const itemStatuses = buildItemExternalStatuses(itemStatusException, aggregate);
  const ticketStatusesByKitchenId = buildOperationalTicketStatuses(
    aggregate,
    itemStatuses,
    syncException,
    providerState?.providerStatus,
  );
  const resolveTicketStatus = (
    ticket: OrderAggregate["tickets"][number] | undefined,
    items: OrderAggregate["items"],
  ) =>
    ticketStatusesByKitchenId.get(ticket?.kitchenId ?? "") ??
    projectProviderStatusToTicketStatus(
      deriveOperationalTicketStatus(
        aggregate.order,
        ticket,
        items,
        itemStatuses,
        syncException,
      ),
      providerState?.providerStatus,
      ticket?.providerReadyAt,
    );
  const focusStatus =
    resolveTicketStatus(
      ticketByKitchenId.get(focusKitchenId),
      focusItems,
    );
  const otherKitchens = otherTickets.map((ticket) => {
    const kitchenItems = itemsByKitchenId.get(ticket.kitchenId) ?? [];
    const ticketStatus = resolveTicketStatus(ticket, kitchenItems);

    return {
      id: ticket.kitchenId,
      name: kitchenById.get(ticket.kitchenId)?.name ?? ticket.kitchenId,
      statusKey: ticketStatus,
      status: TICKET_STATUS_LABELS[ticketStatus],
      items: toOrderItemPresentation(kitchenItems, itemStatuses),
    };
  });
  const orderStatus = deriveOrderStatus(
    aggregate.tickets.map((ticket) => ({
      ...ticket,
      status:
        ticketStatusesByKitchenId.get(ticket.kitchenId) ??
        projectProviderStatusToTicketStatus(
          deriveOperationalTicketStatus(
            aggregate.order,
            ticket,
            itemsByKitchenId.get(ticket.kitchenId) ?? [],
            itemStatuses,
            syncException,
          ),
          providerState?.providerStatus,
          ticket.providerReadyAt,
        ),
    })),
  );

  return {
    orderId: aggregate.order.id,
    externalOrderId: aggregate.order.externalId,
    reference: aggregate.order.reference,
    customerName: aggregate.order.customerName,
    waiterName: aggregate.order.waiterName,
    focusKitchenId,
    focusKitchenName: focusKitchen?.name ?? focusKitchenId,
    focusTicketStatus: focusStatus,
    focusKitchenStatus: TICKET_STATUS_LABELS[focusStatus],
    orderStatusKey: orderStatus,
    orderStatus: ORDER_STATUS_LABELS[orderStatus],
    focusItems: toOrderItemPresentation(focusItems, itemStatuses),
    otherKitchens,
    localCancellation,
    otherKitchen: otherKitchens[0] ?? null,
    syncException: syncException
      ? toSyncExceptionPresentation(syncException)
      : null,
    syncTrail,
  };
}

export function setOrderItemStatus(
  repository: ProductionRepository,
  orderId: string,
  itemId: string,
  status: ItemStatus,
) {
  return repository.updateItemStatus(orderId, itemId, status);
}

export function startTicketProduction(
  repository: ProductionRepository,
  orderId: string,
  kitchenId: KitchenId,
) {
  return repository.startKitchenTicket(orderId, kitchenId);
}

export function completeTicketProduction(
  repository: ProductionRepository,
  orderId: string,
  kitchenId: KitchenId,
) {
  return repository.completeKitchenTicket(orderId, kitchenId);
}

export function cancelOrderLocally(
  repository: ProductionRepository,
  orderId: string,
  input: {
    canceledByAreaId: AreaId;
    canceledByRole: Extract<AccessRole, "manager" | "admin">;
    reason: string;
  },
) {
  return repository.cancelOrderLocally(orderId, input);
}
