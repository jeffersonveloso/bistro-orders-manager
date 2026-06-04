import { afterEach, describe, expect, it, vi } from "vitest";

import {
  createAnotaAiCatalogAdminProvider,
  createAnotaAiProvider,
  mapAnotaOrderCheck,
  normalizeAnotaOrderSnapshot,
  normalizeProviderSnapshotToProductionInput,
  UnsupportedAnotaPayloadError,
} from "@/src/infrastructure/anota-ai-provider";

function createJsonResponse(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "Content-Type": "application/json",
    },
  });
}

function createOrderDetailResponse(overrides: Record<string, unknown> = {}) {
  return {
    success: true,
    info: {
      _id: "66b6258e890ffb00126c4233",
      check: 1,
      createdAt: "2024-08-09T14:19:58.182Z",
      updatedAt: "2024-08-09T14:20:08.107Z",
      customer: {
        name: "Teste",
      },
      waiter: {
        name: "Lia",
      },
      from: "menu-share-adm",
      salesChannel: "anotaai",
      shortReference: 1553,
      observation: "Sem açúcar",
      items: [
        {
          _id: "66b6259876994faecbf911c2",
          id: 0,
          internalId: "catalog-item-refrigerante-1l",
          name: "Refrigerante 1L",
          quantity: 1,
          externalId: "iced-coffee",
          subItems: [
            {
              name: "Sem gelo",
              quantity: 1,
              observation: "No ice",
            },
          ],
        },
      ],
      ...overrides,
    },
  };
}

function createOrderDetailResponseWithWaiterInfo() {
  return {
    success: true,
    info: {
      _id: "6a0b854f40ab3e3fc0f5b11c",
      check: 1,
      createdAt: "2026-05-18T21:31:59.622Z",
      updatedAt: "2026-05-18T21:31:59.736Z",
      customer: {
        name: "Wesley Ricardo Chalita",
        phone: null,
      },
      from: "waiter-app",
      salesChannel: "anotaai",
      shortReference: 618,
      waiter_info: {
        waiter: "6a0791269dedcadc0e3b47a1",
        waiter_name: "Wesley",
      },
      items: [
        {
          _id: "6a0b854f85ee6ade75851803",
          id: 0,
          internalId: "69fe73a2d3416d5327db3443",
          name: "Croissant de frango",
          quantity: 1,
          externalId: "cbc6b6bc-22fc-437a-aaa3-20c79605ea50",
          subItems: [],
        },
      ],
    },
  };
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("anota ai provider", () => {
  it("maps provider check codes into the expected phase 1 lifecycle buckets", () => {
    expect(mapAnotaOrderCheck(0)).toMatchObject({
      lifecycle: "pending_confirmation",
      providerStatus: "under_review",
    });
    expect(mapAnotaOrderCheck(1)).toMatchObject({
      lifecycle: "confirmed_ready",
      providerStatus: "in_production",
    });
    expect(mapAnotaOrderCheck(2)).toMatchObject({
      lifecycle: "confirmed_ready",
      providerStatus: "ready",
    });
    expect(mapAnotaOrderCheck(3)).toMatchObject({
      lifecycle: "confirmed_ready",
      providerStatus: "finalized",
    });
    expect(mapAnotaOrderCheck(4)).toMatchObject({
      lifecycle: "canceled",
      providerStatus: "canceled",
    });
    expect(mapAnotaOrderCheck(5)).toMatchObject({
      lifecycle: "canceled",
      providerStatus: "denied",
    });
    expect(mapAnotaOrderCheck(6)).toMatchObject({
      lifecycle: "canceled",
      providerStatus: "cancellation_requested",
    });
    expect(() => mapAnotaOrderCheck(9)).toThrowError(
      /phase 1 lifecycle mapping/i,
    );
  });

  it("fetches and normalizes a canonical Anota snapshot with externalID-driven items", async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      expect(String(input)).toBe(
        "https://api-parceiros.anota.ai/partnerauth/ping/get/66b6258e890ffb00126c4233",
      );
      expect(init?.headers).toMatchObject({
        Accept: "application/json",
        Authorization: "token-123",
        "Content-Type": "application/json",
      });

      return createJsonResponse(createOrderDetailResponse());
    });
    const provider = createAnotaAiProvider({
      fetch: fetchMock as typeof fetch,
      token: "token-123",
    });

    const snapshot = await provider.fetchOrderById("66b6258e890ffb00126c4233");

    expect(snapshot).toEqual(
      expect.objectContaining({
        provider: "anota_ai",
        externalOrderId: "66b6258e890ffb00126c4233",
        reference: "1553",
        customerName: "Teste",
        waiterName: "Lia",
        channel: "anotaai",
        providerStatus: "in_production",
        lifecycle: "confirmed_ready",
        providerUpdatedAt: "2024-08-09T14:20:08.107Z",
        notes: "Sem açúcar",
      }),
    );
    expect(snapshot?.items).toEqual([
      {
        externalItemId: "66b6259876994faecbf911c2",
        providerItemId: "catalog-item-refrigerante-1l",
        catalogExternalId: "iced-coffee",
        name: "Refrigerante 1L",
        quantity: 1,
        modifiers: [
          {
            name: "Sem gelo",
            notes: "No ice",
            quantity: 1,
          },
        ],
      },
    ]);
  });

  it("prefers explicit provider catalog item identifiers before falling back to the item payload id", () => {
    const snapshot = normalizeAnotaOrderSnapshot(
      createOrderDetailResponse({
        items: [
          {
            _id: "order-line-item-id",
            id: 77,
            productId: "provider-product-id",
            name: "Croissant",
            quantity: 1,
            externalId: "croissant",
            subItems: [],
          },
          {
            _id: "order-line-with-nested-item",
            name: "Brownie",
            quantity: 1,
            externalId: "brownie",
            item: {
              _id: "provider-nested-item-id",
            },
            subItems: [],
          },
        ],
      }),
    );

    expect(snapshot.items[0]?.providerItemId).toBe("provider-product-id");
    expect(snapshot.items[1]?.providerItemId).toBe("provider-nested-item-id");
  });

  it("reads waiter names from waiter_info in canonical order payloads", () => {
    const snapshot = normalizeAnotaOrderSnapshot(
      createOrderDetailResponseWithWaiterInfo(),
    );

    expect(snapshot.waiterName).toBe("Wesley");
  });

  it("marks an order as ready through the Anota order API", async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      expect(String(input)).toBe(
        "https://api-parceiros.anota.ai/partnerauth/order/ready/order-123",
      );
      expect(init?.method).toBe("POST");
      expect(init?.headers).toMatchObject({
        Accept: "application/json",
        Authorization: "token-123",
        "Content-Type": "application/json",
      });

      return createJsonResponse({
        success: true,
        message: "Pedido pronto enviado com sucesso.",
      });
    });
    const provider = createAnotaAiProvider({
      fetch: fetchMock as typeof fetch,
      token: "token-123",
    });

    await expect(provider.markOrderReady?.("order-123")).resolves.toEqual({
      status: "published",
      providerMessage: "Pedido pronto enviado com sucesso.",
    });
  });

  it("normalizes confirmed order listings into canonical snapshots consumable downstream", async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);

      if (url.endsWith("/ping/list?currentpage=1")) {
        return createJsonResponse({
          success: true,
          info: {
            docs: [
              {
                _id: "order-confirmed",
                check: 1,
                updatedAt: "2024-08-09T14:20:08.107Z",
              },
              {
                _id: "order-pending",
                check: 0,
                updatedAt: "2024-08-09T14:20:08.107Z",
              },
              {
                _id: "order-canceled",
                check: 4,
                updatedAt: "2024-08-09T14:20:08.107Z",
              },
            ],
            count: 3,
            limit: 100,
            currentpage: 1,
          },
        });
      }

      if (url.endsWith("/ping/get/order-confirmed")) {
        return createJsonResponse(
          createOrderDetailResponse({
            _id: "order-confirmed",
            shortReference: 2001,
            items: [
              {
                _id: "item-confirmed",
                id: 1,
                internalId: "catalog-item-croissant",
                name: "Croissant",
                quantity: 2,
                externalId: "croissant",
                subItems: [],
              },
            ],
          }),
        );
      }

      throw new Error(`unexpected url ${url}`);
    });
    const provider = createAnotaAiProvider({
      fetch: fetchMock as typeof fetch,
      token: "token-123",
    });

    const snapshots = await provider.listConfirmedOrders({
      limit: 5,
      updatedSince: "2024-08-09T14:00:00.000Z",
    });

    expect(snapshots).toHaveLength(1);
    expect(snapshots[0]).toEqual(
      expect.objectContaining({
        externalOrderId: "order-confirmed",
        lifecycle: "confirmed_ready",
      }),
    );
    expect(provider.toProductionInput(snapshots[0])).toEqual({
      externalId: "order-confirmed",
      reference: "2001",
      customerName: "Teste",
      waiterName: "Lia",
      channel: "anotaai",
      createdAt: "2024-08-09T14:20:08.107Z",
      items: [
        {
          externalItemId: "item-confirmed",
          menuItemId: "croissant",
          providerItemId: "catalog-item-croissant",
          providerExternalId: "croissant",
          name: "Croissant",
          quantity: 2,
          notes: undefined,
          modifiers: [],
        },
      ],
    });
  });

  it("lists provider catalog items through the catalog admin capability", async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);

      if (url.endsWith("/v2/nm-category/rest/simple-item/export/v2")) {
        return createJsonResponse({
          success: true,
          data: [
            {
              title: "Doces",
              itens: [
              {
                id: "catalog-item-1",
                title: "Club Sandwich",
                description: "Pão brioche, frango e maionese da casa.",
                external_id: "club-sandwich",
                updatedAt: "2026-05-12T12:00:00.000Z",
              },
              {
                productId: "catalog-item-2",
                title: "Bolo secreto",
                updatedAt: "2026-05-12T12:01:00.000Z",
              },
              ],
            },
          ],
        });
      }

      throw new Error(`unexpected url ${url}`);
    });
    const provider = createAnotaAiCatalogAdminProvider({
      fetch: fetchMock as typeof fetch,
      token: "token-123",
    });

    const items = await provider.listCatalogItems({
      limit: 20,
      updatedSince: "2026-05-01T00:00:00.000Z",
    });

    expect(items).toEqual([
      {
        provider: "anota_ai",
        providerItemId: "catalog-item-1",
        providerExternalId: "club-sandwich",
        name: "Club Sandwich",
        description: "Pão brioche, frango e maionese da casa.",
        updatedAt: "2026-05-12T12:00:00.000Z",
        rawPayload: {
          id: "catalog-item-1",
          title: "Club Sandwich",
          description: "Pão brioche, frango e maionese da casa.",
          external_id: "club-sandwich",
          updatedAt: "2026-05-12T12:00:00.000Z",
        },
      },
      {
        provider: "anota_ai",
        providerItemId: "catalog-item-2",
        providerExternalId: null,
        name: "Bolo secreto",
        description: null,
        updatedAt: "2026-05-12T12:01:00.000Z",
        rawPayload: {
          productId: "catalog-item-2",
          title: "Bolo secreto",
          updatedAt: "2026-05-12T12:01:00.000Z",
        },
      },
    ]);
  });

  it("publishes the external id through the Anota menu API", async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);

      if (url.endsWith("/v2/item/external-id/catalog-item-3")) {
        expect(init?.method).toBe("PUT");
        expect(init?.body).toBe(
          JSON.stringify({
            document: {
              external_id: "cappuccino",
            },
          }),
        );

        return createJsonResponse({
          success: true,
          message: "External ID atualizado com sucesso.",
        });
      }

      throw new Error(`unexpected url ${url}`);
    });
    const provider = createAnotaAiCatalogAdminProvider({
      fetch: fetchMock as typeof fetch,
      token: "token-123",
    });

    await expect(
      provider.publishExternalId({
        providerItemId: "catalog-item-3",
        externalId: "cappuccino",
      }),
    ).resolves.toEqual({
      status: "published",
      providerMessage: "External ID atualizado com sucesso.",
    });
  });

  it("flattens nested category collections returned by the catalog endpoint", async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);

      if (url.endsWith("/v2/nm-category/rest/simple-item/export/v2")) {
        return createJsonResponse({
          success: true,
          data: [
            {
              title: "Bebidas",
              itens: [
              {
                internalId: "item-cappuccino",
                name: "Cappuccino italiano 190ml",
                externalId: "cappuccino-italiano-190ml",
                updatedAt: "2026-05-12T12:03:00.000Z",
              },
              ],
            },
            {
              title: "Lanches",
              products: [
              {
                internalId: "item-misto",
                title: "Misto quente",
                external_id: "misto-quente",
                updatedAt: "2026-05-12T12:04:00.000Z",
              },
              ],
            },
          ],
        });
      }

      throw new Error(`unexpected url ${url}`);
    });
    const provider = createAnotaAiCatalogAdminProvider({
      fetch: fetchMock as typeof fetch,
      token: "token-123",
    });

    const items = await provider.listCatalogItems({ limit: 50 });

    expect(items).toEqual([
      expect.objectContaining({
        providerItemId: "item-cappuccino",
        providerExternalId: "cappuccino-italiano-190ml",
        name: "Cappuccino italiano 190ml",
      }),
      expect.objectContaining({
        providerItemId: "item-misto",
        providerExternalId: "misto-quente",
        name: "Misto quente",
      }),
    ]);
  });

  it("uses catalog externalID as menuItemId and rejects missing identifiers", () => {
    const snapshot = normalizeAnotaOrderSnapshot(
      createOrderDetailResponse({
        items: [
          {
            _id: "item-without-external-id",
            name: "Suco de laranja",
            quantity: 1,
            subItems: [],
          },
        ],
      }),
    );

    expect(snapshot.items[0]?.catalogExternalId).toBeNull();
    expect(() => normalizeProviderSnapshotToProductionInput(snapshot)).toThrowError(
      /missing catalog externalid/i,
    );
  });

  it("falls back to provider item id when the provider order line has no externalID", () => {
    const snapshot = normalizeAnotaOrderSnapshot(
      createOrderDetailResponse({
        items: [
          {
            _id: "item-with-provider-id-only",
            internalId: "provider-item-cappuccino",
            name: "Cappuccino italiano 190ml",
            quantity: 1,
            externalId: "",
            subItems: [],
          },
        ],
      }),
    );

    expect(snapshot.items[0]?.catalogExternalId).toBeNull();
    expect(snapshot.items[0]?.providerItemId).toBe("provider-item-cappuccino");
    expect(normalizeProviderSnapshotToProductionInput(snapshot)).toEqual({
      externalId: "66b6258e890ffb00126c4233",
      reference: "1553",
      customerName: "Teste",
      waiterName: "Lia",
      channel: "anotaai",
      createdAt: "2024-08-09T14:20:08.107Z",
      items: [
        {
          externalItemId: "item-with-provider-id-only",
          menuItemId: "provider-item-cappuccino",
          providerItemId: "provider-item-cappuccino",
          providerExternalId: null,
          name: "Cappuccino italiano 190ml",
          quantity: 1,
          notes: undefined,
          modifiers: [],
        },
      ],
    });
  });

  it("projects subItems into structured operational modifiers so additions remain visible in production", () => {
    const snapshot = normalizeAnotaOrderSnapshot(
      createOrderDetailResponse({
        items: [
          {
            _id: "item-with-additions",
            internalId: "provider-item-pao-de-queijo",
            name: "Pão de queijo linguiça",
            quantity: 1,
            externalId: "pao-de-queijo-linguica",
            observation: "Aquecer bem",
            subItems: [
              {
                name: "Queijo",
                quantity: 1,
              },
              {
                name: "Molho da casa",
                quantity: 2,
                observation: "Servir separado",
              },
            ],
          },
        ],
      }),
    );

    expect(normalizeProviderSnapshotToProductionInput(snapshot)).toEqual({
      externalId: "66b6258e890ffb00126c4233",
      reference: "1553",
      customerName: "Teste",
      waiterName: "Lia",
      channel: "anotaai",
      createdAt: "2024-08-09T14:20:08.107Z",
      items: [
        {
          externalItemId: "item-with-additions",
          menuItemId: "pao-de-queijo-linguica",
          providerItemId: "provider-item-pao-de-queijo",
          providerExternalId: "pao-de-queijo-linguica",
          name: "Pão de queijo linguiça",
          quantity: 1,
          notes: "Aquecer bem",
          modifiers: [
            {
              name: "Queijo",
              quantity: 1,
              notes: undefined,
            },
            {
              name: "Molho da casa",
              quantity: 2,
              notes: "Servir separado",
            },
          ],
        },
      ],
    });
  });

  it("accepts canceled canonical snapshots without an items array", () => {
    const snapshot = normalizeAnotaOrderSnapshot(
      createOrderDetailResponse({
        check: 4,
        updatedAt: "2026-05-12T18:00:00.000Z",
        items: undefined,
      }),
    );

    expect(snapshot).toEqual(
      expect.objectContaining({
        lifecycle: "canceled",
        providerStatus: "canceled",
        providerUpdatedAt: "2026-05-12T18:00:00.000Z",
      }),
    );
    expect(snapshot.items).toEqual([]);
  });

  it("surfaces descriptive failures for unsupported or incomplete provider payloads", async () => {
    const fetchMock = vi.fn(async () =>
      createJsonResponse({
        success: true,
        info: {
          _id: "broken-order",
          check: 1,
          updatedAt: "2024-08-09T14:20:08.107Z",
          items: "not-an-array",
        },
      }),
    );
    const provider = createAnotaAiProvider({
      fetch: fetchMock as typeof fetch,
      token: "token-123",
    });

    await expect(provider.fetchOrderById("broken-order")).rejects.toThrowError(
      UnsupportedAnotaPayloadError,
    );
    await expect(provider.fetchOrderById("broken-order")).rejects.toThrowError(
      /items must be an array/i,
    );
  });

  it("returns null for 404 canonical fetches and rejects list entries that cannot be fetched canonically", async () => {
    const provider404 = createAnotaAiProvider({
      fetch: vi.fn(async () => createJsonResponse({ message: "not found" }, 404)) as typeof fetch,
      token: "token-123",
    });

    await expect(provider404.fetchOrderById("missing-order")).resolves.toBeNull();

    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);

      if (url.endsWith("/ping/list?currentpage=1")) {
        return createJsonResponse({
          success: true,
          info: {
            docs: [
              {
                _id: "missing-canonical-order",
                check: 1,
                updatedAt: "2024-08-09T14:20:08.107Z",
              },
            ],
            count: 1,
            limit: 100,
            currentpage: 1,
          },
        });
      }

      if (url.endsWith("/ping/get/missing-canonical-order")) {
        return createJsonResponse({ message: "not found" }, 404);
      }

      throw new Error(`unexpected url ${url}`);
    });
    const provider = createAnotaAiProvider({
      fetch: fetchMock as typeof fetch,
      token: "token-123",
    });

    await expect(provider.listConfirmedOrders({ limit: 1 })).rejects.toThrowError(
      /canonical fetch returned no order details/i,
    );
  });

  it("handles malformed transport responses, unsuccessful envelopes, and custom list defaults", async () => {
    const malformedProvider = createAnotaAiProvider({
      fetch: vi.fn(
        async () =>
          new Response("not-json", {
            status: 200,
            headers: {
              "Content-Type": "application/json",
            },
          }),
      ) as typeof fetch,
      token: "token-123",
    });

    await expect(malformedProvider.fetchOrderById("broken-json")).rejects.toThrowError(
      /not valid json/i,
    );

    const unsuccessfulProvider = createAnotaAiProvider({
      fetch: vi.fn(async () =>
        createJsonResponse({
          success: false,
          message: "pedido indisponível",
        }),
      ) as typeof fetch,
      token: "token-123",
    });

    await expect(
      unsuccessfulProvider.fetchOrderById("unsuccessful-order"),
    ).rejects.toThrowError(/pedido indisponível/i);

    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);

      if (url.endsWith("/root/ping/list?currentpage=1")) {
        return createJsonResponse({
          success: true,
          info: {
            docs: [
              {
                _id: "stringly-typed-order",
                check: "1",
                updatedAt: "2024-08-09T14:20:08.107Z",
              },
            ],
            count: "2",
            limit: "1",
            currentpage: "1",
          },
        });
      }

      if (url.endsWith("/root/ping/list?currentpage=2")) {
        return createJsonResponse({
          success: true,
          info: {
            docs: [
              {
                _id: "stringly-typed-order-2",
                check: "2",
                updatedAt: "2024-08-09T14:21:08.107Z",
              },
            ],
            count: "2",
            limit: "1",
            currentpage: "2",
          },
        });
      }

      if (url.endsWith("/root/ping/get/stringly-typed-order")) {
        return createJsonResponse(
          createOrderDetailResponse({
            _id: "stringly-typed-order",
            items: [
              {
                _id: "string-item",
                id: 1,
                name: "Suco",
                quantity: "2",
                externalId: "orange-juice",
                subItems: null,
              },
            ],
          }),
        );
      }

      if (url.endsWith("/root/ping/get/stringly-typed-order-2")) {
        return createJsonResponse(
          createOrderDetailResponse({
            _id: "stringly-typed-order-2",
            items: [
              {
                _id: "string-item-2",
                id: 2,
                name: "Brownie",
                quantity: "1",
                external_id: "brownie",
                subItems: [],
              },
            ],
          }),
        );
      }

      throw new Error(`unexpected url ${url}`);
    });
    const provider = createAnotaAiProvider({
      baseUrl: "https://example.test/root/",
      fetch: fetchMock as typeof fetch,
      token: "token-123",
    });
    const snapshots = await provider.listConfirmedOrders({});

    expect(fetchMock).toHaveBeenCalledWith(
      expect.objectContaining({
        href: "https://example.test/root/ping/list?currentpage=1",
      }),
      expect.any(Object),
    );
    expect(fetchMock).toHaveBeenCalledWith(
      expect.objectContaining({
        href: "https://example.test/root/ping/list?currentpage=2",
      }),
      expect.any(Object),
    );
    expect(snapshots).toHaveLength(2);
    expect(provider.toProductionInput(snapshots[0]).items[0]?.quantity).toBe(2);
    expect(provider.toProductionInput(snapshots[1]).items[0]?.menuItemId).toBe(
      "brownie",
    );
    expect(() =>
      createAnotaAiProvider({
        token: "   ",
      }),
    ).toThrowError(/token is required/i);
  });

  it("accepts an empty confirmed-order page when the provider reports count zero", async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);

      if (url.endsWith("/ping/list?currentpage=1")) {
        return createJsonResponse({
          success: true,
          info: {
            docs: [],
            count: 0,
            limit: 100,
            currentpage: 1,
          },
        });
      }

      throw new Error(`unexpected url ${url}`);
    });
    const provider = createAnotaAiProvider({
      fetch: fetchMock as typeof fetch,
      token: "token-123",
    });

    await expect(provider.listConfirmedOrders({ limit: 5 })).resolves.toEqual([]);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock).toHaveBeenCalledWith(
      expect.objectContaining({
        href: "https://api-parceiros.anota.ai/partnerauth/ping/list?currentpage=1",
      }),
      expect.any(Object),
    );
  });

  it("surfaces request failures, non-object envelopes, and missing required identifiers descriptively", async () => {
    const requestFailureProvider = createAnotaAiProvider({
      fetch: vi.fn(async () =>
        createJsonResponse(
          {
            message: "falha upstream",
          },
          500,
        ),
      ) as typeof fetch,
      token: "token-123",
    });

    await expect(
      requestFailureProvider.fetchOrderById("order-500"),
    ).rejects.toThrowError(/status 500: falha upstream/i);

    const nonObjectProvider = createAnotaAiProvider({
      fetch: vi.fn(async () => createJsonResponse("not-an-object")) as typeof fetch,
      token: "token-123",
    });

    await expect(nonObjectProvider.fetchOrderById("order-string")).rejects.toThrowError(
      /response must be an object/i,
    );

    const missingIdProvider = createAnotaAiProvider({
      fetch: vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);

        if (url.endsWith("/ping/list?currentpage=1")) {
          return createJsonResponse({
            success: true,
            info: {
              docs: [
                {
                  check: 1,
                  updatedAt: "2024-08-09T14:20:08.107Z",
                },
              ],
              count: 1,
              limit: 100,
              currentpage: 1,
            },
          });
        }

        throw new Error(`unexpected url ${url}`);
      }) as typeof fetch,
      token: "token-123",
    });

    await expect(
      missingIdProvider.listConfirmedOrders({ limit: 1 }),
    ).rejects.toThrowError(/entry #1 _id is required/i);
  });
});
