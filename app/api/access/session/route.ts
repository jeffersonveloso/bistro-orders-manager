import {
  AreaAuthenticationError,
  type AreaAccessRepository,
  createAreaAccessService,
  type AreaAccessService,
} from "@/src/application/area-access-service";
import {
  AreaAccessConfigurationError,
  createAreaSessionCookie,
  loadAreaAccessRuntimeConfig,
  shouldUseSecureAreaCookies,
  type AreaAccessRuntimeConfig,
} from "@/src/infrastructure/area-session";
import { getProductionRepository } from "@/src/infrastructure/sqlite";
import {
  areaAccessConfigurationResponse,
} from "@/app/api/_lib/area-access-route";
import {
  jsonNoStore,
  normalizeOptionalString,
  readJsonObject,
} from "@/app/api/_lib/provider-sync-route";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export interface AccessSessionRouteDependencies {
  areaAccessRepository?: AreaAccessRepository;
  areaAccessService?: AreaAccessService;
  config?: AreaAccessRuntimeConfig;
  env?: NodeJS.ProcessEnv;
  now?: Date;
}

export async function POST(request: Request) {
  return handlePostAccessSession(request);
}

export async function handlePostAccessSession(
  request: Request,
  dependencies: AccessSessionRouteDependencies = {},
) {
  const bodyResult = await readJsonObject(request);

  if (!bodyResult.ok) {
    return bodyResult.response;
  }

  const parsedLoginRequest = parseLoginRequest(bodyResult.value);

  if (!parsedLoginRequest.ok) {
    return jsonNoStore("Invalid access payload", { status: 400 });
  }

  let runtime: {
    areaAccessService: AreaAccessService;
    config: AreaAccessRuntimeConfig;
  };

  try {
    const now = dependencies.now ?? new Date();
    const config =
      dependencies.config ?? loadAreaAccessRuntimeConfig(dependencies.env);

    runtime = {
      areaAccessService:
        dependencies.areaAccessService ??
        createAreaAccessService(
          config,
          dependencies.areaAccessRepository ?? getProductionRepository(),
          () => now,
        ),
      config,
    };
  } catch (error) {
    if (error instanceof AreaAccessConfigurationError) {
      return areaAccessConfigurationResponse(error.message);
    }

    throw error;
  }

  try {
    const session = runtime.areaAccessService.authenticate(
      parsedLoginRequest.value.areaId,
      parsedLoginRequest.value.pin,
    );
    const redirectTo = runtime.areaAccessService.resolveNextTarget(
      session,
      parsedLoginRequest.value.next,
    );

    return jsonNoStore(
      {
        areaId: session.areaId,
        redirectTo,
      },
      {
        headers: {
          "Set-Cookie": createAreaSessionCookie(session, {
            ...runtime.config,
            secureCookies: shouldUseSecureAreaCookies(
              request,
              runtime.config.secureCookies,
            ),
          }),
        },
      },
    );
  } catch (error) {
    if (error instanceof AreaAuthenticationError) {
      const isKnownArea = runtime.areaAccessService
        .listAccessAreas()
        .some(
          (area) =>
            area.areaId === parsedLoginRequest.value.areaId ||
            area.slug === parsedLoginRequest.value.areaId,
        );

      if (!isKnownArea) {
        return jsonNoStore("Invalid access payload", { status: 400 });
      }

      return jsonNoStore("Invalid area PIN", { status: 401 });
    }

    throw error;
  }
}

function parseLoginRequest(body: Record<string, unknown>) {
  const areaId = normalizeOptionalString(body.areaId);
  const pin = typeof body.pin === "string" ? body.pin : undefined;
  const next = normalizeOptionalString(body.next);

  if (!areaId || typeof pin !== "string" || pin.trim().length === 0) {
    return { ok: false } as const;
  }

  return {
    ok: true,
    value: {
      areaId,
      next,
      pin,
    },
  } as const;
}
