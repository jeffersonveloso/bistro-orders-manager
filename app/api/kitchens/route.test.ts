import { describe, expect, it } from "vitest";

import {
  GET as getKitchensRouteExport,
  handleGetKitchens,
  handleGetKitchensRoute,
  handlePostKitchen,
  handlePostKitchensRoute,
  POST as postKitchensRouteExport,
} from "@/app/api/kitchens/route";
import type { AreaAccessRuntimeConfig } from "@/src/infrastructure/area-session";
import {
  signAreaSession,
} from "@/src/infrastructure/area-session";
import { createProductionTestContext } from "@/src/infrastructure/sqlite";
import { testKitchenIds } from "@/src/test/kitchen-test-ids";

function createRuntimeConfig(): AreaAccessRuntimeConfig {
  return {
    cookieName: "bistro_area_session",
    pins: {
      "kitchen-1": "1111",
      "kitchen-2": "2222",
      salon: "3333",
    },
    renewalWindowMs: 4 * 60 * 60 * 1000,
    renewalWindowRatio: 0.25,
    secureCookies: false,
    sessionSecret: "kitchen-route-secret",
    sessionTtlHours: 16,
    sessionTtlMs: 16 * 60 * 60 * 1000,
    sessionTtlSeconds: 16 * 60 * 60,
  };
}

function createCookieHeader(
  config: AreaAccessRuntimeConfig,
  {
    areaId,
    role,
  }: {
    areaId: "kitchen-1" | "kitchen-2" | "salon";
    role?: "station" | "manager" | "admin";
  },
) {
  return `${config.cookieName}=${signAreaSession(
    {
      areaId,
      expiresAt: "2099-12-31T23:59:59.000Z",
      issuedAt: "2026-05-24T00:00:00.000Z",
      role: role ?? "station",
      version: 1,
    },
    config,
  )}`;
}

function createGetRequest(path: string, cookieHeader?: string) {
  return new Request(`http://localhost${path}`, {
    headers: cookieHeader ? { cookie: cookieHeader } : undefined,
  });
}

function createJsonRequest(
  path: string,
  body: Record<string, unknown>,
  cookieHeader?: string,
) {
  return new Request(`http://localhost${path}`, {
    body: JSON.stringify(body),
    headers: {
      "Content-Type": "application/json",
      ...(cookieHeader ? { cookie: cookieHeader } : {}),
    },
    method: "POST",
  });
}

function setAccessRuntimeEnv(config: AreaAccessRuntimeConfig) {
  const previous = {
    BISTRO_ACCESS_PIN_ADMIN: process.env.BISTRO_ACCESS_PIN_ADMIN,
    BISTRO_ACCESS_PIN_KITCHEN_1: process.env.BISTRO_ACCESS_PIN_KITCHEN_1,
    BISTRO_ACCESS_PIN_KITCHEN_2: process.env.BISTRO_ACCESS_PIN_KITCHEN_2,
    BISTRO_ACCESS_PIN_MANAGER: process.env.BISTRO_ACCESS_PIN_MANAGER,
    BISTRO_ACCESS_PIN_SALON: process.env.BISTRO_ACCESS_PIN_SALON,
    BISTRO_ACCESS_SESSION_SECRET: process.env.BISTRO_ACCESS_SESSION_SECRET,
    BISTRO_ACCESS_SESSION_TTL_HOURS:
      process.env.BISTRO_ACCESS_SESSION_TTL_HOURS,
  };

  process.env.BISTRO_ACCESS_PIN_ADMIN = "9999";
  process.env.BISTRO_ACCESS_PIN_KITCHEN_1 = config.pins["kitchen-1"];
  process.env.BISTRO_ACCESS_PIN_KITCHEN_2 = config.pins["kitchen-2"];
  process.env.BISTRO_ACCESS_PIN_MANAGER = "4444";
  process.env.BISTRO_ACCESS_PIN_SALON = config.pins.salon;
  process.env.BISTRO_ACCESS_SESSION_SECRET = config.sessionSecret;
  process.env.BISTRO_ACCESS_SESSION_TTL_HOURS = String(config.sessionTtlHours);

  return () => {
    for (const [key, value] of Object.entries(previous)) {
      if (typeof value === "undefined") {
        delete process.env[key];
      } else {
        process.env[key] = value;
      }
    }
  };
}

describe("kitchens API route protection", () => {
  it("returns 401 for missing-session GET /api/kitchens", async () => {
    const response = await handleGetKitchensRoute(
      createGetRequest("/api/kitchens"),
      {
        config: createRuntimeConfig(),
        now: new Date("2026-05-24T12:00:00.000Z"),
      },
    );

    expect(response.status).toBe(401);
    expect(await response.json()).toBe("Unauthorized");
  });

  it("returns 403 for kitchen station access to GET /api/kitchens", async () => {
    const config = createRuntimeConfig();

    const response = await handleGetKitchensRoute(
      createGetRequest(
        "/api/kitchens",
        createCookieHeader(config, { areaId: "kitchen-1" }),
      ),
      {
        config,
        now: new Date("2026-05-24T12:00:00.000Z"),
      },
    );

    expect(response.status).toBe(403);
    expect(await response.json()).toBe("Forbidden");
  });

  it("allows manager GET /api/kitchens", async () => {
    const context = createProductionTestContext();
    const config = createRuntimeConfig();

    try {
      const response = await handleGetKitchensRoute(
        createGetRequest(
          "/api/kitchens",
          createCookieHeader(config, {
            areaId: "kitchen-1",
            role: "manager",
          }),
        ),
        {
          config,
          now: new Date("2026-05-24T12:00:00.000Z"),
          repository: context.repository,
        },
      );
      const body = await response.json();

      expect(response.status).toBe(200);
      expect(body.generatedAt).toEqual(expect.any(String));
      expect(body.kitchens).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            id: testKitchenIds.kitchen1,
            slug: "kitchen-1",
          }),
          expect.objectContaining({
            id: testKitchenIds.kitchen2,
            slug: "kitchen-2",
          }),
        ]),
      );
    } finally {
      context.close();
    }
  });

  it("allows admin POST /api/kitchens and keeps draft kitchens out of the operational list", async () => {
    const context = createProductionTestContext();
    const config = createRuntimeConfig();

    try {
      const response = await handlePostKitchensRoute(
        createJsonRequest(
          "/api/kitchens",
          {
            description: "Linha fria para sobremesas e finalizacao leve.",
            name: "Cozinha de sobremesas",
          },
          createCookieHeader(config, {
            areaId: "kitchen-2",
            role: "admin",
          }),
        ),
        {
          config,
          now: new Date("2026-05-24T12:00:00.000Z"),
          repository: context.repository,
        },
      );
      const body = await response.json();

      expect(response.status).toBe(201);
      expect(body.kitchen).toEqual(
        expect.objectContaining({
          activationStatus: "draft",
          createdByAreaId: "kitchen-2",
          createdByRole: "admin",
          name: "Cozinha de sobremesas",
          slug: "cozinha-de-sobremesas",
        }),
      );
      expect(body.kitchen.id).toMatch(
        /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i,
      );
      expect(context.repository.listManagedKitchens()).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            activationStatus: "draft",
            id: body.kitchen.id,
            slug: "cozinha-de-sobremesas",
          }),
        ]),
      );
      expect(context.repository.listKitchens()).toHaveLength(2);
    } finally {
      context.close();
    }
  });

  it("keeps the exported handlers behind elevated access", async () => {
    const config = createRuntimeConfig();
    const restore = setAccessRuntimeEnv(config);

    try {
      const getResponse = await getKitchensRouteExport(
        createGetRequest(
          "/api/kitchens",
          createCookieHeader(config, {
            areaId: "kitchen-1",
            role: "manager",
          }),
        ),
      );
      const postResponse = await postKitchensRouteExport(
        createJsonRequest(
          "/api/kitchens",
          {
            description: "Linha de apoio",
            name: "Cozinha auxiliar",
          },
          createCookieHeader(config, { areaId: "salon" }),
        ),
      );

      expect(getResponse.status).toBe(200);
      expect(postResponse.status).toBe(403);
      expect(await postResponse.json()).toBe("Forbidden");
    } finally {
      restore();
    }
  });
});

describe("kitchens API direct handlers", () => {
  it("returns the kitchen management read contract directly", async () => {
    const context = createProductionTestContext();

    try {
      const response = await handleGetKitchens({
        repository: context.repository,
      });
      const body = await response.json();

      expect(response.status).toBe(200);
      expect(body.kitchens).toHaveLength(2);
      expect(body.generatedAt).toEqual(expect.any(String));
    } finally {
      context.close();
    }
  });

  it("returns 409 when the direct create handler receives a duplicate kitchen slug", async () => {
    const context = createProductionTestContext();

    try {
      await handlePostKitchen(
        createJsonRequest("/api/kitchens", {
          description: "Linha fria",
          name: "Cozinha de sobremesas",
          slug: "cozinha-de-sobremesas",
        }),
        {
          createdByAreaId: "kitchen-1",
          createdByRole: "manager",
        },
        {
          repository: context.repository,
        },
      );

      const response = await handlePostKitchen(
        createJsonRequest("/api/kitchens", {
          description: "Nova descricao",
          name: "Outra cozinha",
          slug: "cozinha-de-sobremesas",
        }),
        {
          createdByAreaId: "kitchen-1",
          createdByRole: "manager",
        },
        {
          repository: context.repository,
        },
      );

      expect(response.status).toBe(409);
      expect(await response.json()).toBe(
        'Kitchen slug "cozinha-de-sobremesas" already exists',
      );
    } finally {
      context.close();
    }
  });
});
