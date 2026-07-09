import { describe, expect, it, vi } from "vitest";

import { handlePostOrdersSync } from "@/app/api/orders/sync/route";
import { createProviderSyncService } from "@/src/application/provider-sync-service";
import type {
  OrderSyncProviderPort,
  ProviderSyncService,
} from "@/src/application/ports";
import type { AreaSession } from "@/src/domain/area-access";
import type { ProviderOrderSnapshot } from "@/src/domain/provider-sync";
import type { AreaAccessRuntimeConfig } from "@/src/infrastructure/area-session";
import { signAreaSession } from "@/src/infrastructure/area-session";
import { createProductionTestContext } from "@/src/infrastructure/sqlite";
import { getOperationalDayStartIso } from "@/src/lib/operational-time";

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
    sessionSecret: "route-secret",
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

function createPostRequest(
  body: Record<string, unknown> | undefined,
  cookieHeader?: string,
) {
  return new Request("http://localhost/api/orders/sync", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      ...(cookieHeader ? { cookie: cookieHeader } : {}),
    },
    body: typeof body === "undefined" ? undefined : JSON.stringify(body),
  });
}

function createSnapshot(
  externalOrderId: string,
  overrides: Partial<ProviderOrderSnapshot> = {},
): ProviderOrderSnapshot {
  const defaultUpdatedAt = new Date(
    Date.parse(getOperationalDayStartIso()) + 15 * 60_000,
  ).toISOString();

  return {
    provider: "anota_ai",
    externalOrderId,
    reference: `Pedido ${externalOrderId}`,
    customerName: "Mesa 7",
    channel: "anota-ai",
    providerStatus: "CONFIRMED",
    lifecycle: "confirmed_ready",
    providerUpdatedAt: defaultUpdatedAt,
    items: [
      {
        externalItemId: `${externalOrderId}-drink`,
        catalogExternalId: "iced-coffee",
        name: "Café gelado",
        quantity: 1,
        notes: "Sem açúcar",
        modifiers: [],
      },
      {
        externalItemId: `${externalOrderId}-bakery`,
        catalogExternalId: "croissant",
        name: "Croissant",
        quantity: 1,
        modifiers: [],
      },
    ],
    notes: "Mesa lateral",
    rawPayload: { id: externalOrderId },
    ...overrides,
  };
}

function cloneSnapshot(snapshot: ProviderOrderSnapshot) {
  return JSON.parse(JSON.stringify(snapshot)) as ProviderOrderSnapshot;
}

function createMutableSyncProvider(
  initialSnapshots: ProviderOrderSnapshot[],
): OrderSyncProviderPort & {
  setSnapshot(snapshot: ProviderOrderSnapshot): void;
} {
  const snapshots = new Map(
    initialSnapshots.map((snapshot) => [
      snapshot.externalOrderId,
      cloneSnapshot(snapshot),
    ]),
  );

  return {
    providerName() {
      return "anota_ai";
    },
    async fetchOrderById(externalOrderId) {
      const snapshot = snapshots.get(externalOrderId);

      return snapshot ? cloneSnapshot(snapshot) : null;
    },
    async listConfirmedOrders(input) {
      const updatedSince = input.updatedSince
        ? Date.parse(input.updatedSince)
        : undefined;

      return [...snapshots.values()]
        .filter((snapshot) => snapshot.lifecycle === "confirmed_ready")
        .filter((snapshot) => {
          if (typeof updatedSince !== "number") {
            return true;
          }

          return Date.parse(snapshot.providerUpdatedAt) >= updatedSince;
        })
        .map(cloneSnapshot);
    },
    toProductionInput(snapshot) {
      return {
        externalId: snapshot.externalOrderId,
        reference: snapshot.reference,
        customerName: snapshot.customerName,
        waiterName: snapshot.waiterName,
        channel: snapshot.channel,
        createdAt: snapshot.providerUpdatedAt,
        items: snapshot.items.map((item) => ({
          externalItemId: item.externalItemId,
          menuItemId: item.catalogExternalId ?? item.providerItemId ?? item.name,
          providerItemId: item.providerItemId ?? null,
          providerExternalId: item.catalogExternalId ?? null,
          name: item.name,
          notes: item.notes,
          quantity: item.quantity,
          modifiers: item.modifiers.map((modifier) => ({
            name: modifier.name,
            notes: modifier.notes,
            quantity: modifier.quantity,
          })),
        })),
      };
    },
    setSnapshot(snapshot) {
      snapshots.set(snapshot.externalOrderId, cloneSnapshot(snapshot));
    },
  };
}

describe("POST /api/orders/sync", () => {
  it("returns 401 without an authenticated kitchen session", async () => {
    const response = await handlePostOrdersSync(createPostRequest({}), {
      config: createRuntimeConfig(),
    });

    expect(response.status).toBe(401);
  });

  it("returns 403 for a salao session", async () => {
    const config = createRuntimeConfig();
    const response = await handlePostOrdersSync(
      createPostRequest({}, createCookieHeader(config, "salon")),
      { config },
    );

    expect(response.status).toBe(403);
  });

  it("reconciles the operational window by default for an authenticated kitchen", async () => {
    const config = createRuntimeConfig();
    const service: ProviderSyncService = {
      acknowledgeException: vi.fn(async () => {}),
      applyChangedException: vi.fn(async () => {}),
      handleWebhook: vi.fn(async () => ({
        eventId: null,
        exceptionId: null,
        exceptionKind: null,
        externalOrderId: null,
        orderId: null,
        outcome: "ignored",
        runId: null,
        status: "completed",
      })),
      reconcileConfirmedOrders: vi.fn(async () => ({
        errorCount: 0,
        ignored: 0,
        imported: 0,
        openedExceptions: 0,
        processed: 0,
        resolvedExceptions: 0,
        runId: "sync-run-1",
        status: "completed",
      })),
    };

    const response = await handlePostOrdersSync(
      createPostRequest({}, createCookieHeader(config, "kitchen-1")),
      { config, service },
    );

    expect(response.status).toBe(200);
    expect(service.reconcileConfirmedOrders).toHaveBeenCalledWith({
      externalOrderId: undefined,
      limit: undefined,
      provider: "anota_ai",
      updatedSince: getOperationalDayStartIso(),
    });
  });

  it("repairs metadata-only provider changes through the authenticated manual sync route", async () => {
    const config = createRuntimeConfig();
    const snapshot = createSnapshot("external-route-metadata");
    const provider = createMutableSyncProvider([snapshot]);
    const context = createProductionTestContext();
    const service = createProviderSyncService({
      provider,
      repository: context.repository,
    });

    try {
      const imported = await service.handleWebhook({
        provider: "anota_ai",
        deliveryKey: "delivery-route-metadata-1",
        eventType: "order.confirmed",
        externalOrderId: snapshot.externalOrderId,
        payload: { id: snapshot.externalOrderId },
      });

      provider.setSnapshot(
        createSnapshot("external-route-metadata", {
          customerName: "Mesa 21",
          reference: "Pedido 21-B",
          waiterName: "Bianca",
        }),
      );

      const response = await handlePostOrdersSync(
        createPostRequest(
          { externalOrderId: snapshot.externalOrderId },
          createCookieHeader(config, "kitchen-1"),
        ),
        { config, service },
      );
      const aggregate = context.repository.getOrderAggregate(imported.orderId!);
      const operationalView = context.repository
        .listOperationalOrderViews()
        .find((view) => view.orderId === imported.orderId!);

      expect(response.status).toBe(200);
      expect(aggregate?.order).toEqual(
        expect.objectContaining({
          customerName: "Mesa 21",
          reference: "Pedido 21-B",
          waiterName: "Bianca",
        }),
      );
      expect(operationalView).toEqual(
        expect.objectContaining({
          customerName: "Mesa 21",
          reference: "Pedido 21-B",
          waiterName: "Bianca",
        }),
      );
    } finally {
      context.close();
    }
  });
});
