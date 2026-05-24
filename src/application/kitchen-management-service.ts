import crypto from "node:crypto";

import type { AccessRole, AreaId } from "@/src/domain/area-access";

export type KitchenActivationStatus = "active" | "draft";

export interface KitchenManagementRecord {
  activationStatus: KitchenActivationStatus;
  createdAt: string | null;
  createdByAreaId: AreaId | null;
  createdByRole: Extract<AccessRole, "manager" | "admin"> | null;
  description: string;
  id: string;
  name: string;
  slug: string;
  stationPinConfigured: boolean;
  updatedAt: string | null;
}

export interface PersistKitchenManagementRecord
  extends Omit<KitchenManagementRecord, "stationPinConfigured"> {
  stationPin?: string;
}

export interface KitchenManagementRepository {
  createKitchen(record: PersistKitchenManagementRecord): KitchenManagementRecord;
  getKitchen(id: string): KitchenManagementRecord | undefined;
  listManagedKitchens?(): KitchenManagementRecord[];
  listKitchensForManagement(): KitchenManagementRecord[];
  updateKitchen(record: PersistKitchenManagementRecord): KitchenManagementRecord;
}

export interface KitchenManagementPageData {
  generatedAt: string;
  kitchens: KitchenManagementRecord[];
}

export interface CreateKitchenInput {
  activationStatus?: KitchenActivationStatus;
  createdByAreaId: AreaId;
  createdByRole: Extract<AccessRole, "manager" | "admin">;
  description: string;
  name: string;
  slug?: string;
  stationPin?: string;
}

export interface UpdateKitchenInput {
  activationStatus?: KitchenActivationStatus;
  description?: string;
  kitchenId: string;
  name?: string;
  slug?: string;
  stationPin?: string;
}

export class KitchenConflictError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "KitchenConflictError";
  }
}

export class KitchenActivationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "KitchenActivationError";
  }
}

export class KitchenNotFoundError extends Error {
  constructor(kitchenId: string) {
    super(`Kitchen "${kitchenId}" not found`);
    this.name = "KitchenNotFoundError";
  }
}

export function getKitchenManagementPageData(
  repository: KitchenManagementRepository,
  now: () => string = () => new Date().toISOString(),
): KitchenManagementPageData {
  return {
    generatedAt: now(),
    kitchens: repository.listKitchensForManagement(),
  };
}

export function createKitchen(
  repository: KitchenManagementRepository,
  input: CreateKitchenInput,
  now: () => string = () => new Date().toISOString(),
) {
  const existingKitchens = repository.listKitchensForManagement();
  const name = requireNonBlankValue(input.name, "Kitchen name");
  const description = requireNonBlankValue(
    input.description,
    "Kitchen description",
  );
  const slug = normalizeKitchenSlug(
    typeof input.slug === "string" && input.slug.trim().length > 0
      ? input.slug
      : input.name,
  );
  const activationStatus = input.activationStatus ?? "draft";
  const stationPin = normalizeOptionalStationPin(input.stationPin);

  assertKitchenIdentityUniqueness(existingKitchens, {
    kitchenId: null,
    name,
    slug,
  });
  assertActivationStatus({
    activationStatus,
    hasExistingStationPin: false,
    stationPin,
  });

  const timestamp = now();

  return repository.createKitchen({
    activationStatus,
    createdAt: timestamp,
    createdByAreaId: input.createdByAreaId,
    createdByRole: input.createdByRole,
    description,
    id: crypto.randomUUID(),
    name,
    slug,
    stationPin: stationPin ?? undefined,
    updatedAt: timestamp,
  });
}

export function updateKitchen(
  repository: KitchenManagementRepository,
  input: UpdateKitchenInput,
  now: () => string = () => new Date().toISOString(),
) {
  const existingKitchen = repository.getKitchen(input.kitchenId);

  if (!existingKitchen) {
    throw new KitchenNotFoundError(input.kitchenId);
  }

  const nextName =
    typeof input.name === "string"
      ? requireNonBlankValue(input.name, "Kitchen name")
      : existingKitchen.name;
  const nextDescription =
    typeof input.description === "string"
      ? requireNonBlankValue(input.description, "Kitchen description")
      : existingKitchen.description;
  const nextSlug =
    typeof input.slug === "string"
      ? normalizeKitchenSlug(input.slug)
      : existingKitchen.slug;
  const activationStatus = input.activationStatus ?? existingKitchen.activationStatus;
  const stationPin = normalizeOptionalStationPin(input.stationPin);

  assertKitchenIdentityUniqueness(repository.listKitchensForManagement(), {
    kitchenId: existingKitchen.id,
    name: nextName,
    slug: nextSlug,
  });
  assertActivationStatus({
    activationStatus,
    hasExistingStationPin: existingKitchen.stationPinConfigured,
    stationPin,
  });

  return repository.updateKitchen({
    activationStatus,
    createdAt: existingKitchen.createdAt,
    createdByAreaId: existingKitchen.createdByAreaId,
    createdByRole: existingKitchen.createdByRole,
    description: nextDescription,
    id: existingKitchen.id,
    name: nextName,
    slug: nextSlug,
    stationPin: stationPin ?? undefined,
    updatedAt: now(),
  });
}

function assertActivationStatus({
  activationStatus,
  hasExistingStationPin,
  stationPin,
}: {
  activationStatus: KitchenActivationStatus;
  hasExistingStationPin: boolean;
  stationPin: string | null;
}) {
  if (
    activationStatus === "active" &&
    !hasExistingStationPin &&
    !stationPin
  ) {
    throw new KitchenActivationError(
      "An active kitchen must have a station PIN configured",
    );
  }
}

function assertKitchenIdentityUniqueness(
  kitchens: KitchenManagementRecord[],
  {
    kitchenId,
    name,
    slug,
  }: {
    kitchenId: string | null;
    name: string;
    slug: string;
  },
) {
  if (
    kitchens.some(
      (kitchen) =>
        kitchen.id !== kitchenId &&
        normalizeKitchenNameKey(kitchen.name) === normalizeKitchenNameKey(name),
    )
  ) {
    throw new KitchenConflictError(`Kitchen name "${name}" already exists`);
  }

  if (
    kitchens.some(
      (kitchen) => kitchen.id !== kitchenId && kitchen.slug === slug,
    )
  ) {
    throw new KitchenConflictError(`Kitchen slug "${slug}" already exists`);
  }
}

function requireNonBlankValue(value: string, fieldName: string) {
  const normalizedValue = value.trim();

  if (normalizedValue.length === 0) {
    throw new TypeError(`${fieldName} is required`);
  }

  return normalizedValue;
}

function normalizeKitchenSlug(value: string) {
  const normalizedValue = value
    .trim()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");

  if (normalizedValue.length < 3) {
    throw new TypeError("Kitchen slug must contain at least 3 valid characters");
  }

  if (normalizedValue === "salon") {
    throw new TypeError('Kitchen slug "salon" is reserved');
  }

  return normalizedValue;
}

function normalizeKitchenNameKey(value: string) {
  return value.trim().toLowerCase().replace(/\s+/g, " ");
}

function normalizeOptionalStationPin(value: string | undefined) {
  if (typeof value !== "string") {
    return null;
  }

  const normalizedValue = value.trim();

  if (normalizedValue.length === 0) {
    return null;
  }

  if (!/^\d{4,8}$/.test(normalizedValue)) {
    throw new TypeError("Kitchen station PIN must contain 4 to 8 digits");
  }

  return normalizedValue;
}
