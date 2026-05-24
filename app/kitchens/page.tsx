import {
  requireAreaPageAccess,
  type AreaPageDependencies,
} from "@/app/_lib/area-access-page";
import { redirect } from "next/navigation";
import {
  getKitchenManagementPageData,
  type KitchenManagementPageData,
  type KitchenManagementRepository,
} from "@/src/application/kitchen-management-service";
import { KitchenManagementClient } from "@/src/components/kds/kitchen-management-client";
import { getCanonicalAreaPath } from "@/src/domain/area-access";
import { AreaAuthorizationError } from "@/src/application/area-access-service";
import { getProductionRepository } from "@/src/infrastructure/sqlite";

export const dynamic = "force-dynamic";

export interface KitchenManagementPageDependencies extends AreaPageDependencies {
  repository?: KitchenManagementRepository;
}

export async function loadKitchenManagementPage(
  dependencies: KitchenManagementPageDependencies = {},
): Promise<{
  initialData: KitchenManagementPageData;
  role: "manager" | "admin";
}> {
  const context = await requireAreaPageAccess(dependencies);

  let role: "manager" | "admin";

  try {
    role = context.areaAccessService.requireElevatedAccess(context.session);
  } catch (error) {
    if (error instanceof AreaAuthorizationError) {
      redirect(getCanonicalAreaPath(context.session.areaId));
    }

    throw error;
  }

  return {
    initialData: getKitchenManagementPageData(
      dependencies.repository ?? getProductionRepository(),
    ),
    role,
  };
}

export default async function KitchenManagementPage() {
  const { initialData, role } = await loadKitchenManagementPage();

  return (
    <KitchenManagementClient
      initialData={initialData}
      role={role}
    />
  );
}
