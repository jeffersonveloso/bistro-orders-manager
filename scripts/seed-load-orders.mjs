import path from "node:path";

import BetterSqlite3 from "better-sqlite3";

const defaultDatabasePath = path.join(
  process.cwd(),
  "data",
  "bistro-production.sqlite",
);
const supportedScenarioCounts = new Set([200, 1000, 5000]);

const options = parseArguments(process.argv.slice(2));
const databasePath = path.resolve(
  process.cwd(),
  options.databasePath ?? process.env.BISTRO_DATABASE_PATH ?? defaultDatabasePath,
);
const prefix = options.prefix ?? `load-${options.count}`;
const db = new BetterSqlite3(databasePath);

db.pragma("foreign_keys = ON");

try {
  assertSchema(db);
  const kitchenTicketColumns = loadTableColumns(db, "kitchen_tickets");

  const kitchenMappings = loadKitchenMappings(db);

  if (kitchenMappings.length < 2) {
    throw new Error(
      "At least two active kitchens with catalog mappings are required to seed load scenarios.",
    );
  }

  const transaction = db.transaction(() => {
    db.prepare(
      `
        DELETE FROM orders
        WHERE external_id LIKE ?
      `,
    ).run(`${prefix}-%`);

    const insertOrder = db.prepare(`
      INSERT INTO orders (
        id,
        external_id,
        reference,
        customer_name,
        waiter_name,
        source,
        created_at,
        updated_at
      )
      VALUES (
        @id,
        @externalId,
        @reference,
        @customerName,
        @waiterName,
        @source,
        @createdAt,
        @updatedAt
      )
    `);
    const insertTicket = db.prepare(
      kitchenTicketColumns.has("provider_ready_at")
        ? `
            INSERT INTO kitchen_tickets (
              id,
              order_id,
              kitchen_id,
              started_at,
              provider_ready_at,
              created_at,
              updated_at
            )
            VALUES (
              @id,
              @orderId,
              @kitchenId,
              @startedAt,
              @providerReadyAt,
              @createdAt,
              @updatedAt
            )
          `
        : `
            INSERT INTO kitchen_tickets (
              id,
              order_id,
              kitchen_id,
              started_at,
              created_at,
              updated_at
            )
            VALUES (
              @id,
              @orderId,
              @kitchenId,
              @startedAt,
              @createdAt,
              @updatedAt
            )
          `,
    );
    const insertItem = db.prepare(`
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
      VALUES (
        @id,
        @orderId,
        @externalItemId,
        @menuItemId,
        @name,
        @quantity,
        @notes,
        @modifiersJson,
        @kitchenId,
        @status,
        NULL,
        NULL,
        @createdAt,
        @updatedAt
      )
    `);

    const nowMs = Date.now();
    let insertedTickets = 0;
    let insertedItems = 0;

    for (let index = 0; index < options.count; index += 1) {
      const orderNumber = String(index + 1).padStart(6, "0");
      const createdAt = new Date(
        nowMs - (options.count - index - 1) * 10_000,
      ).toISOString();
      const selectedKitchens = selectKitchensForOrder(kitchenMappings, index);
      const orderId = `${prefix}-order-${orderNumber}`;
      const externalId = `${prefix}-external-${orderNumber}`;
      const updatedAt = createdAt;

      insertOrder.run({
        createdAt,
        customerName: `Carga ${((index % 24) + 1).toString().padStart(2, "0")}`,
        externalId,
        id: orderId,
        reference: `Carga ${orderNumber}`,
        source: "load-test",
        updatedAt,
        waiterName: ["Clara", "Joana", "Rafael", "Vinicius"][index % 4],
      });

      for (const [kitchenOffset, kitchen] of selectedKitchens.entries()) {
        const ticketProfile = createTicketProfile(index, kitchenOffset);
        const ticketStartedAt =
          ticketProfile.status === "new"
            ? null
            : new Date(Date.parse(createdAt) + 60_000).toISOString();
        const ticketUpdatedAt =
          ticketProfile.status === "ready"
            ? new Date(Date.parse(createdAt) + 5 * 60_000).toISOString()
            : updatedAt;
        const ticketId = `${orderId}-ticket-${kitchen.kitchenId}`;

        insertTicket.run({
          createdAt,
          id: ticketId,
          kitchenId: kitchen.kitchenId,
          orderId,
          providerReadyAt:
            ticketProfile.status === "ready"
              ? new Date(Date.parse(createdAt) + 5 * 60_000).toISOString()
              : null,
          startedAt: ticketStartedAt,
          updatedAt: ticketUpdatedAt,
        });
        insertedTickets += 1;

        for (const [itemOffset, item] of createTicketItems(
          kitchen,
          ticketProfile.status,
          index,
        ).entries()) {
          insertItem.run({
            createdAt,
            externalItemId: `${externalId}-item-${kitchenOffset + 1}-${itemOffset + 1}`,
            id: `${ticketId}-item-${itemOffset + 1}`,
            kitchenId: kitchen.kitchenId,
            menuItemId: item.menuItemId,
            modifiersJson: JSON.stringify([]),
            name: item.menuItemName,
            notes:
              itemOffset === 0 && index % 5 === 0 ? "Sem cebola" : null,
            orderId,
            quantity: 1 + ((index + itemOffset) % 2),
            status: item.status,
            updatedAt:
              item.status === "ready"
                ? new Date(Date.parse(createdAt) + 5 * 60_000).toISOString()
                : ticketUpdatedAt,
          });
          insertedItems += 1;
        }
      }
    }

    return {
      insertedItems,
      insertedOrders: options.count,
      insertedTickets,
    };
  });

  const result = transaction();

  console.log(
    JSON.stringify(
      {
        count: options.count,
        databasePath,
        insertedItems: result.insertedItems,
        insertedOrders: result.insertedOrders,
        insertedTickets: result.insertedTickets,
        prefix,
        scenario:
          supportedScenarioCounts.has(options.count) ? "baseline" : "custom",
      },
      null,
      2,
    ),
  );
} finally {
  db.close();
}

function assertSchema(database) {
  const tables = database
    .prepare(
      `
        SELECT name
        FROM sqlite_master
        WHERE type = 'table'
      `,
    )
    .all()
    .map((row) => row.name);

  for (const tableName of ["kitchens", "menu_item_kitchen_mappings", "orders"]) {
    if (!tables.includes(tableName)) {
      throw new Error(
        `Database schema not initialized: missing table "${tableName}" in ${databasePath}.`,
      );
    }
  }
}

function loadTableColumns(database, tableName) {
  return new Set(
    database
      .prepare(`PRAGMA table_info(${tableName})`)
      .all()
      .map((row) => row.name),
  );
}

function createTicketItems(kitchen, ticketStatus, index) {
  const itemCount = 1 + ((index + kitchen.mappings.length) % 3);
  const items = [];

  for (let itemIndex = 0; itemIndex < itemCount; itemIndex += 1) {
    const mapping = kitchen.mappings[(index + itemIndex) % kitchen.mappings.length];

    items.push({
      menuItemId: mapping.menuItemId,
      menuItemName: mapping.menuItemName,
      status: resolveItemStatus(ticketStatus, itemIndex),
    });
  }

  return items;
}

function createTicketProfile(orderIndex, kitchenOffset) {
  const selector = (orderIndex + kitchenOffset) % 10;

  if (selector <= 3) {
    return { status: "new" };
  }

  if (selector <= 7) {
    return { status: "in_preparation" };
  }

  return { status: "ready" };
}

function loadKitchenMappings(database) {
  const rows = database
    .prepare(
      `
        SELECT
          kitchens.id as kitchenId,
          kitchens.name as kitchenName,
          menu_item_kitchen_mappings.menu_item_id as menuItemId,
          menu_item_kitchen_mappings.menu_item_name as menuItemName
        FROM menu_item_kitchen_mappings
        INNER JOIN kitchens
          ON kitchens.id = menu_item_kitchen_mappings.kitchen_id
        WHERE kitchens.activation_status = 'active'
        ORDER BY kitchens.name ASC, menu_item_kitchen_mappings.menu_item_name ASC
      `,
    )
    .all();
  const kitchens = new Map();

  for (const row of rows) {
    const currentKitchen = kitchens.get(row.kitchenId) ?? {
      kitchenId: row.kitchenId,
      kitchenName: row.kitchenName,
      mappings: [],
    };

    currentKitchen.mappings.push({
      menuItemId: row.menuItemId,
      menuItemName: row.menuItemName,
    });
    kitchens.set(row.kitchenId, currentKitchen);
  }

  return [...kitchens.values()].filter((kitchen) => kitchen.mappings.length > 0);
}

function parseArguments(argv) {
  const argumentsMap = new Map();

  for (let index = 0; index < argv.length; index += 1) {
    const value = argv[index];

    if (!value.startsWith("--")) {
      continue;
    }

    const nextValue = argv[index + 1];

    if (!nextValue || nextValue.startsWith("--")) {
      argumentsMap.set(value, "true");
      continue;
    }

    argumentsMap.set(value, nextValue);
    index += 1;
  }

  const count = Number.parseInt(argumentsMap.get("--count") ?? "", 10);

  if (!Number.isInteger(count) || count <= 0) {
    throw new Error("Missing required --count <positive integer> argument.");
  }

  return {
    count,
    databasePath: argumentsMap.get("--database") ?? null,
    prefix: argumentsMap.get("--prefix") ?? null,
  };
}

function resolveItemStatus(ticketStatus, itemIndex) {
  if (ticketStatus === "new") {
    return "new";
  }

  if (ticketStatus === "ready") {
    return "ready";
  }

  return itemIndex === 0 ? "in_preparation" : "new";
}

function selectKitchensForOrder(kitchenMappings, orderIndex) {
  const kitchenA = kitchenMappings[0];
  const kitchenB = kitchenMappings[1];
  const selector = orderIndex % 10;

  if (selector === 7) {
    return [kitchenA];
  }

  if (selector === 8) {
    return [kitchenB];
  }

  return orderIndex % 17 === 0
    ? [kitchenB, kitchenA]
    : [kitchenA, kitchenB];
}
