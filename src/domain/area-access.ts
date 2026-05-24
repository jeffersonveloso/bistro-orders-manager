export const SALON_AREA_ID = "salon" as const;

export type AreaId = string;
export type KitchenAreaId = string;

export const accessRoles = ["station", "manager", "admin"] as const;
export type AccessRole = (typeof accessRoles)[number];

export const elevatedAccessRoles = ["manager", "admin"] as const;

export const AREA_SESSION_VERSION = 1 as const;

export interface AreaSession {
  allowedAreaIds: AreaId[];
  areaId: AreaId;
  issuedAt: string;
  expiresAt: string;
  role: AccessRole;
  version: typeof AREA_SESSION_VERSION;
}

export function isAreaId(value: string): value is AreaId {
  const normalizedValue = value.trim();

  return normalizedValue.length > 0 && !isAccessRole(normalizedValue);
}

export function isSalonAreaId(value: string): value is typeof SALON_AREA_ID {
  return value === SALON_AREA_ID;
}

export function isAccessRole(value: string): value is AccessRole {
  return accessRoles.includes(value as AccessRole);
}

export function isKitchenAreaId(value: string): value is KitchenAreaId {
  return isAreaId(value) && !isSalonAreaId(value);
}

export function isKitchenArea(areaId: AreaId): areaId is KitchenAreaId {
  return !isSalonAreaId(areaId);
}

export function isElevatedAccessRole(role: AccessRole) {
  return elevatedAccessRoles.includes(role as (typeof elevatedAccessRoles)[number]);
}

export function hasAreaAccess(
  session: Pick<AreaSession, "allowedAreaIds">,
  areaId: AreaId,
) {
  return session.allowedAreaIds.includes(areaId);
}

export function canManageKitchenWithSession(
  session: Pick<AreaSession, "areaId" | "role">,
  kitchenId: KitchenAreaId,
) {
  return isElevatedAccessRole(session.role) || session.areaId === kitchenId;
}

export function getCanonicalAreaPath(areaId: AreaId) {
  return isSalonAreaId(areaId) ? "/salon" : "/";
}

export function getCanonicalKitchenOrderPath(
  orderId: string,
  kitchenId: KitchenAreaId,
) {
  return `/orders/${encodeURIComponent(orderId)}?kitchen=${kitchenId}`;
}
