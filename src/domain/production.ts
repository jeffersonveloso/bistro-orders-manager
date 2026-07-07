import type { AccessRole, AreaId } from "@/src/domain/area-access";

export type KitchenId = string;

export const itemStatuses = ["new", "in_preparation", "ready"] as const;
export type ItemStatus = (typeof itemStatuses)[number];

export const orderItemModifierStatuses = ["active", "canceled"] as const;
export type OrderItemModifierStatus = (typeof orderItemModifierStatuses)[number];

export const ticketStatuses = ["new", "in_preparation", "ready", "canceled"] as const;
export type TicketStatus = (typeof ticketStatuses)[number];

export const orderStatuses = [
  "new",
  "in_progress",
  "partially_ready",
  "ready_to_serve",
  "canceled",
] as const;
export type OrderStatus = (typeof orderStatuses)[number];

export const ITEM_STATUS_LABELS: Record<ItemStatus, string> = {
  new: "Novo",
  in_preparation: "Em preparo",
  ready: "Pronto",
};

export const TICKET_STATUS_LABELS: Record<TicketStatus, string> = {
  new: "Novo",
  in_preparation: "Em preparo",
  ready: "Pronto",
  canceled: "Cancelado",
};

export const ORDER_STATUS_LABELS: Record<OrderStatus, string> = {
  new: "Novo",
  in_progress: "Em andamento",
  partially_ready: "Parcialmente pronto",
  ready_to_serve: "Pronto para servir",
  canceled: "Cancelado",
};

export interface Kitchen {
  id: KitchenId;
  slug?: string;
  name: string;
  description: string;
}

export interface MenuItemKitchenMapping {
  menuItemId: string;
  menuItemName: string;
  kitchenId: KitchenId;
  providerItemId?: string | null;
  providerExternalId?: string | null;
}

export interface RawProviderOrderItemInput {
  externalItemId: string;
  menuItemId: string;
  providerItemId?: string | null;
  providerExternalId?: string | null;
  name: string;
  quantity: number;
  notes?: string;
  modifiers?: RawProviderOrderItemModifierInput[];
}

export interface RawProviderOrderItemModifierInput {
  name: string;
  quantity?: number;
  notes?: string;
}

export interface RawProviderOrderInput {
  externalId: string;
  reference: string;
  customerName?: string;
  waiterName?: string;
  channel: string;
  createdAt: string;
  items: RawProviderOrderItemInput[];
}

export interface OrderRecord {
  id: string;
  externalId: string;
  reference: string;
  archivedAt?: string | null;
  customerName: string | null;
  localCanceledAt: string | null;
  localCanceledByAreaId: AreaId | null;
  localCanceledByRole: AccessRole | null;
  localCancellationReason: string | null;
  waiterName: string | null;
  source: string;
  createdAt: string;
  updatedAt: string;
}

export interface OrderItemRecord {
  id: string;
  orderId: string;
  externalItemId: string;
  menuItemId: string;
  name: string;
  quantity: number;
  notes: string | null;
  modifiers?: OrderItemModifierRecord[];
  kitchenId: KitchenId;
  status: ItemStatus;
  providerAddedAt: string | null;
  providerRemovedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface OrderItemModifierRecord {
  name: string;
  quantity: number | null;
  notes: string | null;
  status: OrderItemModifierStatus;
}

export interface KitchenTicketRecord {
  id: string;
  orderId: string;
  kitchenId: KitchenId;
  startedAt?: string | null;
  providerReadyAt?: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface OrderAggregate {
  order: OrderRecord;
  items: OrderItemRecord[];
  tickets: KitchenTicketRecord[];
}

export function isLocallyCanceledOrder(
  order: Pick<OrderRecord, "localCanceledAt">,
) {
  return typeof order.localCanceledAt === "string" && order.localCanceledAt.length > 0;
}

export function isKitchenId(value: string): value is KitchenId {
  return value.trim().length > 0;
}

export function resolveKitchenReference<TKitchen extends Pick<Kitchen, "id" | "slug">>(
  kitchens: readonly TKitchen[],
  reference: string | null | undefined,
) {
  if (typeof reference !== "string") {
    return undefined;
  }

  const normalizedReference = reference.trim();

  if (normalizedReference.length === 0) {
    return undefined;
  }

  return kitchens.find(
    (kitchen) =>
      kitchen.id === normalizedReference || kitchen.slug === normalizedReference,
  );
}

export function deriveTicketStatus(
  items: Pick<OrderItemRecord, "status">[],
  options: {
    hasStarted?: boolean;
  } = {},
): TicketStatus {
  if (items.length === 0) {
    return options.hasStarted ? "in_preparation" : "new";
  }

  const allReady = items.every((item) => item.status === "ready");
  if (allReady) {
    return "ready";
  }

  const allNew = items.every((item) => item.status === "new");
  if (allNew) {
    return options.hasStarted ? "in_preparation" : "new";
  }

  return "in_preparation";
}

export function deriveOrderStatus(
  tickets: Array<Pick<KitchenTicketRecord, "id"> & { status: TicketStatus }>,
): OrderStatus {
  if (tickets.length === 0) {
    return "new";
  }

  const allCanceled = tickets.every((ticket) => ticket.status === "canceled");
  if (allCanceled) {
    return "canceled";
  }

  const allNew = tickets.every((ticket) => ticket.status === "new");
  if (allNew) {
    return "new";
  }

  const allReady = tickets.every((ticket) => ticket.status === "ready");
  if (allReady) {
    return "ready_to_serve";
  }

  const oneReady = tickets.some((ticket) => ticket.status === "ready");
  if (oneReady) {
    return "partially_ready";
  }

  return "in_progress";
}
