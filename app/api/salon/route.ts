import type { AreaAccessRouteDependencies } from "@/app/api/_lib/area-access-route";
import { withSalonArea } from "@/app/api/_lib/area-access-route";
import { jsonNoStore } from "@/app/api/_lib/provider-sync-route";
import type { ProductionRepository } from "@/src/application/ports";
import { getSalonData } from "@/src/application/production-service";
import { getProductionRepository } from "@/src/infrastructure/sqlite";
import {
  instrumentProductionReadRepository,
  ReadPerformanceTracker,
} from "@/src/lib/read-performance";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

interface SalonRouteDependencies extends AreaAccessRouteDependencies {
  repository?: ProductionRepository;
}

export async function handleGetSalon(
  request: Request,
  dependencies: SalonRouteDependencies = {},
) {
  return withSalonArea(
    request,
    async () => {
      const tracker = new ReadPerformanceTracker(
        "/api/salon",
        dependencies.env,
      );
      const repository = instrumentProductionReadRepository(
        dependencies.repository ?? getProductionRepository(),
        tracker,
      );
      const response = jsonNoStore(
        tracker.measureReadModel(() => getSalonData(repository)),
      );
      const summary = tracker.finish();

      tracker.logSummary(summary);

      for (const [headerName, headerValue] of Object.entries(
        tracker.toHeaders(summary),
      )) {
        response.headers.set(headerName, headerValue);
      }

      return response;
    },
    dependencies,
  );
}

export async function GET(request: Request) {
  return handleGetSalon(request);
}
