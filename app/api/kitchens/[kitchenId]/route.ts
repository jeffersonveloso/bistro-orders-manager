import {
  getKitchenManagementPageData,
  KitchenActivationError,
  KitchenConflictError,
  KitchenNotFoundError,
  type KitchenManagementRepository,
  updateKitchen,
} from "@/src/application/kitchen-management-service";
import {
  forbiddenAreaResponse,
  type AreaAccessRouteDependencies,
  withAreaSession,
} from "@/app/api/_lib/area-access-route";
import { jsonNoStore, readJsonObject } from "@/app/api/_lib/provider-sync-route";
import { AreaAuthorizationError } from "@/src/application/area-access-service";
import { getProductionRepository } from "@/src/infrastructure/sqlite";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

interface KitchenRouteDependencies extends AreaAccessRouteDependencies {
  repository?: KitchenManagementRepository;
}

export async function handlePatchKitchen(
  request: Request,
  { kitchenId }: { kitchenId: string },
  dependencies: KitchenRouteDependencies = {},
) {
  const body = await readJsonObject(request);

  if (!body.ok) {
    return body.response;
  }

  try {
    const kitchen = updateKitchen(
      dependencies.repository ?? getProductionRepository(),
      {
        activationStatus:
          body.value.activationStatus === "active" ? "active" : body.value.activationStatus === "draft" ? "draft" : undefined,
        description:
          typeof body.value.description === "string" ? body.value.description : undefined,
        kitchenId,
        name: typeof body.value.name === "string" ? body.value.name : undefined,
        slug: typeof body.value.slug === "string" ? body.value.slug : undefined,
        stationPin:
          typeof body.value.stationPin === "string"
            ? body.value.stationPin
            : undefined,
      },
    );

    return jsonNoStore({ kitchen });
  } catch (error) {
    if (error instanceof KitchenConflictError) {
      return jsonNoStore(error.message, { status: 409 });
    }

    if (
      error instanceof KitchenActivationError ||
      error instanceof KitchenNotFoundError ||
      error instanceof TypeError
    ) {
      return jsonNoStore(
        error.message,
        { status: error instanceof KitchenNotFoundError ? 404 : 400 },
      );
    }

    throw error;
  }
}

export async function handleGetKitchenManagementSnapshot(
  dependencies: KitchenRouteDependencies = {},
) {
  return jsonNoStore(
    getKitchenManagementPageData(
      dependencies.repository ?? getProductionRepository(),
    ),
  );
}

export async function handlePatchKitchenRoute(
  request: Request,
  { kitchenId }: { kitchenId: string },
  dependencies: KitchenRouteDependencies = {},
) {
  return withAreaSession(
    request,
    async ({ areaAccessService, session }) => {
      try {
        areaAccessService.requireElevatedAccess(session);
      } catch (error) {
        if (error instanceof AreaAuthorizationError) {
          return forbiddenAreaResponse();
        }

        throw error;
      }

      return handlePatchKitchen(request, { kitchenId }, dependencies);
    },
    dependencies,
  );
}

export async function PATCH(
  request: Request,
  { params }: { params: Promise<{ kitchenId: string }> },
) {
  const { kitchenId } = await params;

  return handlePatchKitchenRoute(request, { kitchenId });
}
