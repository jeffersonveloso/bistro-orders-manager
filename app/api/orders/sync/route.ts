import type { AreaAccessRouteDependencies } from "@/app/api/_lib/area-access-route";
import { withKitchenArea } from "@/app/api/_lib/area-access-route";
import {
  createRuntimeProviderSyncService,
  jsonNoStore,
  normalizeOptionalString,
  readJsonObject,
  type ProviderSyncRouteDependencies,
} from "@/app/api/_lib/provider-sync-route";
import { getOperationalDayStartIso } from "@/src/lib/operational-time";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

interface OrdersSyncRouteDependencies
  extends AreaAccessRouteDependencies,
    ProviderSyncRouteDependencies {}

export async function handlePostOrdersSync(
  request: Request,
  dependencies: OrdersSyncRouteDependencies = {},
) {
  return withKitchenArea(
    request,
    async () => {
      const body = await readJsonObject(request, { allowEmpty: true });

      if (!body.ok) {
        return body.response;
      }

      const externalOrderId = normalizeOptionalString(body.value.externalOrderId);
      const updatedSince = normalizeOptionalString(body.value.updatedSince);
      const parsedLimit = parseOptionalPositiveInteger(body.value.limit);

      if ("externalOrderId" in body.value && !externalOrderId) {
        return jsonNoStore("Invalid externalOrderId", { status: 400 });
      }

      if ("updatedSince" in body.value && !updatedSince) {
        return jsonNoStore("Invalid updatedSince", { status: 400 });
      }

      if ("limit" in body.value && parsedLimit === null) {
        return jsonNoStore("Invalid limit", { status: 400 });
      }

      const service =
        dependencies.service ?? createRuntimeProviderSyncService(dependencies.env);
      const result = await service.reconcileConfirmedOrders({
        provider: "anota_ai",
        externalOrderId,
        limit: parsedLimit ?? undefined,
        updatedSince:
          externalOrderId || updatedSince
            ? updatedSince
            : getOperationalDayStartIso(),
      });

      return jsonNoStore(result);
    },
    dependencies,
  );
}

export async function POST(request: Request) {
  return handlePostOrdersSync(request);
}

function parseOptionalPositiveInteger(
  value: unknown,
): number | null | undefined {
  if (typeof value === "undefined") {
    return undefined;
  }

  return typeof value === "number" && Number.isInteger(value) && value > 0
    ? value
    : null;
}
