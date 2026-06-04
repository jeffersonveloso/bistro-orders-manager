import type {
  OrderSyncProviderPort,
  ProductionRepository,
  ProviderSyncRepository,
} from "@/src/application/ports";
import { getOrderDetailData } from "@/src/application/production-service";
import type { OrderStatus } from "@/src/domain/production";

type ProviderOrderTrackingRepository = ProductionRepository &
  Pick<ProviderSyncRepository, "getProviderOrder">;

export interface ProviderOrderReadySyncResult {
  status: "published" | "skipped" | "failed";
  reason:
    | "order_not_found"
    | "order_not_ready"
    | "order_was_already_ready"
    | "provider_marked_ready"
    | "provider_order_not_tracked"
    | "provider_already_ready"
    | "provider_ready_sync_unsupported"
    | "provider_request_failed";
  providerMessage?: string | null;
}

export async function syncProviderOrderReadyIfEligible(
  repository: ProductionRepository,
  provider: OrderSyncProviderPort | undefined,
  input: {
    orderId: string;
    previousOrderStatusKey?: OrderStatus | null;
  },
): Promise<ProviderOrderReadySyncResult> {
  if (!provider?.markOrderReady) {
    return {
      status: "skipped",
      reason: "provider_ready_sync_unsupported",
    };
  }

  const aggregate = repository.getOrderAggregate(input.orderId);

  if (!aggregate) {
    return {
      status: "skipped",
      reason: "order_not_found",
    };
  }

  if (input.previousOrderStatusKey === "ready_to_serve") {
    return {
      status: "skipped",
      reason: "order_was_already_ready",
    };
  }

  const orderDetail = getOrderDetailData(repository, input.orderId);

  if (!orderDetail) {
    return {
      status: "skipped",
      reason: "order_not_found",
    };
  }

  if (orderDetail.orderStatusKey !== "ready_to_serve") {
    return {
      status: "skipped",
      reason: "order_not_ready",
    };
  }

  if (!hasProviderOrderTracking(repository)) {
    return {
      status: "skipped",
      reason: "provider_order_not_tracked",
    };
  }

  const providerState = repository.getProviderOrder({
    provider: provider.providerName(),
    externalOrderId: aggregate.order.externalId,
  });

  if (!providerState) {
    return {
      status: "skipped",
      reason: "provider_order_not_tracked",
    };
  }

  if (
    providerState.providerStatus === "ready" ||
    providerState.providerStatus === "finalized"
  ) {
    return {
      status: "skipped",
      reason: "provider_already_ready",
    };
  }

  try {
    const result = await provider.markOrderReady(aggregate.order.externalId);

    return {
      status: result.status === "published" ? "published" : "skipped",
      reason:
        result.status === "published"
          ? "provider_marked_ready"
          : "provider_ready_sync_unsupported",
      providerMessage: result.providerMessage ?? null,
    };
  } catch (error) {
    return {
      status: "failed",
      reason: "provider_request_failed",
      providerMessage: error instanceof Error ? error.message : String(error),
    };
  }
}

function hasProviderOrderTracking(
  repository: ProductionRepository,
): repository is ProviderOrderTrackingRepository {
  return "getProviderOrder" in repository;
}
