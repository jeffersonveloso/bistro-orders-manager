import { describe, expect, it } from "vitest";

import { handleGetEvents } from "@/app/api/events/route";
import type { AreaAccessService } from "@/src/application/area-access-service";
import { publishOperationalOrderChanged } from "@/src/application/operational-events";
import type { AreaSession } from "@/src/domain/area-access";
import type { AreaAccessRuntimeConfig } from "@/src/infrastructure/area-session";
import { signAreaSession } from "@/src/infrastructure/area-session";

function createRuntimeConfig(): AreaAccessRuntimeConfig {
  return {
    cookieName: "bistro_area_session",
    elevatedPins: {},
    pins: {
      "kitchen-1": "1111",
      "kitchen-2": "2222",
      salon: "3333",
    },
    renewalWindowMs: 4 * 60 * 60 * 1000,
    renewalWindowRatio: 0.25,
    secureCookies: false,
    sessionSecret: "events-secret",
    sessionTtlHours: 16,
    sessionTtlMs: 16 * 60 * 60 * 1000,
    sessionTtlSeconds: 16 * 60 * 60,
  };
}

function createCookieHeader(
  config: AreaAccessRuntimeConfig,
  areaId: "kitchen-1" | "kitchen-2" | "salon",
  overrides: Partial<AreaSession> = {},
) {
  return `${config.cookieName}=${signAreaSession(
    {
      allowedAreaIds: [areaId],
      areaId,
      expiresAt: "2099-12-31T23:59:59.000Z",
      issuedAt: "2026-05-13T00:00:00.000Z",
      role: "station",
      version: 1,
      ...overrides,
    },
    config,
  )}`;
}

function createEventsRequest(cookieHeader?: string) {
  const controller = new AbortController();
  const request = new Request("http://localhost/api/events", {
    headers: cookieHeader ? { cookie: cookieHeader } : undefined,
    signal: controller.signal,
  });

  return { controller, request };
}

async function readNextChunk(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  decoder: TextDecoder,
) {
  const { done, value } = await reader.read();

  if (done || !value) {
    return "";
  }

  return decoder.decode(value);
}

describe("GET /api/events (SSE)", () => {
  it("opens the stream and pushes operational events to an authorized area session", async () => {
    const config = createRuntimeConfig();
    const { controller, request } = createEventsRequest(
      createCookieHeader(config, "salon"),
    );

    const response = await handleGetEvents(request, {
      areaAccessService: {} as AreaAccessService,
      config,
      now: new Date("2026-05-13T12:00:00.000Z"),
    });

    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toContain(
      "text/event-stream",
    );

    const reader = response.body!.getReader();
    const decoder = new TextDecoder();

    try {
      // Bloco inicial que abre a conexao para o EventSource.
      expect(await readNextChunk(reader, decoder)).toContain(": connected");

      publishOperationalOrderChanged({ orderId: "order-42" });

      expect(await readNextChunk(reader, decoder)).toBe(
        'data: {"orderId":"order-42"}\n\n',
      );
    } finally {
      controller.abort();
      await reader.cancel();
    }
  });

  it("returns 401 without a valid area session", async () => {
    const config = createRuntimeConfig();
    const { request } = createEventsRequest();

    const response = await handleGetEvents(request, {
      areaAccessService: {} as AreaAccessService,
      config,
      now: new Date("2026-05-13T12:00:00.000Z"),
    });

    expect(response.status).toBe(401);
    expect(await response.json()).toBe("Unauthorized");
  });
});
