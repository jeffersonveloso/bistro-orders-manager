import {
  forbiddenAreaResponse,
  type AreaAccessRouteDependencies,
  withKitchenArea,
} from "@/app/api/_lib/area-access-route";
import {
  jsonNoStore,
  readJsonObject,
} from "@/app/api/_lib/provider-sync-route";
import { syncProviderOrderReadyIfEligible } from "@/src/application/provider-order-ready-sync-service";
import { AreaAuthorizationError } from "@/src/application/area-access-service";
import type {
  OrderSyncProviderPort,
  ProductionRepository,
} from "@/src/application/ports";
import {
  getOrderDetailData,
  setOrderItemStatus,
} from "@/src/application/production-service";
import { itemStatuses } from "@/src/domain/production";
import { createConfiguredOrderSyncProvider } from "@/src/infrastructure/order-provider-factory";
import { getProductionRepository } from "@/src/infrastructure/sqlite";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

interface OrderItemRouteDependencies extends AreaAccessRouteDependencies {
  env?: NodeJS.ProcessEnv;
  provider?: OrderSyncProviderPort;
  repository?: ProductionRepository;
}

function isOrderItemNotFoundError(error: unknown, itemId: string) {
  return (
    error instanceof Error && error.message === `Order item "${itemId}" not found`
  );
}

export function handlePatchOrderItem(
  repository: ProductionRepository,
  {
    itemId,
    orderId,
    status,
  }: {
    itemId: string;
    orderId: string;
    status?: string;
  },
) {
  if (!status || !itemStatuses.includes(status as (typeof itemStatuses)[number])) {
    return jsonNoStore("Invalid status", { status: 400 });
  }

  const aggregate = repository.getOrderAggregate(orderId);

  if (!aggregate) {
    return jsonNoStore("Order not found", { status: 404 });
  }

  if (!aggregate.items.some((candidate) => candidate.id === itemId)) {
    return jsonNoStore("Order item not found", { status: 404 });
  }

  try {
    setOrderItemStatus(
      repository,
      orderId,
      itemId,
      status as "new" | "in_preparation" | "ready",
    );

    return jsonNoStore(
      { ok: true },
    );
  } catch (error) {
    if (isOrderItemNotFoundError(error, itemId)) {
      return jsonNoStore("Order item not found", { status: 404 });
    }

    return jsonNoStore("Internal server error", { status: 500 });
  }
}

async function handlePatchOrderItemRouteWithProviderSync(
  repository: ProductionRepository,
  dependencies: OrderItemRouteDependencies,
  input: {
    itemId: string;
    orderId: string;
    status?: string;
  },
) {
  const previousOrderStatusKey =
    input.status === "ready"
      ? getOrderDetailData(repository, input.orderId)?.orderStatusKey
      : undefined;
  const response = handlePatchOrderItem(repository, input);

  if (response.status !== 200 || input.status !== "ready") {
    return response;
  }

  const providerReadySync = await syncProviderOrderReadyIfEligible(
    repository,
    dependencies.provider ??
      createConfiguredOrderSyncProvider(dependencies.env ?? process.env),
    {
      orderId: input.orderId,
      previousOrderStatusKey,
    },
  );

  if (providerReadySync.status === "failed") {
    console.error(
      `[provider-ready-sync] failed to mark order ${input.orderId} as ready in provider: ${providerReadySync.providerMessage ?? providerReadySync.reason}`,
    );
  }

  return jsonNoStore({
    ok: true,
    providerReadySync,
  });
}

export async function handlePatchOrderItemRoute(
  request: Request,
  {
    itemId,
    orderId,
  }: {
    itemId: string;
    orderId: string;
  },
  dependencies: OrderItemRouteDependencies = {},
) {
  return withKitchenArea(
    request,
    async ({ areaAccessService, session }) => {
      const repository = dependencies.repository ?? getProductionRepository();
      const aggregate = repository.getOrderAggregate(orderId);

      if (!aggregate) {
        return jsonNoStore("Order not found", { status: 404 });
      }

      const item = aggregate.items.find((candidate) => candidate.id === itemId);

      if (!item) {
        return jsonNoStore("Order item not found", { status: 404 });
      }

      try {
        areaAccessService.resolveFocusKitchen(session, item.kitchenId);
      } catch (error) {
        if (error instanceof AreaAuthorizationError) {
          return forbiddenAreaResponse();
        }

        throw error;
      }

      const bodyResult = await readJsonObject(request);

      if (!bodyResult.ok) {
        return bodyResult.response;
      }

      return handlePatchOrderItemRouteWithProviderSync(repository, dependencies, {
        itemId,
        orderId,
        status:
          typeof bodyResult.value.status === "string"
            ? bodyResult.value.status
            : undefined,
      });
    },
    dependencies,
  );
}

export async function PATCH(
  request: Request,
  {
    params,
  }: {
    params: Promise<{ orderId: string; itemId: string }>;
  },
) {
  const { orderId, itemId } = await params;

  return handlePatchOrderItemRoute(request, {
    itemId,
    orderId,
  });
}
