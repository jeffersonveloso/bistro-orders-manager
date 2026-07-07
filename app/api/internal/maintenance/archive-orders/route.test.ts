import { describe, expect, it, vi } from "vitest";

import {
  handlePostArchiveOrders,
  providerSyncSecretHeaders,
} from "@/app/api/internal/maintenance/archive-orders/route";
import { createProductionTestContext } from "@/src/infrastructure/sqlite";

function createJsonRequest(
  body: Record<string, unknown> | undefined,
  headers: Record<string, string> = {},
) {
  return new Request("http://localhost/api/internal/maintenance/archive-orders", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      ...headers,
    },
    body: typeof body === "undefined" ? undefined : JSON.stringify(body),
  });
}

describe("POST /api/internal/maintenance/archive-orders", () => {
  it("returns 401 when the internal maintenance secret is missing", async () => {
    const response = await handlePostArchiveOrders(createJsonRequest({}), {
      env: {
        BISTRO_INTERNAL_SYNC_SECRET: "sync-secret",
      } as NodeJS.ProcessEnv,
    });

    expect(response.status).toBe(401);
    expect(await response.json()).toBe("Unauthorized");
  });

  it("archives completed historical orders and returns the archived ids", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-05-13T14:00:00.000Z"));

    const context = createProductionTestContext({
      importProviderOrders: false,
    });
    const archivedOrderId = "order_archive-route-ready";
    const activeOrderId = "order_archive-route-active";
    const kitchenId = context.repository.listKitchens()[0]?.id;

    try {
      expect(kitchenId).toBeTruthy();

      context.database
        .prepare(
          `
            INSERT INTO orders (
              id,
              external_id,
              reference,
              archived_at,
              customer_name,
              local_canceled_at,
              local_canceled_by_area_id,
              local_canceled_by_role,
              local_cancellation_reason,
              waiter_name,
              source,
              created_at,
              updated_at
            )
            VALUES (?, ?, ?, NULL, NULL, NULL, NULL, NULL, NULL, NULL, ?, ?, ?)
          `,
        )
        .run(
          archivedOrderId,
          "archive-route-ready",
          "Pedido arquivavel",
          "test",
          "2026-05-12T20:00:00.000Z",
          "2026-05-12T20:10:00.000Z",
        );
      context.database
        .prepare(
          `
            INSERT INTO orders (
              id,
              external_id,
              reference,
              archived_at,
              customer_name,
              local_canceled_at,
              local_canceled_by_area_id,
              local_canceled_by_role,
              local_cancellation_reason,
              waiter_name,
              source,
              created_at,
              updated_at
            )
            VALUES (?, ?, ?, NULL, NULL, NULL, NULL, NULL, NULL, NULL, ?, ?, ?)
          `,
        )
        .run(
          activeOrderId,
          "archive-route-active",
          "Pedido ativo",
          "test",
          "2026-05-12T23:30:00.000Z",
          "2026-05-12T23:35:00.000Z",
        );
      context.database
        .prepare(
          `
            INSERT INTO kitchen_tickets (
              id,
              order_id,
              kitchen_id,
              started_at,
              provider_ready_at,
              created_at,
              updated_at
            )
            VALUES (?, ?, ?, NULL, NULL, ?, ?)
          `,
        )
        .run(
          `${archivedOrderId}__kitchen-1`,
          archivedOrderId,
          kitchenId,
          "2026-05-12T20:00:00.000Z",
          "2026-05-12T20:10:00.000Z",
        );
      context.database
        .prepare(
          `
            INSERT INTO kitchen_tickets (
              id,
              order_id,
              kitchen_id,
              started_at,
              provider_ready_at,
              created_at,
              updated_at
            )
            VALUES (?, ?, ?, ?, NULL, ?, ?)
          `,
        )
        .run(
          `${activeOrderId}__kitchen-1`,
          activeOrderId,
          kitchenId,
          "2026-05-12T23:31:00.000Z",
          "2026-05-12T23:30:00.000Z",
          "2026-05-12T23:35:00.000Z",
        );
      context.database
        .prepare(
          `
            INSERT INTO order_items (
              id,
              order_id,
              external_item_id,
              menu_item_id,
              name,
              quantity,
              notes,
              modifiers_json,
              kitchen_id,
              status,
              provider_added_at,
              provider_removed_at,
              created_at,
              updated_at
            )
            VALUES (?, ?, ?, ?, ?, 1, NULL, '[]', ?, ?, NULL, NULL, ?, ?)
          `,
        )
        .run(
          `${archivedOrderId}__item-1`,
          archivedOrderId,
          "archive-item-1",
          "iced-coffee",
          "Café gelado",
          kitchenId,
          "ready",
          "2026-05-12T20:00:00.000Z",
          "2026-05-12T20:10:00.000Z",
        );
      context.database
        .prepare(
          `
            INSERT INTO order_items (
              id,
              order_id,
              external_item_id,
              menu_item_id,
              name,
              quantity,
              notes,
              modifiers_json,
              kitchen_id,
              status,
              provider_added_at,
              provider_removed_at,
              created_at,
              updated_at
            )
            VALUES (?, ?, ?, ?, ?, 1, NULL, '[]', ?, ?, NULL, NULL, ?, ?)
          `,
        )
        .run(
          `${activeOrderId}__item-1`,
          activeOrderId,
          "active-item-1",
          "iced-coffee",
          "Café gelado",
          kitchenId,
          "in_preparation",
          "2026-05-12T23:30:00.000Z",
          "2026-05-12T23:35:00.000Z",
        );

      const response = await handlePostArchiveOrders(
        createJsonRequest(
          {},
          {
            [providerSyncSecretHeaders.reconcile]: "sync-secret",
          },
        ),
        {
          env: {
            BISTRO_INTERNAL_SYNC_SECRET: "sync-secret",
          } as NodeJS.ProcessEnv,
          repository: context.repository,
        },
      );
      const body = (await response.json()) as {
        archivedAt: string;
        archivedBefore: string;
        archivedOrderIds: string[];
      };

      expect(response.status).toBe(200);
      expect(body.archivedOrderIds).toEqual([archivedOrderId]);
      expect(body.archivedBefore).toBe("2026-05-13T03:00:00.000Z");
      expect(context.repository.listOrderAggregates().map((aggregate) => aggregate.order.id))
        .toEqual(expect.arrayContaining([activeOrderId]));
      expect(context.repository.listOrderAggregates().map((aggregate) => aggregate.order.id))
        .not.toContain(archivedOrderId);
      expect(context.repository.getOrderAggregate(archivedOrderId)?.order.archivedAt).toEqual(
        expect.any(String),
      );
    } finally {
      vi.useRealTimers();
      context.close();
    }
  });
});
