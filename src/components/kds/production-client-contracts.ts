import type {
  BoardKitchenData,
  DashboardData,
  OrderDetailData,
  SalonData,
} from "@/src/application/production-service";
import type { SyncRunResult } from "@/src/domain/provider-sync";
import type { KitchenAreaId } from "@/src/domain/area-access";
import {
  fetchJson,
  getProtectedRouteFeedback,
  type ProtectedRouteFeedback,
} from "@/src/lib/fetch-json";

export const boardQueryKey = ["board"] as const;
export const orderQueryRootKey = ["order"] as const;
export const salonQueryKey = ["salon"] as const;
// A atualizacao primaria agora vem do push SSE (ver use-operational-events).
// O polling permanece apenas como fallback lento, para resiliencia caso o
// canal push caia, e segue pausado quando a aba esta em background.
const boardRefetchIntervalMs = 60_000;
const orderDetailRefetchIntervalMs = 60_000;
const salonRefetchIntervalMs = 60_000;

export function canManageKitchen(
  managedKitchenIds: readonly KitchenAreaId[],
  kitchenId: KitchenAreaId,
) {
  return managedKitchenIds.includes(kitchenId);
}

export function getBoardQueryOptions(initialData?: DashboardData) {
  return {
    initialData,
    queryFn: fetchBoard,
    queryKey: boardQueryKey,
    refetchInterval: () => getVisibleRefetchInterval(boardRefetchIntervalMs),
    refetchIntervalInBackground: false,
  } as const;
}

export function getDashboardInvalidationKeys(
  orderId: string,
  kitchenId: KitchenAreaId,
) {
  return [boardQueryKey, getOrderDetailQueryKey(orderId, kitchenId)] as const;
}

export function getOrderDetailQueryKey(
  orderId: string,
  kitchenId: KitchenAreaId,
) {
  return [...orderQueryRootKey, orderId, kitchenId] as const;
}

export function getOrderDetailQueryOptions({
  initialData,
  kitchenId,
  orderId,
}: {
  initialData?: OrderDetailData;
  kitchenId: KitchenAreaId;
  orderId: string;
}) {
  return {
    initialData,
    queryFn: () => fetchOrderDetail(orderId, kitchenId),
    queryKey: getOrderDetailQueryKey(orderId, kitchenId),
    refetchInterval: () =>
      getVisibleRefetchInterval(orderDetailRefetchIntervalMs),
    refetchIntervalInBackground: false,
  } as const;
}

export function getProtectedSurfaceFeedback(
  error: unknown,
): ProtectedRouteFeedback | null {
  return getProtectedRouteFeedback(error);
}

export function getSalonInvalidationKeys() {
  return [salonQueryKey] as const;
}

export function getSalonQueryOptions(initialData?: SalonData) {
  return {
    initialData,
    queryFn: fetchSalon,
    queryKey: salonQueryKey,
    refetchInterval: () => getVisibleRefetchInterval(salonRefetchIntervalMs),
    refetchIntervalInBackground: false,
  } as const;
}

export async function syncOperationalOrders(input?: {
  externalOrderId?: string;
}) {
  return fetchJson<SyncRunResult>("/api/orders/sync", {
    body: JSON.stringify(input ?? {}),
    headers: {
      "Content-Type": "application/json",
    },
    method: "POST",
  });
}

export function hasAuthorizedOrderAccess(
  board: DashboardData,
  managedKitchenIds: readonly KitchenAreaId[],
  orderId: string | null,
) {
  if (!orderId) {
    return false;
  }

  return board.kitchens.some(
    (kitchen) =>
      managedKitchenIds.includes(kitchen.id) &&
      kitchen.columns.some((column) =>
        column.tickets.some((ticket) => ticket.orderId === orderId),
      ),
  );
}

export function prioritizeKitchens(
  kitchens: BoardKitchenData[],
  activeKitchenId: KitchenAreaId,
) {
  const activeKitchen = kitchens.find((kitchen) => kitchen.id === activeKitchenId);

  if (!activeKitchen) {
    return kitchens;
  }

  return [
    activeKitchen,
    ...kitchens.filter((kitchen) => kitchen.id !== activeKitchenId),
  ];
}

async function fetchBoard() {
  return fetchJson<DashboardData>("/api/board");
}

async function fetchOrderDetail(orderId: string, kitchenId: KitchenAreaId) {
  return fetchJson<OrderDetailData>(`/api/orders/${orderId}?kitchen=${kitchenId}`);
}

async function fetchSalon() {
  return fetchJson<SalonData>("/api/salon");
}

function getVisibleRefetchInterval(intervalMs: number) {
  if (typeof document === "undefined") {
    return intervalMs;
  }

  return document.visibilityState === "hidden" ? false : intervalMs;
}
