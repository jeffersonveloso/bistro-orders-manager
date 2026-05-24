import {
  createKitchen,
  getKitchenManagementPageData,
  KitchenActivationError,
  KitchenConflictError,
  type KitchenManagementRepository,
} from "@/src/application/kitchen-management-service";
import {
  jsonNoStore,
  readJsonObject,
} from "@/app/api/_lib/provider-sync-route";
import {
  forbiddenAreaResponse,
  type AreaAccessRouteDependencies,
  withAreaSession,
} from "@/app/api/_lib/area-access-route";
import { AreaAuthorizationError } from "@/src/application/area-access-service";
import { getProductionRepository } from "@/src/infrastructure/sqlite";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export interface KitchensRouteDependencies extends AreaAccessRouteDependencies {
  repository?: KitchenManagementRepository;
}

export async function handleGetKitchens(
  dependencies: KitchensRouteDependencies = {},
) {
  return jsonNoStore(
    getKitchenManagementPageData(
      dependencies.repository ?? getProductionRepository(),
    ),
  );
}

export async function handlePostKitchen(
  request: Request,
  input: {
    createdByAreaId: string;
    createdByRole: "manager" | "admin";
  },
  dependencies: KitchensRouteDependencies = {},
) {
  const body = await readJsonObject(request);

  if (!body.ok) {
    return body.response;
  }

  try {
    const kitchen = createKitchen(
      dependencies.repository ?? getProductionRepository(),
      {
        activationStatus:
          body.value.activationStatus === "active" ? "active" : "draft",
        createdByAreaId: input.createdByAreaId,
        createdByRole: input.createdByRole,
        description:
          typeof body.value.description === "string" ? body.value.description : "",
        name: typeof body.value.name === "string" ? body.value.name : "",
        slug: typeof body.value.slug === "string" ? body.value.slug : undefined,
        stationPin:
          typeof body.value.stationPin === "string"
            ? body.value.stationPin
            : undefined,
      },
    );

    return jsonNoStore({ kitchen }, { status: 201 });
  } catch (error) {
    if (error instanceof KitchenConflictError) {
      return jsonNoStore(error.message, { status: 409 });
    }

    if (error instanceof KitchenActivationError || error instanceof TypeError) {
      return jsonNoStore(error.message, { status: 400 });
    }

    throw error;
  }
}

export async function handleGetKitchensRoute(
  request: Request,
  dependencies: KitchensRouteDependencies = {},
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

      return handleGetKitchens(dependencies);
    },
    dependencies,
  );
}

export async function handlePostKitchensRoute(
  request: Request,
  dependencies: KitchensRouteDependencies = {},
) {
  return withAreaSession(
    request,
    async ({ areaAccessService, session }) => {
      let elevatedRole: "manager" | "admin";

      try {
        elevatedRole = areaAccessService.requireElevatedAccess(session);
      } catch (error) {
        if (error instanceof AreaAuthorizationError) {
          return forbiddenAreaResponse();
        }

        throw error;
      }

      return handlePostKitchen(
        request,
        {
          createdByAreaId: session.areaId,
          createdByRole: elevatedRole,
        },
        dependencies,
      );
    },
    dependencies,
  );
}

export async function GET(request: Request) {
  return handleGetKitchensRoute(request);
}

export async function POST(request: Request) {
  return handlePostKitchensRoute(request);
}
