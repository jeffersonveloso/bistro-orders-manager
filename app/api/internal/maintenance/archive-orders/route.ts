import { archiveCompletedOrders } from "@/src/application/archive-orders-service";
import type { ProductionRepository } from "@/src/application/ports";
import { getProductionRepository } from "@/src/infrastructure/sqlite";
import {
  authenticateSharedSecret,
  jsonNoStore,
  normalizeOptionalString,
  providerSyncSecretHeaders,
  providerSyncSecretEnv,
  readJsonObject,
} from "@/app/api/_lib/provider-sync-route";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function handlePostArchiveOrders(
  request: Request,
  dependencies: {
    env?: NodeJS.ProcessEnv;
    repository?: ProductionRepository;
  } = {},
) {
  const unauthorizedResponse = authenticateSharedSecret(request.headers, {
    env: dependencies.env,
    secretEnvKey: "reconcile",
    secretHeaderName: "reconcile",
  });

  if (unauthorizedResponse) {
    return unauthorizedResponse;
  }

  const body = await readJsonObject(request, { allowEmpty: true });

  if (!body.ok) {
    return body.response;
  }

  const archivedBefore = normalizeOptionalString(body.value.archivedBefore);
  const limit = parseOptionalPositiveInteger(body.value.limit);

  if ("archivedBefore" in body.value && !archivedBefore) {
    return jsonNoStore("Invalid archivedBefore", { status: 400 });
  }

  if ("limit" in body.value && limit === null) {
    return jsonNoStore("Invalid limit", { status: 400 });
  }

  return jsonNoStore(
    archiveCompletedOrders(dependencies.repository ?? getProductionRepository(), {
      archivedBefore,
      limit: limit ?? undefined,
    }),
  );
}

export async function POST(request: Request) {
  return handlePostArchiveOrders(request);
}

function parseOptionalPositiveInteger(value: unknown): number | null | undefined {
  if (typeof value === "undefined") {
    return undefined;
  }

  return typeof value === "number" && Number.isInteger(value) && value > 0
    ? value
    : null;
}

export { providerSyncSecretEnv, providerSyncSecretHeaders };
