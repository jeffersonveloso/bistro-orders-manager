import { describe, expect, it, vi } from "vitest";

import {
  handlePatchOrderItem,
  handlePatchOrderItemRoute,
} from "@/app/api/orders/[orderId]/items/[itemId]/route";
import { handlePostLocalCancelOrderRoute } from "@/app/api/orders/[orderId]/local-cancel/route";
import {
  handlePatchKitchenTicket,
  handlePatchKitchenTicketRoute,
} from "@/app/api/orders/[orderId]/tickets/[kitchenId]/route";
import type { AreaSession } from "@/src/domain/area-access";
import type { OrderSyncProviderPort } from "@/src/application/ports";
import type { ProviderOrderSnapshot } from "@/src/domain/provider-sync";
import type { AreaAccessRuntimeConfig } from "@/src/infrastructure/area-session";
import { signAreaSession } from "@/src/infrastructure/area-session";
import { defaultLegacyOperationalKitchenIds } from "@/src/infrastructure/kitchen-seeds";
import { createProductionTestContext } from "@/src/infrastructure/sqlite";

const kitchen1Id = defaultLegacyOperationalKitchenIds.kitchen1;
const kitchen2Id = defaultLegacyOperationalKitchenIds.kitchen2;

function resolveKitchenTestId(kitchenId: string) {
  if (kitchenId === "kitchen-1") {
    return kitchen1Id;
  }

  if (kitchenId === "kitchen-2") {
    return kitchen2Id;
  }

  return kitchenId;
}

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

function createPatchRequest(
  path: string,
  body: Record<string, unknown>,
  cookieHeader?: string,
) {
  return new Request(`http://localhost${path}`, {
    method: "PATCH",
    headers: {
      "Content-Type": "application/json",
      ...(cookieHeader ? { cookie: cookieHeader } : {}),
    },
    body: JSON.stringify(body),
  });
}

function createPostRequest(
  path: string,
  body: Record<string, unknown>,
  cookieHeader?: string,
) {
  return new Request(`http://localhost${path}`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      ...(cookieHeader ? { cookie: cookieHeader } : {}),
    },
    body: JSON.stringify(body),
  });
}

function createRawPatchRequest(
  path: string,
  rawBody: string,
  cookieHeader?: string,
) {
  return new Request(`http://localhost${path}`, {
    method: "PATCH",
    headers: {
      "Content-Type": "application/json",
      ...(cookieHeader ? { cookie: cookieHeader } : {}),
    },
    body: rawBody,
  });
}

function readOrderItemRow(
  context: ReturnType<typeof createProductionTestContext>,
  itemId: string,
) {
  return context.database
    .prepare(
      `
        SELECT status as status, updated_at as updatedAt
        FROM order_items
        WHERE id = ?
      `,
    )
    .get(itemId) as
    | {
        status: string;
        updatedAt: string;
      }
    | undefined;
}

function readKitchenTicketRow(
  context: ReturnType<typeof createProductionTestContext>,
  orderId: string,
  kitchenId: string,
) {
  return context.database
    .prepare(
      `
        SELECT started_at as startedAt, updated_at as updatedAt
        FROM kitchen_tickets
        WHERE order_id = ? AND kitchen_id = ?
      `,
    )
    .get(orderId, resolveKitchenTestId(kitchenId)) as
    | {
        startedAt: string | null;
        updatedAt: string;
      }
    | undefined;
}

function readLocalCancelOrderRow(
  context: ReturnType<typeof createProductionTestContext>,
  orderId: string,
) {
  return context.database
    .prepare(
      `
        SELECT
          local_canceled_at as localCanceledAt,
          local_canceled_by_area_id as localCanceledByAreaId,
          local_canceled_by_role as localCanceledByRole,
          local_cancellation_reason as localCancellationReason
        FROM orders
        WHERE id = ?
      `,
    )
    .get(orderId) as
    | {
        localCanceledAt: string | null;
        localCanceledByAreaId: string | null;
        localCanceledByRole: string | null;
        localCancellationReason: string | null;
      }
    | undefined;
}

function trackImportedProviderOrder(
  context: ReturnType<typeof createProductionTestContext>,
  {
    externalOrderId,
    importedOrderId,
    providerStatus = "in_production",
  }: {
    externalOrderId: string;
    importedOrderId: string;
    providerStatus?: string;
  },
) {
  const snapshot: ProviderOrderSnapshot = {
    provider: "anota_ai",
    externalOrderId,
    reference: `Pedido ${externalOrderId}`,
    customerName: "Mesa 1",
    channel: "anotaai",
    providerStatus,
    lifecycle: "confirmed_ready",
    providerUpdatedAt: "2026-05-13T12:00:00.000Z",
    items: [],
    rawPayload: {
      id: externalOrderId,
    },
  };

  context.repository.upsertProviderOrder({
    provider: "anota_ai",
    externalOrderId,
    providerStatus,
    lifecycle: "confirmed_ready",
    snapshotHash: `snapshot:${externalOrderId}:${providerStatus}`,
    snapshot,
    lastSeenAt: "2026-05-13T12:00:00.000Z",
    lastAppliedAt: "2026-05-13T12:00:00.000Z",
    importedOrderId,
  });
}

function createReadySyncProviderSpy(
  implementation: OrderSyncProviderPort["markOrderReady"] = vi.fn(async () => ({
    status: "published" as const,
    providerMessage: "Pedido pronto na Anota AI.",
  })),
) {
  const markOrderReady = vi.fn(implementation);
  const provider: OrderSyncProviderPort = {
    providerName() {
      return "anota_ai";
    },
    async fetchOrderById() {
      return null;
    },
    async listConfirmedOrders() {
      return [];
    },
    toProductionInput() {
      return null;
    },
    markOrderReady,
  };

  return {
    markOrderReady,
    provider,
  };
}

describe("order mutation API handlers", () => {
  it("updates a single item status", async () => {
    const context = createProductionTestContext({
      importProviderOrders: true,
    });

    try {
      const response = handlePatchOrderItem(context.repository, {
        itemId: "order_anota-101__101-1",
        orderId: "order_anota-101",
        status: "in_preparation",
      });

      expect(response.status).toBe(200);
      expect(
        context.repository
          .getOrderAggregate("order_anota-101")
          ?.items.find((item) => item.id === "order_anota-101__101-1")?.status,
      ).toBe("in_preparation");
    } finally {
      context.close();
    }
  });

  it("allows reverting the last active item back to new and clears the kitchen start marker", async () => {
    const context = createProductionTestContext({
      importProviderOrders: true,
    });
    const orderId = "order_anota-101";
    const itemId = "order_anota-101__101-1";

    try {
      const startResponse = handlePatchOrderItem(context.repository, {
        itemId,
        orderId,
        status: "in_preparation",
      });

      expect(startResponse.status).toBe(200);
      expect(readKitchenTicketRow(context, orderId, "kitchen-1")?.startedAt).toEqual(
        expect.any(String),
      );

      const revertResponse = handlePatchOrderItem(context.repository, {
        itemId,
        orderId,
        status: "new",
      });

      expect(revertResponse.status).toBe(200);
      expect(readOrderItemRow(context, itemId)?.status).toBe("new");
      expect(readKitchenTicketRow(context, orderId, "kitchen-1")?.startedAt).toBeNull();
    } finally {
      context.close();
    }
  });

  it("allows correcting a ready item back to in preparation", async () => {
    const context = createProductionTestContext({
      importProviderOrders: true,
    });
    const orderId = "order_anota-101";
    const itemId = "order_anota-101__101-3";

    try {
      const readyResponse = handlePatchOrderItem(context.repository, {
        itemId,
        orderId,
        status: "ready",
      });

      expect(readyResponse.status).toBe(200);
      expect(readOrderItemRow(context, itemId)?.status).toBe("ready");

      const correctionResponse = handlePatchOrderItem(context.repository, {
        itemId,
        orderId,
        status: "in_preparation",
      });

      expect(correctionResponse.status).toBe(200);
      expect(readOrderItemRow(context, itemId)?.status).toBe("in_preparation");
      expect(readKitchenTicketRow(context, orderId, "kitchen-2")?.startedAt).toEqual(
        expect.any(String),
      );
    } finally {
      context.close();
    }
  });

  it("returns 400 for invalid item status payloads", async () => {
    const context = createProductionTestContext({
      importProviderOrders: true,
    });

    try {
      const response = handlePatchOrderItem(context.repository, {
        itemId: "order_anota-101__101-1",
        orderId: "order_anota-101",
        status: "done",
      });

      expect(response.status).toBe(400);
      expect(await response.json()).toBe("Invalid status");
    } finally {
      context.close();
    }
  });

  it("returns 404 when the target order does not exist for an item mutation", async () => {
    const context = createProductionTestContext({
      importProviderOrders: true,
    });

    try {
      const response = handlePatchOrderItem(context.repository, {
        itemId: "order_missing__item-1",
        orderId: "order_missing",
        status: "in_preparation",
      });

      expect(response.status).toBe(404);
      expect(await response.json()).toBe("Order not found");
    } finally {
      context.close();
    }
  });

  it("returns 404 when the order exists but the requested item does not", async () => {
    const context = createProductionTestContext({
      importProviderOrders: true,
    });

    try {
      const response = handlePatchOrderItem(context.repository, {
        itemId: "order_anota-101__missing",
        orderId: "order_anota-101",
        status: "in_preparation",
      });

      expect(response.status).toBe(404);
      expect(await response.json()).toBe("Order item not found");
    } finally {
      context.close();
    }
  });

  it("returns 500 when item mutation hits an unexpected repository error", async () => {
    const context = createProductionTestContext({
      importProviderOrders: true,
    });
    const updateSpy = vi
      .spyOn(context.repository, "updateItemStatus")
      .mockImplementation(() => {
        throw new Error("sqlite closed");
      });

    try {
      const response = handlePatchOrderItem(context.repository, {
        itemId: "order_anota-101__101-1",
        orderId: "order_anota-101",
        status: "in_preparation",
      });

      expect(response.status).toBe(500);
      expect(await response.json()).toBe("Internal server error");
      expect(updateSpy).toHaveBeenCalledWith(
        "order_anota-101",
        "order_anota-101__101-1",
        "in_preparation",
      );
    } finally {
      context.close();
    }
  });

  it("starts and completes a kitchen ticket through the handler flow", async () => {
    const context = createProductionTestContext({
      importProviderOrders: true,
    });

    try {
      const startResponse = handlePatchKitchenTicket(context.repository, {
        action: "start",
        kitchenId: "kitchen-1",
        orderId: "order_anota-101",
      });
      expect(startResponse.status).toBe(200);

      const ticketAfterStart = readKitchenTicketRow(
        context,
        "order_anota-101",
        "kitchen-1",
      );
      expect(ticketAfterStart?.startedAt).toEqual(expect.any(String));

      const itemsAfterStart =
        context.repository
          .getOrderAggregate("order_anota-101")
          ?.items.filter((item) => item.kitchenId === kitchen1Id) ?? [];
      expect(itemsAfterStart.every((item) => item.status === "new")).toBe(true);

      const completeResponse = handlePatchKitchenTicket(context.repository, {
        action: "complete",
        kitchenId: "kitchen-1",
        orderId: "order_anota-101",
      });
      expect(completeResponse.status).toBe(200);

      const completedItems =
        context.repository
          .getOrderAggregate("order_anota-101")
          ?.items.filter((item) => item.kitchenId === kitchen1Id) ?? [];
      expect(completedItems.every((item) => item.status === "ready")).toBe(true);
    } finally {
      context.close();
    }
  });

  it("returns 400 for invalid kitchen ids and actions", async () => {
    const context = createProductionTestContext({
      importProviderOrders: true,
    });

    try {
      const invalidKitchenResponse = handlePatchKitchenTicket(context.repository, {
        action: "start",
        kitchenId: "kitchen-9",
        orderId: "order_anota-101",
      });
      expect(invalidKitchenResponse.status).toBe(400);
      expect(await invalidKitchenResponse.json()).toBe("Invalid kitchen");

      const invalidActionResponse = handlePatchKitchenTicket(context.repository, {
        action: "ship",
        kitchenId: "kitchen-1",
        orderId: "order_anota-101",
      });
      expect(invalidActionResponse.status).toBe(400);
      expect(await invalidActionResponse.json()).toBe("Invalid action");
    } finally {
      context.close();
    }
  });

  it("returns 404 when the target order does not exist for a kitchen ticket mutation", async () => {
    const context = createProductionTestContext({
      importProviderOrders: true,
    });
    const config = createRuntimeConfig();
    const startSpy = vi.spyOn(context.repository, "startKitchenTicket");

    try {
      const response = await handlePatchKitchenTicketRoute(
        createPatchRequest(
          "/api/orders/order_missing/tickets/kitchen-1",
          {
            action: "start",
          },
          createCookieHeader(config, "kitchen-1"),
        ),
        {
          kitchenId: "kitchen-1",
          orderId: "order_missing",
        },
        {
          config,
          now: new Date("2026-05-13T12:00:00.000Z"),
          repository: context.repository,
        },
      );

      expect(response.status).toBe(404);
      expect(await response.json()).toBe("Order not found");
      expect(startSpy).not.toHaveBeenCalled();
    } finally {
      context.close();
    }
  });

  it("returns 404 when the order exists but the requested kitchen ticket does not", async () => {
    const context = createProductionTestContext({
      importProviderOrders: true,
    });
    const config = createRuntimeConfig();
    const startSpy = vi.spyOn(context.repository, "startKitchenTicket");

    try {
      context.database
        .prepare(
          `
            DELETE FROM kitchen_tickets
            WHERE order_id = ? AND kitchen_id = ?
          `,
        )
        .run("order_anota-101", kitchen2Id);

      const response = await handlePatchKitchenTicketRoute(
        createPatchRequest(
          "/api/orders/order_anota-101/tickets/kitchen-2",
          {
            action: "start",
          },
          createCookieHeader(config, "kitchen-2"),
        ),
        {
          kitchenId: "kitchen-2",
          orderId: "order_anota-101",
        },
        {
          config,
          now: new Date("2026-05-13T12:00:00.000Z"),
          repository: context.repository,
        },
      );

      expect(response.status).toBe(404);
      expect(await response.json()).toBe("Kitchen ticket not found");
      expect(startSpy).not.toHaveBeenCalled();
    } finally {
      context.close();
    }
  });

  it("marks the tracked provider order as ready when the last pending item becomes ready", async () => {
    const context = createProductionTestContext({
      importProviderOrders: true,
    });
    const { markOrderReady, provider } = createReadySyncProviderSpy();
    const config = createRuntimeConfig();
    const orderId = "order_anota-101";
    const itemId = "order_anota-101__101-1";

    trackImportedProviderOrder(context, {
      externalOrderId: "anota-101",
      importedOrderId: orderId,
    });
    context.repository.updateItemStatus(orderId, "order_anota-101__101-2", "ready");
    context.repository.updateItemStatus(orderId, "order_anota-101__101-3", "ready");

    try {
      const response = await handlePatchOrderItemRoute(
        createPatchRequest(
          `/api/orders/${orderId}/items/${itemId}`,
          {
            status: "ready",
          },
          createCookieHeader(config, "kitchen-1"),
        ),
        {
          itemId,
          orderId,
        },
        {
          config,
          now: new Date("2026-05-13T12:00:00.000Z"),
          provider,
          repository: context.repository,
        },
      );

      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({
        ok: true,
        providerReadySync: {
          status: "published",
          reason: "provider_marked_ready",
          providerMessage: "Pedido pronto na Anota AI.",
        },
      });
      expect(markOrderReady).toHaveBeenCalledWith("anota-101");
      expect(markOrderReady).toHaveBeenCalledTimes(1);
    } finally {
      context.close();
    }
  });

  it("does not mark the tracked provider order as ready while the order still has pending work", async () => {
    const context = createProductionTestContext({
      importProviderOrders: true,
    });
    const { markOrderReady, provider } = createReadySyncProviderSpy();
    const config = createRuntimeConfig();
    const orderId = "order_anota-101";
    const itemId = "order_anota-101__101-1";

    trackImportedProviderOrder(context, {
      externalOrderId: "anota-101",
      importedOrderId: orderId,
    });

    try {
      const response = await handlePatchOrderItemRoute(
        createPatchRequest(
          `/api/orders/${orderId}/items/${itemId}`,
          {
            status: "ready",
          },
          createCookieHeader(config, "kitchen-1"),
        ),
        {
          itemId,
          orderId,
        },
        {
          config,
          now: new Date("2026-05-13T12:00:00.000Z"),
          provider,
          repository: context.repository,
        },
      );

      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({
        ok: true,
        providerReadySync: {
          status: "skipped",
          reason: "order_not_ready",
        },
      });
      expect(markOrderReady).not.toHaveBeenCalled();
    } finally {
      context.close();
    }
  });

  it("marks the tracked provider order as ready when completing the final kitchen ticket", async () => {
    const context = createProductionTestContext({
      importProviderOrders: true,
    });
    const { markOrderReady, provider } = createReadySyncProviderSpy();
    const config = createRuntimeConfig();
    const orderId = "order_anota-105";

    trackImportedProviderOrder(context, {
      externalOrderId: "anota-105",
      importedOrderId: orderId,
    });

    try {
      const response = await handlePatchKitchenTicketRoute(
        createPatchRequest(
          `/api/orders/${orderId}/tickets/kitchen-1`,
          {
            action: "complete",
          },
          createCookieHeader(config, "kitchen-1"),
        ),
        {
          kitchenId: "kitchen-1",
          orderId,
        },
        {
          config,
          now: new Date("2026-05-13T12:00:00.000Z"),
          provider,
          repository: context.repository,
        },
      );

      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({
        ok: true,
        providerReadySync: {
          status: "published",
          reason: "provider_marked_ready",
          providerMessage: "Pedido pronto na Anota AI.",
        },
      });
      expect(markOrderReady).toHaveBeenCalledWith("anota-105");
      expect(markOrderReady).toHaveBeenCalledTimes(1);
    } finally {
      context.close();
    }
  });

  it("keeps the local completion applied even if the provider ready call fails", async () => {
    const context = createProductionTestContext({
      importProviderOrders: true,
    });
    const { markOrderReady, provider } = createReadySyncProviderSpy(
      vi.fn(async () => {
        throw new Error("upstream unavailable");
      }),
    );
    const config = createRuntimeConfig();
    const orderId = "order_anota-105";

    trackImportedProviderOrder(context, {
      externalOrderId: "anota-105",
      importedOrderId: orderId,
    });

    try {
      const response = await handlePatchKitchenTicketRoute(
        createPatchRequest(
          `/api/orders/${orderId}/tickets/kitchen-1`,
          {
            action: "complete",
          },
          createCookieHeader(config, "kitchen-1"),
        ),
        {
          kitchenId: "kitchen-1",
          orderId,
        },
        {
          config,
          now: new Date("2026-05-13T12:00:00.000Z"),
          provider,
          repository: context.repository,
        },
      );

      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({
        ok: true,
        providerReadySync: {
          status: "failed",
          reason: "provider_request_failed",
          providerMessage: "upstream unavailable",
        },
      });
      expect(markOrderReady).toHaveBeenCalledWith("anota-105");
      expect(
        context.repository
          .getOrderAggregate(orderId)
          ?.items.every((item) => item.status === "ready"),
      ).toBe(true);
    } finally {
      context.close();
    }
  });
});

describe("protected order mutation routes", () => {
  it("returns 403 for PATCH /api/orders/[orderId]/tickets/kitchen-2 from a kitchen-1 session before any ticket mutation runs", async () => {
    const context = createProductionTestContext({
      importProviderOrders: true,
    });
    const config = createRuntimeConfig();
    const orderId = "order_anota-101";
    const beforeStatuses =
      context.repository
        .getOrderAggregate(orderId)
        ?.items.filter((item) => item.kitchenId === kitchen2Id)
        .map((item) => ({ id: item.id, status: item.status })) ?? [];
    const startSpy = vi.spyOn(context.repository, "startKitchenTicket");

    try {
      const response = await handlePatchKitchenTicketRoute(
        createPatchRequest(
          `/api/orders/${orderId}/tickets/kitchen-2`,
          {
            action: "start",
          },
          createCookieHeader(config, "kitchen-1"),
        ),
        {
          kitchenId: "kitchen-2",
          orderId,
        },
        {
          config,
          now: new Date("2026-05-13T12:00:00.000Z"),
          repository: context.repository,
        },
      );

      expect(response.status).toBe(403);
      expect(await response.json()).toBe("Forbidden");
      expect(startSpy).not.toHaveBeenCalled();
      expect(
        context.repository
          .getOrderAggregate(orderId)
          ?.items.filter((item) => item.kitchenId === kitchen2Id)
          .map((item) => ({ id: item.id, status: item.status })),
      ).toEqual(beforeStatuses);
    } finally {
      context.close();
    }
  });

  it("returns 403 for PATCH /api/orders/[orderId]/items/[itemId] when the authenticated kitchen does not own the item", async () => {
    const context = createProductionTestContext({
      importProviderOrders: true,
    });
    const config = createRuntimeConfig();
    const orderId = "order_anota-101";
    const itemId = "order_anota-101__101-3";
    const beforeRow = readOrderItemRow(context, itemId);
    const updateSpy = vi.spyOn(context.repository, "updateItemStatus");

    try {
      const response = await handlePatchOrderItemRoute(
        createPatchRequest(
          `/api/orders/${orderId}/items/${itemId}`,
          {
            status: "in_preparation",
          },
          createCookieHeader(config, "kitchen-1"),
        ),
        {
          itemId,
          orderId,
        },
        {
          config,
          now: new Date("2026-05-13T12:00:00.000Z"),
          repository: context.repository,
        },
      );

      expect(response.status).toBe(403);
      expect(await response.json()).toBe("Forbidden");
      expect(updateSpy).not.toHaveBeenCalled();
      expect(readOrderItemRow(context, itemId)).toEqual(beforeRow);
    } finally {
      context.close();
    }
  });

  it("returns 404 for PATCH /api/orders/[orderId]/items/[itemId] when the order does not exist", async () => {
    const context = createProductionTestContext({
      importProviderOrders: true,
    });
    const config = createRuntimeConfig();
    const updateSpy = vi.spyOn(context.repository, "updateItemStatus");

    try {
      const response = await handlePatchOrderItemRoute(
        createPatchRequest(
          "/api/orders/order_missing/items/order_missing__item-1",
          {
            status: "in_preparation",
          },
          createCookieHeader(config, "kitchen-1"),
        ),
        {
          itemId: "order_missing__item-1",
          orderId: "order_missing",
        },
        {
          config,
          now: new Date("2026-05-13T12:00:00.000Z"),
          repository: context.repository,
        },
      );

      expect(response.status).toBe(404);
      expect(await response.json()).toBe("Order not found");
      expect(updateSpy).not.toHaveBeenCalled();
    } finally {
      context.close();
    }
  });

  it("returns 404 for PATCH /api/orders/[orderId]/items/[itemId] when the item does not exist", async () => {
    const context = createProductionTestContext({
      importProviderOrders: true,
    });
    const config = createRuntimeConfig();
    const updateSpy = vi.spyOn(context.repository, "updateItemStatus");

    try {
      const response = await handlePatchOrderItemRoute(
        createPatchRequest(
          "/api/orders/order_anota-101/items/order_anota-101__missing",
          {
            status: "in_preparation",
          },
          createCookieHeader(config, "kitchen-1"),
        ),
        {
          itemId: "order_anota-101__missing",
          orderId: "order_anota-101",
        },
        {
          config,
          now: new Date("2026-05-13T12:00:00.000Z"),
          repository: context.repository,
        },
      );

      expect(response.status).toBe(404);
      expect(await response.json()).toBe("Order item not found");
      expect(updateSpy).not.toHaveBeenCalled();
    } finally {
      context.close();
    }
  });

  it.each([
    {
      cookieHeader: undefined,
      label: "missing session",
    },
    {
      cookieHeader: "bistro_area_session=invalid",
      label: "invalid session",
    },
  ])(
    "returns 401 for ticket and item mutations with a $label",
    async ({ cookieHeader }) => {
      const context = createProductionTestContext({
        importProviderOrders: true,
      });
      const config = createRuntimeConfig();
      const startSpy = vi.spyOn(context.repository, "startKitchenTicket");
      const updateSpy = vi.spyOn(context.repository, "updateItemStatus");

      try {
        const ticketResponse = await handlePatchKitchenTicketRoute(
          createPatchRequest(
            "/api/orders/order_anota-101/tickets/kitchen-1",
            {
              action: "start",
            },
            cookieHeader,
          ),
          {
            kitchenId: "kitchen-1",
            orderId: "order_anota-101",
          },
          {
            config,
            now: new Date("2026-05-13T12:00:00.000Z"),
            repository: context.repository,
          },
        );
        const itemResponse = await handlePatchOrderItemRoute(
          createPatchRequest(
            "/api/orders/order_anota-101/items/order_anota-101__101-1",
            {
              status: "in_preparation",
            },
            cookieHeader,
          ),
          {
            itemId: "order_anota-101__101-1",
            orderId: "order_anota-101",
          },
          {
            config,
            now: new Date("2026-05-13T12:00:00.000Z"),
            repository: context.repository,
          },
        );

        expect(ticketResponse.status).toBe(401);
        expect(await ticketResponse.json()).toBe("Unauthorized");
        expect(itemResponse.status).toBe(401);
        expect(await itemResponse.json()).toBe("Unauthorized");
        expect(startSpy).not.toHaveBeenCalled();
        expect(updateSpy).not.toHaveBeenCalled();
      } finally {
        context.close();
      }
    },
  );

  it("returns 400 for malformed JSON on protected ticket and item mutations", async () => {
    const context = createProductionTestContext({
      importProviderOrders: true,
    });
    const config = createRuntimeConfig();
    const cookieHeader = createCookieHeader(config, "kitchen-1");

    try {
      const ticketResponse = await handlePatchKitchenTicketRoute(
        createRawPatchRequest(
          "/api/orders/order_anota-101/tickets/kitchen-1",
          '{"action":',
          cookieHeader,
        ),
        {
          kitchenId: "kitchen-1",
          orderId: "order_anota-101",
        },
        {
          config,
          now: new Date("2026-05-13T12:00:00.000Z"),
          repository: context.repository,
        },
      );
      const itemResponse = await handlePatchOrderItemRoute(
        createRawPatchRequest(
          "/api/orders/order_anota-101/items/order_anota-101__101-1",
          '{"status":',
          cookieHeader,
        ),
        {
          itemId: "order_anota-101__101-1",
          orderId: "order_anota-101",
        },
        {
          config,
          now: new Date("2026-05-13T12:00:00.000Z"),
          repository: context.repository,
        },
      );

      expect(ticketResponse.status).toBe(400);
      expect(await ticketResponse.json()).toBe("Invalid JSON body");
      expect(itemResponse.status).toBe(400);
      expect(await itemResponse.json()).toBe("Invalid JSON body");
    } finally {
      context.close();
    }
  });

  it("allows a manager session to operate the other kitchen ticket", async () => {
    const context = createProductionTestContext({
      importProviderOrders: true,
    });
    const config = createRuntimeConfig();

    try {
      const response = await handlePatchKitchenTicketRoute(
        createPatchRequest(
          "/api/orders/order_anota-101/tickets/kitchen-2",
          {
            action: "start",
          },
          createCookieHeader(config, "kitchen-1", {
            allowedAreaIds: ["kitchen-1", "kitchen-2", "salon"],
            role: "manager",
          }),
        ),
        {
          kitchenId: "kitchen-2",
          orderId: "order_anota-101",
        },
        {
          config,
          now: new Date("2026-05-13T12:00:00.000Z"),
          repository: context.repository,
        },
      );

      expect(response.status).toBe(200);
      expect(
        readKitchenTicketRow(context, "order_anota-101", "kitchen-2")?.startedAt,
      ).toEqual(expect.any(String));
    } finally {
      context.close();
    }
  });

  it("allows a manager session to update an item in the other kitchen", async () => {
    const context = createProductionTestContext({
      importProviderOrders: true,
    });
    const config = createRuntimeConfig();
    const itemId = "order_anota-101__101-3";

    try {
      const response = await handlePatchOrderItemRoute(
        createPatchRequest(
          `/api/orders/order_anota-101/items/${itemId}`,
          {
            status: "in_preparation",
          },
          createCookieHeader(config, "kitchen-1", {
            allowedAreaIds: ["kitchen-1", "kitchen-2", "salon"],
            role: "manager",
          }),
        ),
        {
          itemId,
          orderId: "order_anota-101",
        },
        {
          config,
          now: new Date("2026-05-13T12:00:00.000Z"),
          repository: context.repository,
        },
      );

      expect(response.status).toBe(200);
      expect(readOrderItemRow(context, itemId)?.status).toBe("in_preparation");
    } finally {
      context.close();
    }
  });

  it("allows only elevated sessions to remove an order from the flow locally", async () => {
    const context = createProductionTestContext({
      importProviderOrders: true,
    });
    const config = createRuntimeConfig();

    try {
      const forbiddenResponse = await handlePostLocalCancelOrderRoute(
        createPostRequest(
          "/api/orders/order_anota-101/local-cancel",
          {
            reason: "Cliente cancelou no balcão.",
          },
          createCookieHeader(config, "kitchen-1"),
        ),
        {
          orderId: "order_anota-101",
        },
        {
          config,
          now: new Date("2026-05-13T12:00:00.000Z"),
          repository: context.repository,
        },
      );

      expect(forbiddenResponse.status).toBe(403);
      expect(await forbiddenResponse.json()).toBe("Forbidden");

      const successResponse = await handlePostLocalCancelOrderRoute(
        createPostRequest(
          "/api/orders/order_anota-101/local-cancel",
          {
            reason: "Cliente cancelou no balcão.",
          },
          createCookieHeader(config, "kitchen-1", {
            allowedAreaIds: ["kitchen-1", "kitchen-2", "salon"],
            role: "manager",
          }),
        ),
        {
          orderId: "order_anota-101",
        },
        {
          config,
          now: new Date("2026-05-13T12:00:00.000Z"),
          repository: context.repository,
        },
      );

      expect(successResponse.status).toBe(200);
      expect(readLocalCancelOrderRow(context, "order_anota-101")).toEqual(
        expect.objectContaining({
          localCanceledAt: expect.any(String),
          localCanceledByAreaId: "kitchen-1",
          localCanceledByRole: "manager",
          localCancellationReason: "Cliente cancelou no balcão.",
        }),
      );
    } finally {
      context.close();
    }
  });
});
