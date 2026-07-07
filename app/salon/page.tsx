import { requireSalonPageAccess, type AreaPageDependencies } from "@/app/_lib/area-access-page";
import type { ProductionRepository } from "@/src/application/ports";
import { getSalonData } from "@/src/application/production-service";
import { SalonClient } from "@/src/components/kds/salon-client";
import { getProductionRepository } from "@/src/infrastructure/sqlite";

export const dynamic = "force-dynamic";

export interface SalonPageDependencies extends AreaPageDependencies {
  repository?: ProductionRepository;
}

export async function loadSalonPage(
  dependencies: SalonPageDependencies = {},
) {
  await requireSalonPageAccess(dependencies);

  return {
    initialData: getSalonData(
      dependencies.repository ?? getProductionRepository(),
    ),
  };
}

export default async function SalonPage() {
  const { initialData } = await loadSalonPage();

  return <SalonClient initialData={initialData} />;
}
