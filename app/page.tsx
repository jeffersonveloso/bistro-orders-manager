import { requireKitchenPageAccess, type AreaPageDependencies } from "@/app/_lib/area-access-page";
import type { ProductionRepository } from "@/src/application/ports";
import { getDashboardData } from "@/src/application/production-service";
import { DashboardClient } from "@/src/components/kds/dashboard-client";
import { isElevatedAccessRole } from "@/src/domain/area-access";
import { getProductionRepository } from "@/src/infrastructure/sqlite";

export const dynamic = "force-dynamic";

export interface HomePageDependencies extends AreaPageDependencies {
  repository?: ProductionRepository;
}

export async function loadHomePage(dependencies: HomePageDependencies = {}) {
  const { kitchenId, session } = await requireKitchenPageAccess(dependencies);
  const hasElevatedAccess = isElevatedAccessRole(session.role);
  const initialData = getDashboardData(
    dependencies.repository ?? getProductionRepository(),
  );

  return {
    activeKitchenId: kitchenId,
    canAcknowledgeSyncExceptions: hasElevatedAccess,
    canForceLocalCancel: hasElevatedAccess,
    canManageKitchens: hasElevatedAccess,
    dashboardPreferenceScopeKey: `${session.role}:${session.areaId}:${session.issuedAt}`,
    initialData,
    managedKitchenIds: hasElevatedAccess
      ? initialData.kitchens.map((kitchen) => kitchen.id)
      : [kitchenId],
  };
}

export default async function Home() {
  const {
    activeKitchenId,
    canAcknowledgeSyncExceptions,
    canForceLocalCancel,
    canManageKitchens,
    dashboardPreferenceScopeKey,
    initialData,
    managedKitchenIds,
  } = await loadHomePage();

  return (
    <DashboardClient
      activeKitchenId={activeKitchenId}
      canAcknowledgeSyncExceptions={canAcknowledgeSyncExceptions}
      canForceLocalCancel={canForceLocalCancel}
      canManageKitchens={canManageKitchens}
      initialData={initialData}
      managedKitchenIds={managedKitchenIds}
      preferenceScopeKey={dashboardPreferenceScopeKey}
      key={dashboardPreferenceScopeKey}
    />
  );
}
