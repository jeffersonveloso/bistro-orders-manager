import {
  AREA_SESSION_VERSION,
  getCanonicalAreaPath,
  getCanonicalKitchenOrderPath,
  isElevatedAccessRole,
  isKitchenArea,
  SALON_AREA_ID,
  type AccessRole,
  type AreaId,
  type AreaSession,
  type KitchenAreaId,
} from "@/src/domain/area-access";

export interface ActiveKitchenAccessArea {
  description: string;
  id: KitchenAreaId;
  name: string;
  slug: string;
}

export interface AccessAreaOption {
  areaId: AreaId;
  description: string;
  kind: "kitchen" | "salon";
  label: string;
  routeLabel: string;
  slug: string;
}

export interface AreaAccessRepository {
  listActiveKitchenAccessAreas(): ActiveKitchenAccessArea[];
  resolveActiveKitchenAccessArea(
    reference: string,
  ): ActiveKitchenAccessArea | undefined;
  validateKitchenStationPin(kitchenId: KitchenAreaId, pin: string): boolean;
}

export interface AreaAccessPolicyConfig {
  elevatedPins?: Partial<Record<Extract<AccessRole, "manager" | "admin">, string>>;
  pins?: Partial<Record<string, string>>;
  salonPin?: string;
  sessionTtlMs: number;
}

export interface AreaAccessService {
  listAccessAreas(): AccessAreaOption[];
  authenticate(areaId: AreaId, pin: string): AreaSession;
  requireElevatedAccess(
    session: AreaSession,
  ): Extract<AccessRole, "manager" | "admin">;
  requireKitchenArea(session: AreaSession): KitchenAreaId;
  requireSalonArea(session: AreaSession): void;
  resolveFocusKitchen(
    session: AreaSession,
    requestedKitchenId?: string,
  ): KitchenAreaId;
  resolveNextTarget(session: AreaSession, next?: string): string;
}

export class AreaAuthenticationError extends Error {
  readonly code = "invalid_pin";

  constructor(message = "Invalid area PIN") {
    super(message);
    this.name = "AreaAuthenticationError";
  }
}

export class AreaAuthorizationError extends Error {
  readonly code = "forbidden";

  constructor(message = "Forbidden") {
    super(message);
    this.name = "AreaAuthorizationError";
  }
}

export function createAreaAccessService(
  config: AreaAccessPolicyConfig,
  repositoryOrGetNow: AreaAccessRepository | (() => Date),
  maybeGetNow?: () => Date,
): AreaAccessService {
  const repository =
    typeof repositoryOrGetNow === "function"
      ? createPinnedAreaAccessRepository(config.pins)
      : repositoryOrGetNow;
  const getNow =
    typeof repositoryOrGetNow === "function"
      ? repositoryOrGetNow
      : maybeGetNow ?? (() => new Date());

  return {
    listAccessAreas() {
      return [
        ...repository.listActiveKitchenAccessAreas().map((kitchen) => ({
          areaId: kitchen.id,
          description: kitchen.description,
          kind: "kitchen" as const,
          label: kitchen.name,
          routeLabel: "Board da cozinha",
          slug: kitchen.slug,
        })),
        {
          areaId: SALON_AREA_ID,
          description: "Acompanhamento consolidado para atendimento e expedicao.",
          kind: "salon" as const,
          label: "Salao",
          routeLabel: "Resumo do atendimento",
          slug: SALON_AREA_ID,
        },
      ];
    },

    authenticate(areaId, pin) {
      const receivedPin = normalizePin(pin);
      const resolvedArea = resolveRequestedArea(repository, areaId);
      const salonPin = resolveSalonPin(config);

      if (!receivedPin || !resolvedArea || !salonPin) {
        throw new AreaAuthenticationError();
      }

      const elevatedRole = resolveElevatedAccessRole(config, receivedPin);

      if (elevatedRole) {
        return buildAuthenticatedSession({
          areaId: resolvedArea.areaId,
          getNow,
          role: elevatedRole,
          sessionTtlMs: config.sessionTtlMs,
          accessibleAreaIds: getAccessibleAreaIds(repository),
        });
      }

      if (resolvedArea.kind === "salon") {
        if (receivedPin !== salonPin) {
          throw new AreaAuthenticationError();
        }

        return buildAuthenticatedSession({
          areaId: SALON_AREA_ID,
          getNow,
          role: "station",
          sessionTtlMs: config.sessionTtlMs,
          accessibleAreaIds: [SALON_AREA_ID],
        });
      }

      if (!repository.validateKitchenStationPin(resolvedArea.areaId, receivedPin)) {
        throw new AreaAuthenticationError();
      }

      return buildAuthenticatedSession({
        areaId: resolvedArea.areaId,
        getNow,
        role: "station",
        sessionTtlMs: config.sessionTtlMs,
        accessibleAreaIds: [resolvedArea.areaId],
      });
    },

    requireElevatedAccess(session) {
      if (!isElevatedAccessRole(session.role)) {
        throw new AreaAuthorizationError();
      }

      return session.role as Extract<AccessRole, "manager" | "admin">;
    },

    requireKitchenArea(session) {
      if (!isKitchenArea(session.areaId)) {
        throw new AreaAuthorizationError();
      }

      const kitchen = repository.resolveActiveKitchenAccessArea(session.areaId);

      if (!kitchen) {
        throw new AreaAuthorizationError();
      }

      return kitchen.id;
    },

    requireSalonArea(session) {
      if (
        session.areaId !== SALON_AREA_ID &&
        (!isElevatedAccessRole(session.role) ||
          !hasResolvedAreaAccess(repository, session, SALON_AREA_ID))
      ) {
        throw new AreaAuthorizationError();
      }
    },

    resolveFocusKitchen(session, requestedKitchenId) {
      const kitchenId = this.requireKitchenArea(session);

      if (!requestedKitchenId || requestedKitchenId.length === 0) {
        return kitchenId;
      }

      const requestedKitchen = repository.resolveActiveKitchenAccessArea(
        requestedKitchenId,
      );

      if (!requestedKitchen) {
        throw new AreaAuthorizationError();
      }

      if (requestedKitchen.id === kitchenId) {
        return kitchenId;
      }

      if (
        isElevatedAccessRole(session.role) &&
        hasResolvedAreaAccess(repository, session, requestedKitchen.id)
      ) {
        return requestedKitchen.id;
      }

      throw new AreaAuthorizationError();
    },

    resolveNextTarget(session, next) {
      const sessionKitchenId = isKitchenArea(session.areaId)
        ? repository.resolveActiveKitchenAccessArea(session.areaId)?.id ?? null
        : null;
      const fallbackPath = getCanonicalAreaPath(
        session.areaId === SALON_AREA_ID ? SALON_AREA_ID : sessionKitchenId ?? session.areaId,
      );
      const parsedTarget = parseRelativeTarget(next);

      if (!parsedTarget) {
        return fallbackPath;
      }

      if (
        parsedTarget.pathname === "/catalog" &&
        parsedTarget.searchParams.size === 0
      ) {
        return sessionKitchenId || isElevatedAccessRole(session.role)
          ? "/catalog"
          : fallbackPath;
      }

      if (
        parsedTarget.pathname === "/kitchens" &&
        parsedTarget.searchParams.size === 0
      ) {
        return isElevatedAccessRole(session.role) ? "/kitchens" : fallbackPath;
      }

      if (
        parsedTarget.pathname === "/salon" &&
        parsedTarget.searchParams.size === 0
      ) {
        return session.areaId === SALON_AREA_ID ||
          (isElevatedAccessRole(session.role) &&
            hasResolvedAreaAccess(repository, session, SALON_AREA_ID))
          ? "/salon"
          : fallbackPath;
      }

      if (session.areaId === SALON_AREA_ID) {
        return fallbackPath;
      }

      if (parsedTarget.pathname === "/" && parsedTarget.searchParams.size === 0) {
        return "/";
      }

      if (!/^\/orders\/[^/]+$/.test(parsedTarget.pathname)) {
        return fallbackPath;
      }

      const requestedKitchenReference =
        parsedTarget.searchParams.get("kitchen") ?? undefined;
      const hasUnexpectedParams = [...parsedTarget.searchParams.keys()].some(
        (key) => key !== "kitchen",
      );

      if (hasUnexpectedParams) {
        return fallbackPath;
      }

      const requestedKitchen = requestedKitchenReference
        ? repository.resolveActiveKitchenAccessArea(requestedKitchenReference)
        : null;

      if (
        requestedKitchen &&
        requestedKitchen.id !== sessionKitchenId &&
        (!isElevatedAccessRole(session.role) ||
          !hasResolvedAreaAccess(repository, session, requestedKitchen.id))
      ) {
        return fallbackPath;
      }

      return getCanonicalKitchenOrderPath(
        parsedTarget.pathname.slice("/orders/".length),
        requestedKitchen?.id ??
          (sessionKitchenId ?? fallbackPath),
      );
    },
  };
}

function normalizePin(pin: string) {
  return pin.trim();
}

function resolveElevatedAccessRole(
  config: AreaAccessPolicyConfig,
  receivedPin: string,
): Extract<AccessRole, "manager" | "admin"> | null {
  if (!receivedPin) {
    return null;
  }

  if (config.elevatedPins?.admin?.trim() === receivedPin) {
    return "admin";
  }

  if (config.elevatedPins?.manager?.trim() === receivedPin) {
    return "manager";
  }

  return null;
}

function buildAuthenticatedSession({
  areaId,
  getNow,
  role,
  sessionTtlMs,
  accessibleAreaIds,
}: {
  areaId: AreaId;
  accessibleAreaIds: AreaId[];
  getNow: () => Date;
  role: AccessRole;
  sessionTtlMs: number;
}) {
  const issuedAt = getNow();
  const expiresAt = new Date(issuedAt.getTime() + sessionTtlMs);

  return {
    allowedAreaIds: isElevatedAccessRole(role) ? [...accessibleAreaIds] : [areaId],
    areaId,
    expiresAt: expiresAt.toISOString(),
    issuedAt: issuedAt.toISOString(),
    role,
    version: AREA_SESSION_VERSION,
  } satisfies AreaSession;
}

function getAccessibleAreaIds(repository: AreaAccessRepository) {
  return [
    ...repository.listActiveKitchenAccessAreas().map((kitchen) => kitchen.id),
    SALON_AREA_ID,
  ];
}

function resolveRequestedArea(
  repository: AreaAccessRepository,
  areaReference: string,
):
  | {
      areaId: AreaId;
      kind: "kitchen";
    }
  | {
      areaId: typeof SALON_AREA_ID;
      kind: "salon";
    }
  | null {
  const trimmedReference = areaReference.trim();

  if (trimmedReference.length === 0) {
    return null;
  }

  if (trimmedReference === SALON_AREA_ID) {
    return {
      areaId: SALON_AREA_ID,
      kind: "salon",
    };
  }

  const kitchen = repository.resolveActiveKitchenAccessArea(trimmedReference);

  if (!kitchen) {
    return null;
  }

  return {
    areaId: kitchen.id,
    kind: "kitchen",
  };
}

function resolveSalonPin(config: AreaAccessPolicyConfig) {
  const configuredSalonPin = config.salonPin?.trim();

  if (configuredSalonPin && configuredSalonPin.length > 0) {
    return configuredSalonPin;
  }

  const legacySalonPin = config.pins?.[SALON_AREA_ID]?.trim();

  return legacySalonPin && legacySalonPin.length > 0 ? legacySalonPin : null;
}

function hasResolvedAreaAccess(
  repository: AreaAccessRepository,
  session: Pick<AreaSession, "allowedAreaIds">,
  areaId: AreaId,
) {
  return session.allowedAreaIds.some(
    (candidate) => resolveAccessibleAreaId(repository, candidate) === areaId,
  );
}

function resolveAccessibleAreaId(
  repository: AreaAccessRepository,
  areaId: AreaId,
) {
  if (areaId === SALON_AREA_ID) {
    return SALON_AREA_ID;
  }

  return repository.resolveActiveKitchenAccessArea(areaId)?.id ?? areaId;
}

function createPinnedAreaAccessRepository(
  pins: AreaAccessPolicyConfig["pins"] = {},
): AreaAccessRepository {
  const kitchenAreas = Object.keys(pins)
    .filter(
      (areaId) =>
        areaId !== SALON_AREA_ID &&
        areaId !== "manager" &&
        areaId !== "admin",
    )
    .map((areaId, index) => ({
      description: "",
      id: areaId,
      name: `Cozinha ${index + 1}`,
      slug: areaId,
    }));

  return {
    listActiveKitchenAccessAreas() {
      return kitchenAreas;
    },
    resolveActiveKitchenAccessArea(reference) {
      const normalizedReference = reference.trim();

      return kitchenAreas.find(
        (kitchen) =>
          kitchen.id === normalizedReference || kitchen.slug === normalizedReference,
      );
    },
    validateKitchenStationPin(kitchenId, pin) {
      const configuredPin = pins[kitchenId];

      return typeof configuredPin === "string" && configuredPin.trim() === pin;
    },
  };
}

function parseRelativeTarget(next?: string) {
  if (typeof next !== "string") {
    return null;
  }

  const normalizedTarget = next.trim();

  if (
    normalizedTarget.length === 0 ||
    !normalizedTarget.startsWith("/") ||
    normalizedTarget.startsWith("//")
  ) {
    return null;
  }

  let parsedTarget: URL;

  try {
    parsedTarget = new URL(normalizedTarget, "http://localhost");
  } catch {
    return null;
  }

  if (
    parsedTarget.origin !== "http://localhost" ||
    parsedTarget.hash.length > 0
  ) {
    return null;
  }

  return parsedTarget;
}
