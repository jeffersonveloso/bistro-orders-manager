import type { Kitchen } from "@/src/domain/production";

export interface LegacyOperationalKitchenSeed extends Kitchen {
  defaultStationPin: string;
  legacyId: string;
  slug: string;
}

export const legacyOperationalKitchenSeeds: readonly LegacyOperationalKitchenSeed[] =
  [
    {
      id: "51f6f2a0-44ff-4f67-9d77-5f7d4f577c11",
      legacyId: "kitchen-1",
      slug: "kitchen-1",
      name: "Cozinha 1",
      description: "Bebidas e linha fria",
      defaultStationPin: "1111",
    },
    {
      id: "a1b0ac30-6dd9-4f35-9efd-ea0970ec7d22",
      legacyId: "kitchen-2",
      slug: "kitchen-2",
      name: "Cozinha 2",
      description: "Padaria, forno e linha quente",
      defaultStationPin: "2222",
    },
  ];

export const defaultLegacyOperationalKitchenIds = {
  kitchen1: legacyOperationalKitchenSeeds[0].id,
  kitchen2: legacyOperationalKitchenSeeds[1].id,
} as const;

export function getLegacyOperationalKitchenSeedByLegacyId(
  legacyId: string,
) {
  return legacyOperationalKitchenSeeds.find((kitchen) => kitchen.legacyId === legacyId);
}

export function getLegacyOperationalKitchenSeedBySlug(slug: string) {
  return legacyOperationalKitchenSeeds.find((kitchen) => kitchen.slug === slug);
}

export function getDefaultOperationalKitchenByReference(reference: string) {
  return legacyOperationalKitchenSeeds.find(
    (kitchen) =>
      kitchen.id === reference ||
      kitchen.slug === reference ||
      kitchen.legacyId === reference,
  );
}
