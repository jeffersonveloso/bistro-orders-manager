import type {
  ArchiveCompletedOrdersResult,
  ProductionRepository,
} from "@/src/application/ports";
import { getOperationalDayStartIso } from "@/src/lib/operational-time";

export function archiveCompletedOrders(
  repository: ProductionRepository,
  input: {
    archivedBefore?: string;
    limit?: number;
  } = {},
): ArchiveCompletedOrdersResult {
  if (!repository.archiveCompletedOrders) {
    return {
      archivedAt: new Date().toISOString(),
      archivedBefore: input.archivedBefore ?? getOperationalDayStartIso(),
      archivedOrderIds: [],
    };
  }

  return repository.archiveCompletedOrders({
    archivedBefore: input.archivedBefore ?? getOperationalDayStartIso(),
    limit: input.limit,
  });
}
