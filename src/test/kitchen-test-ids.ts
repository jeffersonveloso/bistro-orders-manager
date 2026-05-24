import { defaultLegacyOperationalKitchenIds } from "@/src/infrastructure/kitchen-seeds";

export const testKitchenIds = {
  kitchen1: defaultLegacyOperationalKitchenIds.kitchen1,
  kitchen2: defaultLegacyOperationalKitchenIds.kitchen2,
} as const;

export function resolveKitchenTestId(reference: string) {
  if (reference === "kitchen-1") {
    return testKitchenIds.kitchen1;
  }

  if (reference === "kitchen-2") {
    return testKitchenIds.kitchen2;
  }

  return reference;
}
