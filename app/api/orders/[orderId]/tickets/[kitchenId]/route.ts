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
import type { ProductionRepository } from "@/src/application/ports";
import { AreaAuthorizationError } from "@/src/application/area-access-service";
import type { OrderSyncProviderPort } from "@/src/application/ports";
import {
  completeTicketProduction,
  getOrderDetailData,
  startTicketProduction,
} from "@/src/application/production-service";
import { isKitchenId, resolveKitchenReference } from "@/src/domain/production";
import { createConfiguredOrderSyncProvider } from "@/src/infrastructure/order-provider-factory";
import { getProductionRepository } from "@/src/infrastructure/sqlite";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

interface KitchenTicketRouteDependencies extends AreaAccessRouteDependencies {
  env?: NodeJS.ProcessEnv;
  provider?: OrderSyncProviderPort;
  repository?: ProductionRepository;
}

export function handlePatchKitchenTicket(
  repository: ProductionRepository,
  {
    action,
    kitchenId,
    orderId,
  }: {
    action?: string;
    kitchenId: string;
    orderId: string;
  },
) {
  if (!isKitchenId(kitchenId)) {
    return jsonNoStore("Invalid kitchen", { status: 400 });
  }

  if (action !== "start" && action !== "complete") {
    return jsonNoStore("Invalid action", { status: 400 });
  }

  const aggregate = repository.getOrderAggregate(orderId);
  const resolvedKitchenId =
    resolveKitchenReference(repository.listKitchens(), kitchenId)?.id ?? kitchenId;

  if (!aggregate) {
    return jsonNoStore("Order not found", { status: 404 });
  }

  const isKnownKitchen =
    resolvedKitchenId !== kitchenId ||
    repository.listKitchens().some((kitchen) => kitchen.id === kitchenId);

  if (!isKnownKitchen) {
    return jsonNoStore("Invalid kitchen", { status: 400 });
  }

  if (!aggregate.tickets.some((ticket) => ticket.kitchenId === resolvedKitchenId)) {
    return jsonNoStore("Kitchen ticket not found", { status: 404 });
  }

  if (action === "start") {
    startTicketProduction(repository, orderId, resolvedKitchenId);
  } else {
    completeTicketProduction(repository, orderId, resolvedKitchenId);
  }

  return jsonNoStore(
    { ok: true },
  );
}

export async function handlePatchKitchenTicketRoute(
  request: Request,
  {
    kitchenId,
    orderId,
  }: {
    kitchenId: string;
    orderId: string;
  },
  dependencies: KitchenTicketRouteDependencies = {},
) {
  return withKitchenArea(
    request,
    async ({ areaAccessService, session }) => {
      const repository = dependencies.repository ?? getProductionRepository();
      const resolvedKitchenId =
        resolveKitchenReference(repository.listKitchens(), kitchenId)?.id ?? kitchenId;

      try {
        areaAccessService.resolveFocusKitchen(session, resolvedKitchenId);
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

      return handlePatchKitchenTicketRouteWithProviderSync(
        repository,
        dependencies,
        {
          action:
            typeof bodyResult.value.action === "string"
              ? bodyResult.value.action
              : undefined,
          kitchenId: resolvedKitchenId,
          orderId,
        },
      );
    },
    dependencies,
  );
}

async function handlePatchKitchenTicketRouteWithProviderSync(
  repository: ProductionRepository,
  dependencies: KitchenTicketRouteDependencies,
  input: {
    action?: string;
    kitchenId: string;
    orderId: string;
  },
) {
  const previousOrderStatusKey =
    input.action === "complete"
      ? getOrderDetailData(repository, input.orderId)?.orderStatusKey
      : undefined;
  const response = handlePatchKitchenTicket(repository, input);

  if (response.status !== 200 || input.action !== "complete") {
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

export async function PATCH(
  request: Request,
  {
    params,
  }: {
    params: Promise<{ orderId: string; kitchenId: string }>;
  },
) {
  const { orderId, kitchenId } = await params;

  return handlePatchKitchenTicketRoute(request, {
    kitchenId,
    orderId,
  });
}
