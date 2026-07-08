import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

import BetterSqlite3 from "better-sqlite3";

import type {
  OperationalOrderViewRecord,
  OperationalOrderAggregateScope,
  OrderProviderPort,
  ProductionRepository,
  ProviderSyncRepository,
} from "@/src/application/ports";
import type { AreaAccessRepository } from "@/src/application/area-access-service";
import type { CatalogMappingRepository } from "@/src/application/catalog-mapping-service";
import type { KitchenManagementRepository } from "@/src/application/kitchen-management-service";
import { publishOperationalOrderChanged } from "@/src/application/operational-events";
import { syncOrders } from "@/src/application/order-sync-service";
import {
  getDashboardData,
  type BoardTicketCard,
  type SalonSummaryOrder,
} from "@/src/application/production-service";
import {
  type Kitchen,
  type KitchenId,
  type KitchenTicketRecord,
  type MenuItemKitchenMapping,
  type OrderAggregate,
  type OrderItemModifierRecord,
  type OrderItemRecord,
  type OrderRecord,
} from "@/src/domain/production";
import {
  parseProviderName,
  parseProviderOrderLifecycle,
  parseSyncTrigger,
  providerEventProcessStatuses,
  providerOrderLifecycles,
  syncExceptionKinds,
  syncExceptionStatuses,
  syncTriggers,
  syncRunStatuses,
  type ProviderCatalogItem,
  type ProviderEventRecord,
  type ProviderName,
  type ProviderOrderState,
  type SyncExceptionRecord,
  type SyncRunRecord,
} from "@/src/domain/provider-sync";
import type { SplitOrderResult } from "@/src/domain/split-order-service";
import {
  createMockOrderProvider,
  listMockKitchenMappings,
} from "@/src/infrastructure/mock-order-provider";
import {
  getDefaultOperationalKitchenByReference,
  getLegacyOperationalKitchenSeedByLegacyId,
  legacyOperationalKitchenSeeds,
} from "@/src/infrastructure/kitchen-seeds";
import { parseOrderSyncProviderMode } from "@/src/infrastructure/order-provider-factory";

type SqliteDatabase = InstanceType<typeof BetterSqlite3>;
export type SqliteProductionRepository = ProductionRepository &
  ProviderSyncRepository &
  CatalogMappingRepository &
  KitchenManagementRepository &
  AreaAccessRepository;

export interface ProviderEventRow {
  id: string;
  provider: string;
  deliveryKey: string;
  eventType: string;
  externalOrderId: string | null;
  payloadJson: string;
  receivedAt: string;
  processedAt: string | null;
  processStatus: string;
  syncRunId: string | null;
  errorCode: string | null;
  errorMessage: string | null;
}

interface OperationalOrderViewPayload {
  boardCards: BoardTicketCard[];
  salonSummary: SalonSummaryOrder;
}

interface OperationalOrderViewRow
  extends Omit<OperationalOrderViewRecord, "hasOpenSyncException"> {
  hasOpenSyncException: number;
}

export interface SyncRunRow {
  id: string;
  provider: string;
  trigger: string;
  status: string;
  startedAt: string;
  finishedAt: string | null;
  candidateCount: number;
  importedCount: number;
  ignoredCount: number;
  exceptionCount: number;
  errorCount: number;
}

export interface ProviderOrderRow {
  provider: string;
  externalOrderId: string;
  providerStatus: string;
  lifecycle: string;
  snapshotHash: string;
  normalizedJson: string;
  lastSeenAt: string;
  lastAppliedAt: string | null;
  importedOrderId: string | null;
}

export interface ProviderCatalogItemRow {
  provider: string;
  providerItemId: string;
  providerExternalId: string | null;
  name: string;
  description: string | null;
  updatedAt: string;
  rawPayloadJson: string;
}

export interface SyncExceptionRow {
  id: string;
  provider: string;
  externalOrderId: string | null;
  orderId: string | null;
  sourceEventId: string | null;
  kind: string;
  status: string;
  summary: string;
  detailsJson: string;
  detectedAt: string;
  lastSeenAt: string;
  acknowledgedAt: string | null;
  acknowledgedVia: string | null;
  resolvedAt: string | null;
  resolvedVia: string | null;
  resolutionNote: string | null;
}

const DATA_DIRECTORY = path.join(process.cwd(), "data");
const DEFAULT_DATABASE_PATH = path.join(
  DATA_DIRECTORY,
  "bistro-production.sqlite",
);

function getConfiguredDatabasePath() {
  const configuredPath = process.env.BISTRO_DATABASE_PATH;

  if (!configuredPath) {
    return DEFAULT_DATABASE_PATH;
  }

  return path.isAbsolute(configuredPath)
    ? configuredPath
    : path.join(/* turbopackIgnore: true */ process.cwd(), configuredPath);
}

let database: SqliteDatabase | undefined;
let repository: SqliteProductionRepository | undefined;

function createDatabase(databasePath: string) {
  if (databasePath !== ":memory:") {
    fs.mkdirSync(path.dirname(databasePath), { recursive: true });
  }

  const db = new BetterSqlite3(databasePath);
  db.pragma("journal_mode = WAL");
  db.pragma("foreign_keys = ON");
  db.pragma("synchronous = NORMAL");
  db.pragma("busy_timeout = 5000");

  return db;
}

function hashStationPin(pin: string) {
  const salt = crypto.randomBytes(16).toString("hex");
  const derivedKey = crypto
    .scryptSync(pin, salt, 64)
    .toString("hex");

  return `scrypt:${salt}:${derivedKey}`;
}

function verifyStationPin(pin: string, storedHash: string | null) {
  if (!storedHash) {
    return false;
  }

  const [algorithm, salt, storedDigest] = storedHash.split(":");

  if (
    algorithm !== "scrypt" ||
    !salt ||
    !storedDigest ||
    storedDigest.length === 0
  ) {
    return false;
  }

  const derivedKey = crypto
    .scryptSync(pin, salt, 64)
    .toString("hex");
  const expectedBuffer = Buffer.from(storedDigest, "hex");
  const receivedBuffer = Buffer.from(derivedKey, "hex");

  if (expectedBuffer.length !== receivedBuffer.length) {
    return false;
  }

  return crypto.timingSafeEqual(expectedBuffer, receivedBuffer);
}

function isUuidLike(value: string) {
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(
    value,
  );
}

function normalizeKitchenSlug(value: string) {
  return value
    .trim()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

function migrate(db: SqliteDatabase) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS kitchens (
      id TEXT PRIMARY KEY,
      slug TEXT NOT NULL UNIQUE,
      name TEXT NOT NULL,
      description TEXT NOT NULL,
      activation_status TEXT NOT NULL DEFAULT 'active' CHECK(activation_status IN ('active', 'draft')),
      station_pin_hash TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT,
      created_by_area_id TEXT,
      created_by_role TEXT
    );

    CREATE TABLE IF NOT EXISTS menu_item_kitchen_mappings (
      menu_item_id TEXT PRIMARY KEY,
      menu_item_name TEXT NOT NULL,
      kitchen_id TEXT NOT NULL REFERENCES kitchens(id)
    );

    CREATE TABLE IF NOT EXISTS orders (
      id TEXT PRIMARY KEY,
      external_id TEXT NOT NULL UNIQUE,
      reference TEXT NOT NULL,
      archived_at TEXT,
      customer_name TEXT,
      local_canceled_at TEXT,
      local_canceled_by_area_id TEXT,
      local_canceled_by_role TEXT,
      local_cancellation_reason TEXT,
      waiter_name TEXT,
      source TEXT NOT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS kitchen_tickets (
      id TEXT PRIMARY KEY,
      order_id TEXT NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
      kitchen_id TEXT NOT NULL REFERENCES kitchens(id),
      started_at TEXT,
      provider_ready_at TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      UNIQUE(order_id, kitchen_id)
    );

    CREATE TABLE IF NOT EXISTS order_items (
      id TEXT PRIMARY KEY,
      order_id TEXT NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
      external_item_id TEXT NOT NULL,
      menu_item_id TEXT NOT NULL,
      name TEXT NOT NULL,
      quantity INTEGER NOT NULL,
      notes TEXT,
      modifiers_json TEXT,
      kitchen_id TEXT NOT NULL REFERENCES kitchens(id),
      status TEXT NOT NULL CHECK(status IN ('new', 'in_preparation', 'ready')),
      provider_added_at TEXT,
      provider_removed_at TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      UNIQUE(order_id, external_item_id)
    );

    CREATE TABLE IF NOT EXISTS operational_order_views (
      order_id TEXT PRIMARY KEY REFERENCES orders(id) ON DELETE CASCADE,
      external_order_id TEXT NOT NULL,
      reference TEXT NOT NULL,
      customer_name TEXT,
      waiter_name TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      order_status TEXT NOT NULL CHECK(order_status IN ('new', 'in_progress', 'partially_ready', 'ready_to_serve', 'canceled')),
      has_open_sync_exception INTEGER NOT NULL CHECK(has_open_sync_exception IN (0, 1)),
      primary_kitchen_id TEXT,
      payload_json TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS sync_runs (
      id TEXT PRIMARY KEY,
      provider TEXT NOT NULL,
      trigger TEXT NOT NULL CHECK(trigger IN ('webhook', 'reconciliation', 'replay')),
      status TEXT NOT NULL CHECK(status IN ('running', 'completed', 'failed')),
      started_at TEXT NOT NULL,
      finished_at TEXT,
      candidate_count INTEGER NOT NULL DEFAULT 0,
      imported_count INTEGER NOT NULL DEFAULT 0,
      ignored_count INTEGER NOT NULL DEFAULT 0,
      exception_count INTEGER NOT NULL DEFAULT 0,
      error_count INTEGER NOT NULL DEFAULT 0
    );

    CREATE TABLE IF NOT EXISTS provider_events (
      id TEXT PRIMARY KEY,
      provider TEXT NOT NULL,
      delivery_key TEXT NOT NULL,
      event_type TEXT NOT NULL,
      external_order_id TEXT,
      payload_json TEXT NOT NULL,
      received_at TEXT NOT NULL,
      processed_at TEXT,
      process_status TEXT NOT NULL CHECK(process_status IN ('received', 'processed', 'failed')),
      sync_run_id TEXT REFERENCES sync_runs(id),
      error_code TEXT,
      error_message TEXT,
      UNIQUE(provider, delivery_key)
    );

    CREATE TABLE IF NOT EXISTS provider_orders (
      provider TEXT NOT NULL,
      external_order_id TEXT NOT NULL,
      provider_status TEXT NOT NULL,
      lifecycle TEXT NOT NULL CHECK(lifecycle IN ('pending_confirmation', 'confirmed_ready', 'canceled')),
      snapshot_hash TEXT NOT NULL,
      normalized_json TEXT NOT NULL,
      last_seen_at TEXT NOT NULL,
      last_applied_at TEXT,
      imported_order_id TEXT REFERENCES orders(id),
      PRIMARY KEY (provider, external_order_id)
    );

    CREATE TABLE IF NOT EXISTS provider_catalog_items (
      provider TEXT NOT NULL,
      provider_item_id TEXT NOT NULL,
      provider_external_id TEXT,
      name TEXT NOT NULL,
      description TEXT,
      updated_at TEXT NOT NULL,
      raw_payload_json TEXT NOT NULL,
      PRIMARY KEY (provider, provider_item_id)
    );

    CREATE TABLE IF NOT EXISTS order_sync_exceptions (
      id TEXT PRIMARY KEY,
      provider TEXT NOT NULL,
      external_order_id TEXT,
      order_id TEXT REFERENCES orders(id),
      source_event_id TEXT REFERENCES provider_events(id),
      kind TEXT NOT NULL CHECK(kind IN ('missing_mapping', 'changed_externally', 'canceled_externally', 'ingestion_failed')),
      status TEXT NOT NULL CHECK(status IN ('open', 'acknowledged', 'resolved')),
      summary TEXT NOT NULL,
      details_json TEXT NOT NULL,
      detected_at TEXT NOT NULL,
      last_seen_at TEXT NOT NULL,
      acknowledged_at TEXT,
      acknowledged_via TEXT,
      resolved_at TEXT,
      resolved_via TEXT,
      resolution_note TEXT
    );

  `);

  ensureProviderMappingColumns(db);
  ensureProviderCatalogItemColumns(db);
  ensureOrderMetadataColumns(db);
  ensureKitchenManagementColumns(db);
  ensureKitchenTicketMetadataColumns(db);
  ensureOrderItemMetadataColumns(db);

  // Os indices sao criados apos o backfill de colunas (ensure*Columns) porque
  // alguns referenciam colunas adicionadas por ALTER TABLE em bases antigas
  // (ex.: orders.archived_at, provider_catalog_items.provider_external_id).
  // Um CREATE TABLE IF NOT EXISTS nao altera tabelas ja existentes, entao criar
  // esses indices antes do backfill quebraria com "no such column".
  db.exec(`
    CREATE INDEX IF NOT EXISTS idx_provider_events_external_order_id
      ON provider_events(provider, external_order_id);
    CREATE INDEX IF NOT EXISTS idx_provider_events_sync_run_id
      ON provider_events(sync_run_id);
    CREATE INDEX IF NOT EXISTS idx_sync_runs_provider_started_at
      ON sync_runs(provider, started_at DESC);
    CREATE INDEX IF NOT EXISTS idx_provider_orders_imported_order_id
      ON provider_orders(imported_order_id);
    CREATE INDEX IF NOT EXISTS idx_provider_catalog_items_provider_external_id
      ON provider_catalog_items(provider, provider_external_id);
    CREATE INDEX IF NOT EXISTS idx_provider_catalog_items_updated_at
      ON provider_catalog_items(updated_at DESC);
    CREATE INDEX IF NOT EXISTS idx_order_sync_exceptions_status_order
      ON order_sync_exceptions(status, order_id, last_seen_at DESC);
    CREATE INDEX IF NOT EXISTS idx_order_sync_exceptions_provider_lookup
      ON order_sync_exceptions(provider, kind, external_order_id, order_id, last_seen_at DESC);
    CREATE INDEX IF NOT EXISTS idx_orders_created_at
      ON orders(created_at DESC);
    CREATE INDEX IF NOT EXISTS idx_orders_archived_updated
      ON orders(archived_at, updated_at DESC);
    CREATE INDEX IF NOT EXISTS idx_orders_updated_at
      ON orders(updated_at DESC);
    CREATE INDEX IF NOT EXISTS idx_kitchen_tickets_kitchen_updated
      ON kitchen_tickets(kitchen_id, updated_at DESC);
    CREATE INDEX IF NOT EXISTS idx_order_items_order_kitchen
      ON order_items(order_id, kitchen_id);
    CREATE INDEX IF NOT EXISTS idx_order_items_order_status
      ON order_items(order_id, status);
    CREATE INDEX IF NOT EXISTS idx_order_items_kitchen_status_updated
      ON order_items(kitchen_id, status, updated_at DESC);
    CREATE INDEX IF NOT EXISTS idx_operational_order_views_created_at
      ON operational_order_views(created_at ASC, order_id ASC);
    CREATE INDEX IF NOT EXISTS idx_operational_order_views_status_created
      ON operational_order_views(order_status, created_at ASC);
  `);
}

function ensureProviderMappingColumns(db: SqliteDatabase) {
  const columns = db
    .prepare("PRAGMA table_info(menu_item_kitchen_mappings)")
    .all() as Array<{ name: string }>;
  const hasProviderCatalogId = columns.some(
    (column) => column.name === "provider_catalog_id",
  );
  const hasProviderItemId = columns.some(
    (column) => column.name === "provider_item_id",
  );
  const hasProviderExternalId = columns.some(
    (column) => column.name === "provider_external_id",
  );

  if (!hasProviderCatalogId) {
    db.exec(`
      ALTER TABLE menu_item_kitchen_mappings
      ADD COLUMN provider_catalog_id TEXT
    `);
  }

  if (!hasProviderItemId) {
    db.exec(`
      ALTER TABLE menu_item_kitchen_mappings
      ADD COLUMN provider_item_id TEXT
    `);
  }

  if (!hasProviderExternalId) {
    db.exec(`
      ALTER TABLE menu_item_kitchen_mappings
      ADD COLUMN provider_external_id TEXT
    `);
  }

  db.exec(`
    UPDATE menu_item_kitchen_mappings
    SET provider_external_id = provider_catalog_id
    WHERE provider_external_id IS NULL
      AND provider_catalog_id IS NOT NULL
  `);

  collapseDuplicateMenuItemMappings(db);

  db.exec(`
    CREATE UNIQUE INDEX IF NOT EXISTS idx_menu_item_kitchen_mappings_provider_catalog_id
      ON menu_item_kitchen_mappings(provider_catalog_id)
      WHERE provider_catalog_id IS NOT NULL
  `);

  db.exec(`
    CREATE UNIQUE INDEX IF NOT EXISTS idx_menu_item_kitchen_mappings_provider_item_id
      ON menu_item_kitchen_mappings(provider_item_id)
      WHERE provider_item_id IS NOT NULL
  `);

  db.exec(`
    CREATE UNIQUE INDEX IF NOT EXISTS idx_menu_item_kitchen_mappings_provider_external_id
      ON menu_item_kitchen_mappings(provider_external_id)
      WHERE provider_external_id IS NOT NULL
  `);

  db.exec(`
    CREATE UNIQUE INDEX IF NOT EXISTS idx_menu_item_kitchen_mappings_menu_item_name
      ON menu_item_kitchen_mappings(menu_item_name COLLATE NOCASE)
  `);

}

function ensureProviderCatalogItemColumns(db: SqliteDatabase) {
  const columns = db
    .prepare("PRAGMA table_info(provider_catalog_items)")
    .all() as Array<{ name: string }>;
  const hasDescription = columns.some((column) => column.name === "description");

  if (!hasDescription) {
    db.exec(`
      ALTER TABLE provider_catalog_items
      ADD COLUMN description TEXT
    `);
  }
}

function ensureOrderMetadataColumns(db: SqliteDatabase) {
  const columns = db
    .prepare("PRAGMA table_info(orders)")
    .all() as Array<{ name: string }>;
  const hasLocalCanceledAt = columns.some(
    (column) => column.name === "local_canceled_at",
  );
  const hasLocalCanceledByAreaId = columns.some(
    (column) => column.name === "local_canceled_by_area_id",
  );
  const hasLocalCanceledByRole = columns.some(
    (column) => column.name === "local_canceled_by_role",
  );
  const hasLocalCancellationReason = columns.some(
    (column) => column.name === "local_cancellation_reason",
  );
  const hasArchivedAt = columns.some((column) => column.name === "archived_at");
  const hasWaiterName = columns.some((column) => column.name === "waiter_name");

  if (!hasLocalCanceledAt) {
    db.exec(`
      ALTER TABLE orders
      ADD COLUMN local_canceled_at TEXT
    `);
  }

  if (!hasLocalCanceledByAreaId) {
    db.exec(`
      ALTER TABLE orders
      ADD COLUMN local_canceled_by_area_id TEXT
    `);
  }

  if (!hasLocalCanceledByRole) {
    db.exec(`
      ALTER TABLE orders
      ADD COLUMN local_canceled_by_role TEXT
    `);
  }

  if (!hasLocalCancellationReason) {
    db.exec(`
      ALTER TABLE orders
      ADD COLUMN local_cancellation_reason TEXT
    `);
  }

  if (!hasArchivedAt) {
    db.exec(`
      ALTER TABLE orders
      ADD COLUMN archived_at TEXT
    `);
  }

  if (!hasWaiterName) {
    db.exec(`
      ALTER TABLE orders
      ADD COLUMN waiter_name TEXT
    `);
  }
}

function ensureKitchenManagementColumns(db: SqliteDatabase) {
  const columns = db
    .prepare("PRAGMA table_info(kitchens)")
    .all() as Array<{ name: string }>;
  const hasActivationStatus = columns.some(
    (column) => column.name === "activation_status",
  );
  const hasSlug = columns.some((column) => column.name === "slug");
  const hasStationPinHash = columns.some(
    (column) => column.name === "station_pin_hash",
  );
  const hasCreatedAt = columns.some((column) => column.name === "created_at");
  const hasUpdatedAt = columns.some((column) => column.name === "updated_at");
  const hasCreatedByAreaId = columns.some(
    (column) => column.name === "created_by_area_id",
  );
  const hasCreatedByRole = columns.some(
    (column) => column.name === "created_by_role",
  );

  if (
    !hasSlug ||
    !hasStationPinHash ||
    !hasActivationStatus ||
    !hasCreatedAt ||
    !hasUpdatedAt ||
    !hasCreatedByAreaId ||
    !hasCreatedByRole
  ) {
    rebuildKitchenSchema(db, columns);
  } else {
    importManagedKitchenRowsIntoKitchens(db);
    db.exec(`
      UPDATE kitchens
      SET
        activation_status = COALESCE(activation_status, 'active'),
        created_at = COALESCE(created_at, updated_at, '2026-05-24T00:00:00.000Z'),
        updated_at = COALESCE(updated_at, created_at, '2026-05-24T00:00:00.000Z')
    `);
    backfillDefaultOperationalKitchenPins(db);
  }

  db.exec(`
    CREATE UNIQUE INDEX IF NOT EXISTS idx_kitchens_slug
      ON kitchens(slug);
  `);
}

interface LegacyKitchenRow {
  activationStatus: "active" | "draft";
  createdAt: string | null;
  createdByAreaId: string | null;
  createdByRole: string | null;
  description: string;
  id: string;
  name: string;
  stationPinHash?: string | null;
  updatedAt: string | null;
}

interface NormalizedKitchenRow {
  activationStatus: "active" | "draft";
  aliases: string[];
  createdAt: string;
  createdByAreaId: string | null;
  createdByRole: string | null;
  description: string;
  id: string;
  name: string;
  slug: string;
  stationPinHash: string | null;
  updatedAt: string;
}

function rebuildKitchenSchema(
  db: SqliteDatabase,
  columns: Array<{ name: string }>,
) {
  const timestampFallback = "2026-05-24T00:00:00.000Z";
  const hasLegacyColumn = (columnName: string) =>
    columns.some((column) => column.name === columnName);
  const kitchenTicketColumns = db
    .prepare("PRAGMA table_info(kitchen_tickets)")
    .all() as Array<{ name: string }>;
  const hasKitchenTicketColumn = (columnName: string) =>
    kitchenTicketColumns.some((column) => column.name === columnName);
  const orderItemColumns = db
    .prepare("PRAGMA table_info(order_items)")
    .all() as Array<{ name: string }>;
  const hasOrderItemColumn = (columnName: string) =>
    orderItemColumns.some((column) => column.name === columnName);
  const legacyRows = db
    .prepare(
      `
        SELECT
          id,
          name,
          description,
          ${hasLegacyColumn("activation_status") ? "activation_status" : "'active'"} as activationStatus,
          ${hasLegacyColumn("created_at") ? "created_at" : "NULL"} as createdAt,
          ${hasLegacyColumn("updated_at") ? "updated_at" : "NULL"} as updatedAt,
          ${hasLegacyColumn("created_by_area_id") ? "created_by_area_id" : "NULL"} as createdByAreaId,
          ${hasLegacyColumn("created_by_role") ? "created_by_role" : "NULL"} as createdByRole,
          NULL as stationPinHash
        FROM kitchens
      `,
    )
    .all() as LegacyKitchenRow[];
  const normalizedRows = normalizeKitchenRows({
    managedRows: readManagedKitchenRows(db),
    rows: legacyRows,
    timestampFallback,
  });
  const aliasToKitchenId = buildKitchenAliasLookup(normalizedRows);
  const knownKitchenIds = new Set(normalizedRows.map((row) => row.id));
  const mappingRows = db
    .prepare(
      `
        SELECT
          menu_item_id as menuItemId,
          menu_item_name as menuItemName,
          kitchen_id as kitchenId,
          provider_catalog_id as providerCatalogId,
          provider_item_id as providerItemId,
          provider_external_id as providerExternalId
        FROM menu_item_kitchen_mappings
      `,
    )
    .all() as Array<{
    kitchenId: string;
    menuItemId: string;
    menuItemName: string;
    providerCatalogId?: string | null;
    providerExternalId?: string | null;
    providerItemId?: string | null;
  }>;
  const ticketRows = db
    .prepare(
      `
        SELECT
          id,
          order_id as orderId,
          kitchen_id as kitchenId,
          ${hasKitchenTicketColumn("started_at") ? "started_at" : "NULL"} as startedAt,
          ${hasKitchenTicketColumn("provider_ready_at") ? "provider_ready_at" : "NULL"} as providerReadyAt,
          created_at as createdAt,
          updated_at as updatedAt
        FROM kitchen_tickets
      `,
    )
    .all() as Array<{
    createdAt: string;
    id: string;
    kitchenId: string;
    orderId: string;
    providerReadyAt: string | null;
    startedAt: string | null;
    updatedAt: string;
  }>;
  const itemRows = db
    .prepare(
      `
        SELECT
          id,
          order_id as orderId,
          external_item_id as externalItemId,
          menu_item_id as menuItemId,
          name,
          quantity,
          notes,
          ${hasOrderItemColumn("modifiers_json") ? "modifiers_json" : "NULL"} as modifiersJson,
          kitchen_id as kitchenId,
          status,
          ${hasOrderItemColumn("provider_added_at") ? "provider_added_at" : "NULL"} as providerAddedAt,
          ${hasOrderItemColumn("provider_removed_at") ? "provider_removed_at" : "NULL"} as providerRemovedAt,
          created_at as createdAt,
          updated_at as updatedAt
        FROM order_items
      `,
    )
    .all() as Array<{
    createdAt: string;
    externalItemId: string;
    id: string;
    kitchenId: string;
    menuItemId: string;
    modifiersJson: string | null;
    name: string;
    notes: string | null;
    orderId: string;
    providerAddedAt: string | null;
    providerRemovedAt: string | null;
    quantity: number;
    status: string;
    updatedAt: string;
  }>;

  db.exec("PRAGMA foreign_keys = OFF");

  const rebuild = db.transaction(() => {
    db.exec(`
      CREATE TABLE kitchens_new (
        id TEXT PRIMARY KEY,
        slug TEXT NOT NULL UNIQUE,
        name TEXT NOT NULL,
        description TEXT NOT NULL,
        activation_status TEXT NOT NULL DEFAULT 'active' CHECK(activation_status IN ('active', 'draft')),
        station_pin_hash TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        created_by_area_id TEXT,
        created_by_role TEXT
      );

      CREATE TABLE menu_item_kitchen_mappings_new (
        menu_item_id TEXT PRIMARY KEY,
        menu_item_name TEXT NOT NULL,
        kitchen_id TEXT NOT NULL REFERENCES kitchens_new(id),
        provider_catalog_id TEXT,
        provider_item_id TEXT,
        provider_external_id TEXT
      );

      CREATE TABLE kitchen_tickets_new (
        id TEXT PRIMARY KEY,
        order_id TEXT NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
        kitchen_id TEXT NOT NULL REFERENCES kitchens_new(id),
        started_at TEXT,
        provider_ready_at TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        UNIQUE(order_id, kitchen_id)
      );

      CREATE TABLE order_items_new (
        id TEXT PRIMARY KEY,
        order_id TEXT NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
        external_item_id TEXT NOT NULL,
        menu_item_id TEXT NOT NULL,
        name TEXT NOT NULL,
        quantity INTEGER NOT NULL,
        notes TEXT,
        modifiers_json TEXT,
        kitchen_id TEXT NOT NULL REFERENCES kitchens_new(id),
        status TEXT NOT NULL CHECK(status IN ('new', 'in_preparation', 'ready')),
        provider_added_at TEXT,
        provider_removed_at TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        UNIQUE(order_id, external_item_id)
      );
    `);

    const insertKitchen = db.prepare(`
      INSERT INTO kitchens_new (
        id,
        slug,
        name,
        description,
        activation_status,
        station_pin_hash,
        created_at,
        updated_at,
        created_by_area_id,
        created_by_role
      )
      VALUES (
        @id,
        @slug,
        @name,
        @description,
        @activationStatus,
        @stationPinHash,
        @createdAt,
        @updatedAt,
        @createdByAreaId,
        @createdByRole
      )
    `);
    const insertMapping = db.prepare(`
      INSERT INTO menu_item_kitchen_mappings_new (
        menu_item_id,
        menu_item_name,
        kitchen_id,
        provider_catalog_id,
        provider_item_id,
        provider_external_id
      )
      VALUES (
        @menuItemId,
        @menuItemName,
        @kitchenId,
        @providerCatalogId,
        @providerItemId,
        @providerExternalId
      )
    `);
    const insertTicket = db.prepare(`
      INSERT INTO kitchen_tickets_new (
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
    `);
    const insertItem = db.prepare(`
      INSERT INTO order_items_new (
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
        @providerAddedAt,
        @providerRemovedAt,
        @createdAt,
        @updatedAt
      )
    `);

    for (const row of normalizedRows) {
      insertKitchen.run(row);
    }

    for (const row of mappingRows) {
      insertMapping.run({
        ...row,
        kitchenId: resolveMigratedKitchenId({
          aliasToKitchenId,
          knownKitchenIds,
          reference: row.kitchenId,
        }),
        providerCatalogId: row.providerCatalogId ?? null,
        providerItemId: row.providerItemId ?? null,
        providerExternalId: row.providerExternalId ?? null,
      });
    }

    for (const row of ticketRows) {
      insertTicket.run({
        ...row,
        id: `${row.orderId}__${resolveMigratedKitchenId({
          aliasToKitchenId,
          knownKitchenIds,
          reference: row.kitchenId,
        })}`,
        kitchenId: resolveMigratedKitchenId({
          aliasToKitchenId,
          knownKitchenIds,
          reference: row.kitchenId,
        }),
      });
    }

    for (const row of itemRows) {
      insertItem.run({
        ...row,
        kitchenId: resolveMigratedKitchenId({
          aliasToKitchenId,
          knownKitchenIds,
          reference: row.kitchenId,
        }),
      });
    }

    db.exec(`
      DROP TABLE menu_item_kitchen_mappings;
      ALTER TABLE menu_item_kitchen_mappings_new RENAME TO menu_item_kitchen_mappings;
      DROP TABLE kitchen_tickets;
      ALTER TABLE kitchen_tickets_new RENAME TO kitchen_tickets;
      DROP TABLE order_items;
      ALTER TABLE order_items_new RENAME TO order_items;
      DROP TABLE kitchens;
      ALTER TABLE kitchens_new RENAME TO kitchens;
      DROP TABLE IF EXISTS managed_kitchens;
    `);
  });

  try {
    rebuild();
  } finally {
    db.exec("PRAGMA foreign_keys = ON");
  }
}

function readManagedKitchenRows(db: SqliteDatabase) {
  const managedKitchenTable = db
    .prepare(
      `
        SELECT name
        FROM sqlite_master
        WHERE type = 'table' AND name = 'managed_kitchens'
      `,
    )
    .get() as { name: string } | undefined;

  if (!managedKitchenTable) {
    return [] as Array<LegacyKitchenRow & { slug: string }>;
  }

  return db
    .prepare(
      `
        SELECT
          id,
          name,
          description,
          'draft' as activationStatus,
          created_at as createdAt,
          updated_at as updatedAt,
          created_by_area_id as createdByAreaId,
          created_by_role as createdByRole,
          slug,
          NULL as stationPinHash
        FROM managed_kitchens
      `,
    )
    .all() as Array<LegacyKitchenRow & { slug: string }>;
}

function importManagedKitchenRowsIntoKitchens(db: SqliteDatabase) {
  const managedRows = readManagedKitchenRows(db);

  if (managedRows.length === 0) {
    return;
  }

  const existingSlugs = new Set(
    (
      db.prepare(`SELECT slug FROM kitchens`).all() as Array<{ slug: string }>
    ).map((row) => row.slug),
  );
  const insertKitchen = db.prepare(`
    INSERT INTO kitchens (
      id,
      slug,
      name,
      description,
      activation_status,
      station_pin_hash,
      created_at,
      updated_at,
      created_by_area_id,
      created_by_role
    )
    VALUES (
      @id,
      @slug,
      @name,
      @description,
      @activationStatus,
      NULL,
      @createdAt,
      @updatedAt,
      @createdByAreaId,
      @createdByRole
    )
    ON CONFLICT(id) DO NOTHING
  `);

  for (const row of managedRows) {
    if (existingSlugs.has(row.slug)) {
      continue;
    }

    insertKitchen.run({
      activationStatus: "draft",
      createdAt: row.createdAt ?? row.updatedAt ?? "2026-05-24T00:00:00.000Z",
      createdByAreaId: row.createdByAreaId,
      createdByRole: row.createdByRole,
      description: row.description,
      id: isUuidLike(row.id) ? row.id : crypto.randomUUID(),
      name: row.name,
      slug: row.slug,
      updatedAt: row.updatedAt ?? row.createdAt ?? "2026-05-24T00:00:00.000Z",
    });
  }

  db.exec(`DROP TABLE IF EXISTS managed_kitchens`);
}

function backfillDefaultOperationalKitchenPins(db: SqliteDatabase) {
  const updatePin = db.prepare(`
    UPDATE kitchens
    SET
      slug = COALESCE(NULLIF(slug, ''), @slug),
      name = COALESCE(NULLIF(name, ''), @name),
      description = COALESCE(NULLIF(description, ''), @description),
      station_pin_hash = COALESCE(station_pin_hash, @stationPinHash),
      activation_status = 'active'
    WHERE id = @id OR slug = @slug
  `);

  for (const kitchen of legacyOperationalKitchenSeeds) {
    updatePin.run({
      description: kitchen.description,
      id: kitchen.id,
      name: kitchen.name,
      slug: kitchen.slug,
      stationPinHash: hashStationPin(resolveLegacySeedPin(kitchen.legacyId)),
    });
  }
}

function normalizeKitchenRows({
  managedRows,
  rows,
  timestampFallback,
}: {
  managedRows: Array<LegacyKitchenRow & { slug?: string }>;
  rows: LegacyKitchenRow[];
  timestampFallback: string;
}) {
  const normalizedRows: NormalizedKitchenRow[] = [];
  const usedSlugs = new Set<string>();

  for (const row of rows) {
    const legacySeed = getLegacyOperationalKitchenSeedByLegacyId(row.id);
    const createdAt = row.createdAt ?? row.updatedAt ?? timestampFallback;
    const updatedAt = row.updatedAt ?? row.createdAt ?? timestampFallback;
    const baseSlug = legacySeed?.slug ??
      normalizeKitchenSlug(row.id) ??
      normalizeKitchenSlug(row.name) ??
      `kitchen-${normalizedRows.length + 1}`;
    const slug = uniqueKitchenSlug(baseSlug, usedSlugs);
    const id = legacySeed?.id ?? (isUuidLike(row.id) ? row.id : crypto.randomUUID());

    normalizedRows.push({
      activationStatus: row.activationStatus === "draft" ? "draft" : "active",
      aliases: [row.id, slug, id].filter((value, index, values) => values.indexOf(value) === index),
      createdAt,
      createdByAreaId: row.createdByAreaId,
      createdByRole: row.createdByRole,
      description: row.description || legacySeed?.description || slug,
      id,
      name: row.name || legacySeed?.name || slug,
      slug,
      stationPinHash:
        row.stationPinHash ??
        (legacySeed ? hashStationPin(resolveLegacySeedPin(legacySeed.legacyId)) : null),
      updatedAt,
    });
  }

  for (const row of managedRows) {
    const rowSlug = typeof row.slug === "string" ? row.slug : normalizeKitchenSlug(row.id);
    const slug = uniqueKitchenSlug(rowSlug, usedSlugs);

    if (normalizedRows.some((kitchen) => kitchen.slug === slug)) {
      continue;
    }

    const createdAt = row.createdAt ?? row.updatedAt ?? timestampFallback;
    const updatedAt = row.updatedAt ?? row.createdAt ?? timestampFallback;
    const id = isUuidLike(row.id) ? row.id : crypto.randomUUID();

    normalizedRows.push({
      activationStatus: "draft",
      aliases: [row.id, rowSlug, id].filter((value, index, values) => values.indexOf(value) === index),
      createdAt,
      createdByAreaId: row.createdByAreaId,
      createdByRole: row.createdByRole,
      description: row.description,
      id,
      name: row.name,
      slug,
      stationPinHash: null,
      updatedAt,
    });
  }

  return normalizedRows;
}

function buildKitchenAliasLookup(rows: NormalizedKitchenRow[]) {
  const lookup = new Map<string, string>();

  for (const row of rows) {
    for (const alias of row.aliases) {
      lookup.set(alias, row.id);
    }
  }

  return lookup;
}

function resolveMigratedKitchenId({
  aliasToKitchenId,
  knownKitchenIds,
  reference,
}: {
  aliasToKitchenId: Map<string, string>;
  knownKitchenIds: Set<string>;
  reference: string;
}) {
  return aliasToKitchenId.get(reference) ??
    (knownKitchenIds.has(reference) ? reference : reference);
}

function uniqueKitchenSlug(baseSlug: string, usedSlugs: Set<string>) {
  const normalizedBaseSlug = baseSlug.length > 0 ? baseSlug : "kitchen";
  let candidate = normalizedBaseSlug;
  let suffix = 2;

  while (usedSlugs.has(candidate)) {
    candidate = `${normalizedBaseSlug}-${suffix}`;
    suffix += 1;
  }

  usedSlugs.add(candidate);

  return candidate;
}

function resolveLegacySeedPin(legacyId: string) {
  if (legacyId === "kitchen-1") {
    return process.env.BISTRO_ACCESS_PIN_KITCHEN_1?.trim() ||
      legacyOperationalKitchenSeeds[0].defaultStationPin;
  }

  if (legacyId === "kitchen-2") {
    return process.env.BISTRO_ACCESS_PIN_KITCHEN_2?.trim() ||
      legacyOperationalKitchenSeeds[1].defaultStationPin;
  }

  return getLegacyOperationalKitchenSeedByLegacyId(legacyId)?.defaultStationPin ?? "0000";
}

function ensureKitchenTicketMetadataColumns(db: SqliteDatabase) {
  const columns = db
    .prepare("PRAGMA table_info(kitchen_tickets)")
    .all() as Array<{ name: string }>;
  const hasStartedAt = columns.some((column) => column.name === "started_at");
  const hasProviderReadyAt = columns.some(
    (column) => column.name === "provider_ready_at",
  );

  if (!hasStartedAt) {
    db.exec(`
      ALTER TABLE kitchen_tickets
      ADD COLUMN started_at TEXT
    `);
  }

  if (!hasProviderReadyAt) {
    db.exec(`
      ALTER TABLE kitchen_tickets
      ADD COLUMN provider_ready_at TEXT
    `);
  }
}

function ensureOrderItemMetadataColumns(db: SqliteDatabase) {
  const columns = db
    .prepare("PRAGMA table_info(order_items)")
    .all() as Array<{ name: string }>;
  const hasProviderAddedAt = columns.some(
    (column) => column.name === "provider_added_at",
  );
  const hasProviderRemovedAt = columns.some(
    (column) => column.name === "provider_removed_at",
  );
  const hasModifiersJson = columns.some(
    (column) => column.name === "modifiers_json",
  );

  if (!hasProviderAddedAt) {
    db.exec(`
      ALTER TABLE order_items
      ADD COLUMN provider_added_at TEXT
    `);
  }

  if (!hasProviderRemovedAt) {
    db.exec(`
      ALTER TABLE order_items
      ADD COLUMN provider_removed_at TEXT
    `);
  }

  if (!hasModifiersJson) {
    db.exec(`
      ALTER TABLE order_items
      ADD COLUMN modifiers_json TEXT
    `);
  }
}

interface MappingRow {
  rowId: number;
  menuItemId: string;
  menuItemName: string;
  kitchenId: string;
  providerItemId: string | null;
  providerExternalId: string | null;
}

function collapseDuplicateMenuItemMappings(db: SqliteDatabase) {
  collapseDuplicateMenuItemMappingsByKey(
    db,
    (row) => normalizeMappingNameKey(row.menuItemName),
  );
  collapseDuplicateMenuItemMappingsByKey(db, (row) => row.providerItemId);
  collapseDuplicateMenuItemMappingsByKey(db, (row) => row.providerExternalId);
}

function collapseDuplicateMenuItemMappingsByKey(
  db: SqliteDatabase,
  readKey: (row: MappingRow) => string | null,
) {
  const rows = db
    .prepare(
      `
        SELECT
          rowid as rowId,
          menu_item_id as menuItemId,
          menu_item_name as menuItemName,
          kitchen_id as kitchenId,
          provider_item_id as providerItemId,
          provider_external_id as providerExternalId
        FROM menu_item_kitchen_mappings
        ORDER BY rowid ASC
      `,
    )
    .all() as MappingRow[];
  const groups = new Map<string, MappingRow[]>();

  for (const row of rows) {
    const key = readKey(row);

    if (!key) {
      continue;
    }

    const normalizedKey = key.trim();

    if (normalizedKey.length === 0) {
      continue;
    }

    const group = groups.get(normalizedKey) ?? [];
    group.push(row);
    groups.set(normalizedKey, group);
  }

  const merge = db.transaction((duplicates: MappingRow[]) => {
    if (duplicates.length <= 1) {
      return;
    }

    const canonical = chooseCanonicalMappingRow(duplicates);
    const mergedProviderItemId = firstNonBlankString(
      duplicates.map((row) => row.providerItemId),
    );
    const mergedProviderExternalId = firstNonBlankString(
      duplicates.map((row) => row.providerExternalId),
    );

    db.prepare(
      `
        UPDATE menu_item_kitchen_mappings
        SET
          menu_item_name = @menuItemName,
          kitchen_id = @kitchenId,
          provider_item_id = @providerItemId,
          provider_external_id = @providerExternalId
        WHERE menu_item_id = @menuItemId
      `,
    ).run({
      menuItemId: canonical.menuItemId,
      menuItemName: canonical.menuItemName,
      kitchenId: canonical.kitchenId,
      providerItemId: mergedProviderItemId,
      providerExternalId: mergedProviderExternalId,
    });

    for (const row of duplicates) {
      if (row.menuItemId === canonical.menuItemId) {
        continue;
      }

      db.prepare(
        `
          UPDATE order_items
          SET menu_item_id = ?
          WHERE menu_item_id = ?
        `,
      ).run(canonical.menuItemId, row.menuItemId);

      db.prepare(
        `
          DELETE FROM menu_item_kitchen_mappings
          WHERE menu_item_id = ?
        `,
      ).run(row.menuItemId);
    }
  });

  for (const duplicates of groups.values()) {
    if (duplicates.length > 1) {
      merge(duplicates);
    }
  }
}

function chooseCanonicalMappingRow(rows: MappingRow[]) {
  return [...rows].sort((left, right) => {
    const leftScore = scoreMappingRow(left);
    const rightScore = scoreMappingRow(right);

    if (leftScore !== rightScore) {
      return rightScore - leftScore;
    }

    return left.rowId - right.rowId;
  })[0]!;
}

function scoreMappingRow(row: MappingRow) {
  let score = 0;

  if (typeof row.providerItemId === "string" && row.providerItemId.trim().length > 0) {
    score += 2;
  }

  if (
    typeof row.providerExternalId === "string" &&
    row.providerExternalId.trim().length > 0
  ) {
    score += 1;
  }

  return score;
}

function firstNonBlankString(values: Array<string | null>) {
  for (const value of values) {
    if (typeof value === "string" && value.trim().length > 0) {
      return value.trim();
    }
  }

  return null;
}

function normalizeMappingNameKey(value: string) {
  return value.trim().toLowerCase().replace(/\s+/g, " ");
}

function seedStaticData(
  db: SqliteDatabase,
  initialKitchenMappings: readonly MenuItemKitchenMapping[] = [],
) {
  const seedTimestamp = "2026-05-01T00:00:00.000Z";
  const insertKitchen = db.prepare(`
    INSERT INTO kitchens (
      id,
      slug,
      name,
      description,
      activation_status,
      station_pin_hash,
      created_at,
      updated_at,
      created_by_area_id,
      created_by_role
    )
    VALUES (
      @id,
      @slug,
      @name,
      @description,
      'active',
      @stationPinHash,
      @createdAt,
      @updatedAt,
      NULL,
      NULL
    )
    ON CONFLICT(id) DO UPDATE SET
      slug = excluded.slug,
      name = excluded.name,
      description = excluded.description,
      station_pin_hash = COALESCE(kitchens.station_pin_hash, excluded.station_pin_hash),
      activation_status = 'active'
  `);

  const insertMapping = db.prepare(`
    INSERT INTO menu_item_kitchen_mappings (
      menu_item_id,
      menu_item_name,
      kitchen_id,
      provider_item_id,
      provider_external_id
    )
    VALUES (
      @menuItemId,
      @menuItemName,
      @kitchenId,
      @providerItemId,
      @providerExternalId
    )
    ON CONFLICT(menu_item_id) DO UPDATE SET
      menu_item_name = excluded.menu_item_name,
      kitchen_id = excluded.kitchen_id,
      provider_item_id = COALESCE(
        excluded.provider_item_id,
        menu_item_kitchen_mappings.provider_item_id
      ),
      provider_external_id = COALESCE(
        excluded.provider_external_id,
        menu_item_kitchen_mappings.provider_external_id
      )
  `);

  const seed = db.transaction(() => {
    for (const kitchen of legacyOperationalKitchenSeeds) {
      insertKitchen.run({
        ...kitchen,
        createdAt: seedTimestamp,
        stationPinHash: hashStationPin(resolveLegacySeedPin(kitchen.legacyId)),
        updatedAt: seedTimestamp,
      });
    }

    for (const mapping of initialKitchenMappings) {
      insertMapping.run({
        ...mapping,
        kitchenId:
          getDefaultOperationalKitchenByReference(mapping.kitchenId)?.id ??
          mapping.kitchenId,
        providerItemId: mapping.providerItemId ?? null,
        providerExternalId: mapping.providerExternalId ?? null,
      });
    }
  });

  seed();
}

function loadAggregateRows(db: SqliteDatabase) {
  const orders = db
    .prepare(
      `
        SELECT
          id,
          external_id as externalId,
          reference,
          archived_at as archivedAt,
          customer_name as customerName,
          local_canceled_at as localCanceledAt,
          local_canceled_by_area_id as localCanceledByAreaId,
          local_canceled_by_role as localCanceledByRole,
          local_cancellation_reason as localCancellationReason,
          waiter_name as waiterName,
          source,
          created_at as createdAt,
          updated_at as updatedAt
        FROM orders
        WHERE archived_at IS NULL
        ORDER BY created_at ASC
      `,
    )
    .all() as OrderRecord[];

  const tickets = db
    .prepare(
      `
        SELECT
          id,
          order_id as orderId,
          kitchen_id as kitchenId,
          started_at as startedAt,
          provider_ready_at as providerReadyAt,
          created_at as createdAt,
          updated_at as updatedAt
        FROM kitchen_tickets
      `,
    )
    .all() as KitchenTicketRecord[];

  const items = db
    .prepare(
      `
        SELECT
          id,
          order_id as orderId,
          external_item_id as externalItemId,
          menu_item_id as menuItemId,
          name,
          quantity,
          notes,
          modifiers_json as modifiersJson,
          kitchen_id as kitchenId,
          status,
          provider_added_at as providerAddedAt,
          provider_removed_at as providerRemovedAt,
          created_at as createdAt,
          updated_at as updatedAt
        FROM order_items
      `,
    )
    .all() as Array<
      Omit<OrderItemRecord, "modifiers"> & {
        modifiersJson: string | null;
      }
    >;

  return {
    orders,
    tickets,
    items: items.map((item) => ({
      ...item,
      modifiers: parseOrderItemModifiersJson(item.modifiersJson),
    })),
  };
}

function loadAggregateRowsForOperationalOrders(
  db: SqliteDatabase,
  scope: OperationalOrderAggregateScope,
) {
  const orders = db
    .prepare(
      `
        SELECT
          id,
          external_id as externalId,
          reference,
          archived_at as archivedAt,
          customer_name as customerName,
          local_canceled_at as localCanceledAt,
          local_canceled_by_area_id as localCanceledByAreaId,
          local_canceled_by_role as localCanceledByRole,
          local_cancellation_reason as localCancellationReason,
          waiter_name as waiterName,
          source,
          created_at as createdAt,
          updated_at as updatedAt
        FROM orders
        WHERE archived_at IS NULL
          AND (
            updated_at >= ?
            OR EXISTS (
              SELECT 1
              FROM order_items
              WHERE order_items.order_id = orders.id
                AND order_items.status <> 'ready'
            )
          )
        ORDER BY created_at ASC
      `,
    )
    .all(scope.operationalDayStartAt) as OrderRecord[];

  return loadAggregateRowsForOrderIds(db, orders.map((order) => order.id), orders);
}

function loadAggregateRowsForOrderIds(
  db: SqliteDatabase,
  orderIds: string[],
  orders: OrderRecord[],
) {
  if (orderIds.length === 0) {
    return {
      orders,
      tickets: [],
      items: [],
    };
  }

  const placeholders = orderIds.map(() => "?").join(", ");
  const tickets = db
    .prepare(
      `
        SELECT
          id,
          order_id as orderId,
          kitchen_id as kitchenId,
          started_at as startedAt,
          provider_ready_at as providerReadyAt,
          created_at as createdAt,
          updated_at as updatedAt
        FROM kitchen_tickets
        WHERE order_id IN (${placeholders})
      `,
    )
    .all(...orderIds) as KitchenTicketRecord[];
  const items = db
    .prepare(
      `
        SELECT
          id,
          order_id as orderId,
          external_item_id as externalItemId,
          menu_item_id as menuItemId,
          name,
          quantity,
          notes,
          modifiers_json as modifiersJson,
          kitchen_id as kitchenId,
          status,
          provider_added_at as providerAddedAt,
          provider_removed_at as providerRemovedAt,
          created_at as createdAt,
          updated_at as updatedAt
        FROM order_items
        WHERE order_id IN (${placeholders})
      `,
    )
    .all(...orderIds) as Array<
      Omit<OrderItemRecord, "modifiers"> & {
        modifiersJson: string | null;
      }
    >;

  return {
    orders,
    tickets,
    items: items.map((item) => ({
      ...item,
      modifiers: parseOrderItemModifiersJson(item.modifiersJson),
    })),
  };
}

function loadAggregateRowsForOrder(db: SqliteDatabase, orderId: string) {
  const order = db
    .prepare(
      `
        SELECT
          id,
          external_id as externalId,
          reference,
          archived_at as archivedAt,
          customer_name as customerName,
          local_canceled_at as localCanceledAt,
          local_canceled_by_area_id as localCanceledByAreaId,
          local_canceled_by_role as localCanceledByRole,
          local_cancellation_reason as localCancellationReason,
          waiter_name as waiterName,
          source,
          created_at as createdAt,
          updated_at as updatedAt
        FROM orders
        WHERE id = ?
      `,
    )
    .get(orderId) as OrderRecord | undefined;

  if (!order) {
    return undefined;
  }

  const tickets = db
    .prepare(
      `
        SELECT
          id,
          order_id as orderId,
          kitchen_id as kitchenId,
          started_at as startedAt,
          provider_ready_at as providerReadyAt,
          created_at as createdAt,
          updated_at as updatedAt
        FROM kitchen_tickets
        WHERE order_id = ?
      `,
    )
    .all(orderId) as KitchenTicketRecord[];

  const items = db
    .prepare(
      `
        SELECT
          id,
          order_id as orderId,
          external_item_id as externalItemId,
          menu_item_id as menuItemId,
          name,
          quantity,
          notes,
          modifiers_json as modifiersJson,
          kitchen_id as kitchenId,
          status,
          provider_added_at as providerAddedAt,
          provider_removed_at as providerRemovedAt,
          created_at as createdAt,
          updated_at as updatedAt
        FROM order_items
        WHERE order_id = ?
      `,
    )
    .all(orderId) as Array<
      Omit<OrderItemRecord, "modifiers"> & {
        modifiersJson: string | null;
      }
    >;

  return {
    items: items.map((item) => ({
      ...item,
      modifiers: parseOrderItemModifiersJson(item.modifiersJson),
    })),
    order,
    tickets,
  };
}

function loadOperationalOrderViewRows(db: SqliteDatabase) {
  return db
    .prepare(
      `
        SELECT
          order_id as orderId,
          external_order_id as externalOrderId,
          reference,
          customer_name as customerName,
          waiter_name as waiterName,
          created_at as createdAt,
          updated_at as updatedAt,
          order_status as orderStatus,
          has_open_sync_exception as hasOpenSyncException,
          primary_kitchen_id as primaryKitchenId,
          payload_json as payloadJson
        FROM operational_order_views
        ORDER BY created_at ASC, order_id ASC
      `,
    )
    .all() as OperationalOrderViewRow[];
}

function mapOperationalOrderViewRow(
  row: OperationalOrderViewRow,
): OperationalOrderViewRecord {
  return {
    ...row,
    hasOpenSyncException: Boolean(row.hasOpenSyncException),
  };
}

function groupAggregateRowsByOrderId<
  TRecord extends {
    orderId: string;
  },
>(rows: TRecord[]) {
  const groupedRows = new Map<string, TRecord[]>();

  for (const row of rows) {
    const currentRows = groupedRows.get(row.orderId);

    if (currentRows) {
      currentRows.push(row);
      continue;
    }

    groupedRows.set(row.orderId, [row]);
  }

  return groupedRows;
}

function requireProviderName(value: string | null | undefined): ProviderName {
  const provider = parseProviderName(value);

  if (!provider) {
    throw new TypeError(
      `Unsupported provider value "${value ?? "null"}" found in SQLite sync row`,
    );
  }

  return provider;
}

function requireLiteralValue<T extends string>(
  value: string | null | undefined,
  allowedValues: readonly T[],
  fieldName: string,
): T {
  if (
    typeof value === "string" &&
    (allowedValues as readonly string[]).includes(value)
  ) {
    return value as T;
  }

  throw new TypeError(
    `Unsupported ${fieldName} value "${value ?? "null"}" found in SQLite sync row`,
  );
}

function serializeJson(value: unknown) {
  return JSON.stringify(value ?? null);
}

function deserializeJson<T>(value: string) {
  return JSON.parse(value) as T;
}

function parseOrderItemModifiersJson(
  value: string | null | undefined,
): OrderItemModifierRecord[] {
  if (typeof value !== "string" || value.trim().length === 0) {
    return [];
  }

  const parsed = deserializeJson<unknown>(value);

  if (!Array.isArray(parsed)) {
    return [];
  }

  return parsed.flatMap((entry) => {
    if (typeof entry !== "object" || entry === null) {
      return [];
    }

    const candidate = entry as Record<string, unknown>;
    const name =
      typeof candidate.name === "string" ? candidate.name.trim() : "";

    if (name.length === 0) {
      return [];
    }

    return [
      {
        name,
        quantity:
          typeof candidate.quantity === "number" ? candidate.quantity : null,
        notes:
          typeof candidate.notes === "string" ? candidate.notes : null,
        status: candidate.status === "canceled" ? "canceled" : "active",
      } satisfies OrderItemModifierRecord,
    ];
  });
}

export function mapProviderEventRow(row: ProviderEventRow): ProviderEventRecord {
  return {
    id: row.id,
    provider: requireProviderName(row.provider),
    deliveryKey: row.deliveryKey,
    eventType: row.eventType,
    externalOrderId: row.externalOrderId,
    payload: deserializeJson(row.payloadJson),
    receivedAt: row.receivedAt,
    processedAt: row.processedAt,
    processStatus: requireLiteralValue(
      row.processStatus,
      providerEventProcessStatuses,
      "provider event process status",
    ),
    syncRunId: row.syncRunId,
    errorCode: row.errorCode,
    errorMessage: row.errorMessage,
  };
}

export function mapSyncRunRow(row: SyncRunRow): SyncRunRecord {
  return {
    id: row.id,
    provider: requireProviderName(row.provider),
    trigger:
      parseSyncTrigger(row.trigger) ??
      requireLiteralValue(row.trigger, syncTriggers, "sync trigger"),
    status: requireLiteralValue(
      row.status,
      syncRunStatuses,
      "sync run status",
    ),
    startedAt: row.startedAt,
    finishedAt: row.finishedAt,
    candidateCount: row.candidateCount,
    importedCount: row.importedCount,
    ignoredCount: row.ignoredCount,
    exceptionCount: row.exceptionCount,
    errorCount: row.errorCount,
  };
}

export function mapProviderOrderRow(row: ProviderOrderRow): ProviderOrderState {
  return {
    provider: requireProviderName(row.provider),
    externalOrderId: row.externalOrderId,
    providerStatus: row.providerStatus,
    lifecycle:
      parseProviderOrderLifecycle(row.lifecycle) ??
      requireLiteralValue(
        row.lifecycle,
        providerOrderLifecycles,
        "provider order lifecycle",
      ),
    snapshotHash: row.snapshotHash,
    snapshot: deserializeJson<ProviderOrderState["snapshot"]>(row.normalizedJson),
    lastSeenAt: row.lastSeenAt,
    lastAppliedAt: row.lastAppliedAt,
    importedOrderId: row.importedOrderId,
  };
}

export function mapProviderCatalogItemRow(
  row: ProviderCatalogItemRow,
): ProviderCatalogItem {
  return {
    provider: requireProviderName(row.provider),
    providerItemId: row.providerItemId,
    providerExternalId: row.providerExternalId,
    name: row.name,
    description: row.description,
    updatedAt: row.updatedAt,
    rawPayload: deserializeJson(row.rawPayloadJson),
  };
}

export function mapSyncExceptionRow(
  row: SyncExceptionRow,
): SyncExceptionRecord {
  return {
    id: row.id,
    provider: requireProviderName(row.provider),
    externalOrderId: row.externalOrderId,
    orderId: row.orderId,
    sourceEventId: row.sourceEventId,
    kind: requireLiteralValue(
      row.kind,
      syncExceptionKinds,
      "sync exception kind",
    ),
    status: requireLiteralValue(
      row.status,
      syncExceptionStatuses,
      "sync exception status",
    ),
    summary: row.summary,
    details: deserializeJson(row.detailsJson),
    detectedAt: row.detectedAt,
    lastSeenAt: row.lastSeenAt,
    acknowledgedAt: row.acknowledgedAt,
    acknowledgedVia: row.acknowledgedVia,
    resolvedAt: row.resolvedAt,
    resolvedVia: row.resolvedVia,
    resolutionNote: row.resolutionNote,
  };
}

function mapKitchenManagementRow(
  row: {
    activationStatus: "active" | "draft";
    createdAt: string | null;
    createdByAreaId: string | null;
    createdByRole: "manager" | "admin" | null;
    description: string;
    id: string;
    name: string;
    slug: string;
    stationPinConfigured: number | boolean;
    updatedAt: string | null;
  },
) {
  return {
    ...row,
    stationPinConfigured: Boolean(row.stationPinConfigured),
  };
}

function createProductionRepository(db: SqliteDatabase): SqliteProductionRepository {
  const insertKitchenStatement = db.prepare(`
    INSERT INTO kitchens (
      id,
      slug,
      name,
      description,
      activation_status,
      station_pin_hash,
      created_at,
      updated_at,
      created_by_area_id,
      created_by_role
    )
    VALUES (
      @id,
      @slug,
      @name,
      @description,
      @activationStatus,
      @stationPinHash,
      @createdAt,
      @updatedAt,
      @createdByAreaId,
      @createdByRole
    )
  `);
  const updateKitchenStatement = db.prepare(`
    UPDATE kitchens
    SET
      slug = @slug,
      name = @name,
      description = @description,
      activation_status = @activationStatus,
      station_pin_hash = COALESCE(@stationPinHash, station_pin_hash),
      updated_at = @updatedAt,
      created_by_area_id = COALESCE(@createdByAreaId, created_by_area_id),
      created_by_role = COALESCE(@createdByRole, created_by_role)
    WHERE id = @id
  `);
  const selectKitchenManagementById = db.prepare(`
    SELECT
      id,
      slug,
      name,
      description,
      activation_status as activationStatus,
      CASE WHEN station_pin_hash IS NULL THEN 0 ELSE 1 END as stationPinConfigured,
      created_at as createdAt,
      updated_at as updatedAt,
      created_by_area_id as createdByAreaId,
      created_by_role as createdByRole
    FROM kitchens
    WHERE id = ?
  `);
  const selectAllKitchensForManagement = db.prepare(`
    SELECT
      id,
      slug,
      name,
      description,
      activation_status as activationStatus,
      CASE WHEN station_pin_hash IS NULL THEN 0 ELSE 1 END as stationPinConfigured,
      created_at as createdAt,
      updated_at as updatedAt,
      created_by_area_id as createdByAreaId,
      created_by_role as createdByRole
    FROM kitchens
    ORDER BY
      CASE activation_status
        WHEN 'active' THEN 0
        ELSE 1
      END,
      name ASC
  `);
  const selectActiveKitchenAreaByReference = db.prepare(`
    SELECT
      id,
      slug,
      name,
      description
    FROM kitchens
    WHERE activation_status = 'active'
      AND (id = @reference OR slug = @reference)
    LIMIT 1
  `);
  const selectActiveKitchenStationHash = db.prepare(`
    SELECT station_pin_hash as stationPinHash
    FROM kitchens
    WHERE id = ? AND activation_status = 'active'
  `);
  const selectKitchenIdByReference = db.prepare(`
    SELECT id
    FROM kitchens
    WHERE id = @reference OR slug = @reference
    LIMIT 1
  `);

  const upsertKitchenMappingStatement = db.prepare(`
    INSERT INTO menu_item_kitchen_mappings (
      menu_item_id,
      menu_item_name,
      kitchen_id,
      provider_item_id,
      provider_external_id
    )
    VALUES (
      @menuItemId,
      @menuItemName,
      @kitchenId,
      @providerItemId,
      @providerExternalId
    )
    ON CONFLICT(menu_item_id) DO UPDATE SET
      menu_item_name = excluded.menu_item_name,
      kitchen_id = excluded.kitchen_id,
      provider_item_id = COALESCE(
        excluded.provider_item_id,
        menu_item_kitchen_mappings.provider_item_id
      ),
      provider_external_id = COALESCE(
        excluded.provider_external_id,
        menu_item_kitchen_mappings.provider_external_id
      )
  `);

  const selectAllProviderCatalogItems = db.prepare(`
    SELECT
      provider,
      provider_item_id as providerItemId,
      provider_external_id as providerExternalId,
      name,
      description,
      updated_at as updatedAt,
      raw_payload_json as rawPayloadJson
    FROM provider_catalog_items
    ORDER BY updated_at DESC, name ASC
  `);

  const upsertProviderCatalogItemStatement = db.prepare(`
    INSERT INTO provider_catalog_items (
      provider,
      provider_item_id,
      provider_external_id,
      name,
      description,
      updated_at,
      raw_payload_json
    )
    VALUES (
      @provider,
      @providerItemId,
      @providerExternalId,
      @name,
      @description,
      @updatedAt,
      @rawPayloadJson
    )
    ON CONFLICT(provider, provider_item_id) DO UPDATE SET
      provider_external_id = excluded.provider_external_id,
      name = excluded.name,
      description = excluded.description,
      updated_at = excluded.updated_at,
      raw_payload_json = excluded.raw_payload_json
  `);

  const persistProviderCatalogItems = db.transaction(
    (items: ProviderCatalogItem[]) => {
      for (const item of items) {
        upsertProviderCatalogItemStatement.run({
          provider: item.provider,
          providerItemId: item.providerItemId,
          providerExternalId: item.providerExternalId ?? null,
          name: item.name,
          description: item.description ?? null,
          updatedAt: item.updatedAt,
          rawPayloadJson: serializeJson(item.rawPayload),
        });
      }
    },
  );

  const insertOrder = db.prepare(`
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
    VALUES (
      @id,
      @externalId,
      @reference,
      NULL,
      @customerName,
      NULL,
      NULL,
      NULL,
      NULL,
      @waiterName,
      @source,
      @createdAt,
      @updatedAt
    )
    ON CONFLICT(id) DO NOTHING
  `);

  const insertTicket = db.prepare(`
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
    ON CONFLICT(id) DO NOTHING
  `);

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
      @providerAddedAt,
      @providerRemovedAt,
      @createdAt,
      @updatedAt
    )
    ON CONFLICT(id) DO NOTHING
  `);

  const persistImportedOrder = db.transaction((payload: SplitOrderResult) => {
    insertOrder.run(payload.order);

    for (const ticket of payload.tickets) {
      insertTicket.run(ticket);
    }

    for (const item of payload.items) {
      insertItem.run({
        ...item,
        modifiersJson: serializeJson(item.modifiers ?? []),
      });
    }
  });

  const upsertImportedOrder = db.prepare(`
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
    VALUES (
      @id,
      @externalId,
      @reference,
      @archivedAt,
      @customerName,
      @localCanceledAt,
      @localCanceledByAreaId,
      @localCanceledByRole,
      @localCancellationReason,
      @waiterName,
      @source,
      @createdAt,
      @updatedAt
    )
    ON CONFLICT(id) DO UPDATE SET
      external_id = excluded.external_id,
      reference = excluded.reference,
      archived_at = excluded.archived_at,
      customer_name = excluded.customer_name,
      local_canceled_at = excluded.local_canceled_at,
      local_canceled_by_area_id = excluded.local_canceled_by_area_id,
      local_canceled_by_role = excluded.local_canceled_by_role,
      local_cancellation_reason = excluded.local_cancellation_reason,
      waiter_name = excluded.waiter_name,
      source = excluded.source,
      created_at = excluded.created_at,
      updated_at = excluded.updated_at
  `);

  const upsertImportedTicket = db.prepare(`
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
    ON CONFLICT(id) DO UPDATE SET
      order_id = excluded.order_id,
      kitchen_id = excluded.kitchen_id,
      started_at = excluded.started_at,
      provider_ready_at = excluded.provider_ready_at,
      created_at = excluded.created_at,
      updated_at = excluded.updated_at
  `);

  const upsertImportedItem = db.prepare(`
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
      @providerAddedAt,
      @providerRemovedAt,
      @createdAt,
      @updatedAt
    )
    ON CONFLICT(id) DO UPDATE SET
      order_id = excluded.order_id,
      external_item_id = excluded.external_item_id,
      menu_item_id = excluded.menu_item_id,
      name = excluded.name,
      quantity = excluded.quantity,
      notes = excluded.notes,
      modifiers_json = excluded.modifiers_json,
      kitchen_id = excluded.kitchen_id,
      status = excluded.status,
      provider_added_at = excluded.provider_added_at,
      provider_removed_at = excluded.provider_removed_at,
      created_at = excluded.created_at,
      updated_at = excluded.updated_at
  `);

  const replaceImportedOrder = db.transaction((payload: SplitOrderResult) => {
    upsertImportedOrder.run(payload.order);

    for (const ticket of payload.tickets) {
      upsertImportedTicket.run(ticket);
    }

    for (const item of payload.items) {
      upsertImportedItem.run({
        ...item,
        modifiersJson: serializeJson(item.modifiers ?? []),
      });
    }

    const activeTicketIds = payload.tickets.map((ticket) => ticket.id);
    const activeItemIds = payload.items.map((item) => item.id);

    if (activeTicketIds.length > 0) {
      const ticketPlaceholders = activeTicketIds.map(() => "?").join(", ");

      db.prepare(
        `
          DELETE FROM kitchen_tickets
          WHERE order_id = ? AND id NOT IN (${ticketPlaceholders})
        `,
      ).run(payload.order.id, ...activeTicketIds);
    } else {
      db.prepare(
        `
          DELETE FROM kitchen_tickets
          WHERE order_id = ?
        `,
      ).run(payload.order.id);
    }

    if (activeItemIds.length > 0) {
      const itemPlaceholders = activeItemIds.map(() => "?").join(", ");

      db.prepare(
        `
          DELETE FROM order_items
          WHERE order_id = ? AND id NOT IN (${itemPlaceholders})
        `,
      ).run(payload.order.id, ...activeItemIds);
    } else {
      db.prepare(
        `
          DELETE FROM order_items
          WHERE order_id = ?
        `,
      ).run(payload.order.id);
    }
  });

  const upsertOperationalOrderViewStatement = db.prepare(`
    INSERT INTO operational_order_views (
      order_id,
      external_order_id,
      reference,
      customer_name,
      waiter_name,
      created_at,
      updated_at,
      order_status,
      has_open_sync_exception,
      primary_kitchen_id,
      payload_json
    )
    VALUES (
      @orderId,
      @externalOrderId,
      @reference,
      @customerName,
      @waiterName,
      @createdAt,
      @updatedAt,
      @orderStatus,
      @hasOpenSyncException,
      @primaryKitchenId,
      @payloadJson
    )
    ON CONFLICT(order_id) DO UPDATE SET
      external_order_id = excluded.external_order_id,
      reference = excluded.reference,
      customer_name = excluded.customer_name,
      waiter_name = excluded.waiter_name,
      created_at = excluded.created_at,
      updated_at = excluded.updated_at,
      order_status = excluded.order_status,
      has_open_sync_exception = excluded.has_open_sync_exception,
      primary_kitchen_id = excluded.primary_kitchen_id,
      payload_json = excluded.payload_json
  `);

  const deleteOperationalOrderViewStatement = db.prepare(`
    DELETE FROM operational_order_views
    WHERE order_id = ?
  `);

  const selectOrderIdByExternalId = db.prepare(`
    SELECT id
    FROM orders
    WHERE external_id = ?
    LIMIT 1
  `);

  const touchTicketAndOrder = db.transaction(
    (orderId: string, kitchenId?: KitchenId) => {
      const timestamp = new Date().toISOString();

      db.prepare(
        `
          UPDATE orders
          SET updated_at = ?
          WHERE id = ?
        `,
      ).run(timestamp, orderId);

      if (kitchenId) {
        db.prepare(
          `
            UPDATE kitchen_tickets
            SET updated_at = ?
            WHERE order_id = ? AND kitchen_id = ?
          `,
        ).run(timestamp, orderId, kitchenId);
      }
    },
  );

  const insertProviderEvent = db.prepare(`
    INSERT INTO provider_events (
      id,
      provider,
      delivery_key,
      event_type,
      external_order_id,
      payload_json,
      received_at,
      processed_at,
      process_status,
      sync_run_id,
      error_code,
      error_message
    )
    VALUES (
      @id,
      @provider,
      @deliveryKey,
      @eventType,
      @externalOrderId,
      @payloadJson,
      @receivedAt,
      NULL,
      'received',
      NULL,
      NULL,
      NULL
    )
  `);

  const selectProviderEventById = db.prepare(`
    SELECT
      id,
      provider,
      delivery_key as deliveryKey,
      event_type as eventType,
      external_order_id as externalOrderId,
      payload_json as payloadJson,
      received_at as receivedAt,
      processed_at as processedAt,
      process_status as processStatus,
      sync_run_id as syncRunId,
      error_code as errorCode,
      error_message as errorMessage
    FROM provider_events
    WHERE id = ?
  `);

  const selectProviderEventByDeliveryKey = db.prepare(`
    SELECT
      id,
      provider,
      delivery_key as deliveryKey,
      event_type as eventType,
      external_order_id as externalOrderId,
      payload_json as payloadJson,
      received_at as receivedAt,
      processed_at as processedAt,
      process_status as processStatus,
      sync_run_id as syncRunId,
      error_code as errorCode,
      error_message as errorMessage
    FROM provider_events
    WHERE provider = @provider AND delivery_key = @deliveryKey
  `);

  const insertSyncRun = db.prepare(`
    INSERT INTO sync_runs (
      id,
      provider,
      trigger,
      status,
      started_at,
      finished_at,
      candidate_count,
      imported_count,
      ignored_count,
      exception_count,
      error_count
    )
    VALUES (
      @id,
      @provider,
      @trigger,
      'running',
      @startedAt,
      NULL,
      @candidateCount,
      0,
      0,
      0,
      0
    )
  `);

  const selectSyncRunById = db.prepare(`
    SELECT
      id,
      provider,
      trigger,
      status,
      started_at as startedAt,
      finished_at as finishedAt,
      candidate_count as candidateCount,
      imported_count as importedCount,
      ignored_count as ignoredCount,
      exception_count as exceptionCount,
      error_count as errorCount
    FROM sync_runs
    WHERE id = ?
  `);

  const assignSyncRunToEvent = db.prepare(`
    UPDATE provider_events
    SET sync_run_id = @syncRunId
    WHERE id = @eventId
  `);

  const finishSyncRunStatement = db.prepare(`
    UPDATE sync_runs
    SET
      status = @status,
      finished_at = @finishedAt,
      candidate_count = COALESCE(@candidateCount, candidate_count),
      imported_count = COALESCE(@importedCount, imported_count),
      ignored_count = COALESCE(@ignoredCount, ignored_count),
      exception_count = COALESCE(@exceptionCount, exception_count),
      error_count = COALESCE(@errorCount, error_count)
    WHERE id = @syncRunId
  `);

  const finishSyncEventStatement = db.prepare(`
    UPDATE provider_events
    SET
      process_status = @processStatus,
      processed_at = @processedAt,
      sync_run_id = @syncRunId,
      error_code = @errorCode,
      error_message = @errorMessage
    WHERE id = @eventId
  `);

  const selectProviderOrderByReference = db.prepare(`
    SELECT
      provider,
      external_order_id as externalOrderId,
      provider_status as providerStatus,
      lifecycle,
      snapshot_hash as snapshotHash,
      normalized_json as normalizedJson,
      last_seen_at as lastSeenAt,
      last_applied_at as lastAppliedAt,
      imported_order_id as importedOrderId
    FROM provider_orders
    WHERE provider = @provider AND external_order_id = @externalOrderId
  `);

  const selectAllProviderOrders = db.prepare(`
    SELECT
      provider,
      external_order_id as externalOrderId,
      provider_status as providerStatus,
      lifecycle,
      snapshot_hash as snapshotHash,
      normalized_json as normalizedJson,
      last_seen_at as lastSeenAt,
      last_applied_at as lastAppliedAt,
      imported_order_id as importedOrderId
    FROM provider_orders
    ORDER BY last_seen_at DESC, external_order_id ASC
  `);

  const upsertProviderOrderStatement = db.prepare(`
    INSERT INTO provider_orders (
      provider,
      external_order_id,
      provider_status,
      lifecycle,
      snapshot_hash,
      normalized_json,
      last_seen_at,
      last_applied_at,
      imported_order_id
    )
    VALUES (
      @provider,
      @externalOrderId,
      @providerStatus,
      @lifecycle,
      @snapshotHash,
      @normalizedJson,
      @lastSeenAt,
      @lastAppliedAt,
      @importedOrderId
    )
    ON CONFLICT(provider, external_order_id) DO UPDATE SET
      provider_status = excluded.provider_status,
      lifecycle = excluded.lifecycle,
      snapshot_hash = excluded.snapshot_hash,
      normalized_json = excluded.normalized_json,
      last_seen_at = excluded.last_seen_at,
      last_applied_at = excluded.last_applied_at,
      imported_order_id = excluded.imported_order_id
  `);

  const selectMatchingUnresolvedException = db.prepare(`
    SELECT
      id,
      provider,
      external_order_id as externalOrderId,
      order_id as orderId,
      source_event_id as sourceEventId,
      kind,
      status,
      summary,
      details_json as detailsJson,
      detected_at as detectedAt,
      last_seen_at as lastSeenAt,
      acknowledged_at as acknowledgedAt,
      acknowledged_via as acknowledgedVia,
      resolved_at as resolvedAt,
      resolved_via as resolvedVia,
      resolution_note as resolutionNote
    FROM order_sync_exceptions
    WHERE provider = @provider
      AND kind = @kind
      AND (
        (external_order_id = @externalOrderId)
        OR (external_order_id IS NULL AND @externalOrderId IS NULL)
      )
      AND (
        (order_id = @orderId)
        OR (order_id IS NULL AND @orderId IS NULL)
      )
      AND status != 'resolved'
    ORDER BY last_seen_at DESC, detected_at DESC
    LIMIT 1
  `);

  const insertSyncException = db.prepare(`
    INSERT INTO order_sync_exceptions (
      id,
      provider,
      external_order_id,
      order_id,
      source_event_id,
      kind,
      status,
      summary,
      details_json,
      detected_at,
      last_seen_at,
      acknowledged_at,
      acknowledged_via,
      resolved_at,
      resolved_via,
      resolution_note
    )
    VALUES (
      @id,
      @provider,
      @externalOrderId,
      @orderId,
      @sourceEventId,
      @kind,
      'open',
      @summary,
      @detailsJson,
      @detectedAt,
      @lastSeenAt,
      NULL,
      NULL,
      NULL,
      NULL,
      NULL
    )
  `);

  const refreshSyncException = db.prepare(`
    UPDATE order_sync_exceptions
    SET
      source_event_id = @sourceEventId,
      summary = @summary,
      details_json = @detailsJson,
      last_seen_at = @lastSeenAt
    WHERE id = @id
  `);

  const selectSyncExceptionById = db.prepare(`
    SELECT
      id,
      provider,
      external_order_id as externalOrderId,
      order_id as orderId,
      source_event_id as sourceEventId,
      kind,
      status,
      summary,
      details_json as detailsJson,
      detected_at as detectedAt,
      last_seen_at as lastSeenAt,
      acknowledged_at as acknowledgedAt,
      acknowledged_via as acknowledgedVia,
      resolved_at as resolvedAt,
      resolved_via as resolvedVia,
      resolution_note as resolutionNote
    FROM order_sync_exceptions
    WHERE id = ?
  `);

  const acknowledgeSyncExceptionStatement = db.prepare(`
    UPDATE order_sync_exceptions
    SET
      status = 'acknowledged',
      acknowledged_at = @acknowledgedAt,
      acknowledged_via = @acknowledgedVia,
      resolution_note = COALESCE(@resolutionNote, resolution_note)
    WHERE id = @exceptionId
      AND order_id = @orderId
      AND status = 'open'
  `);

  const resolveSyncExceptionStatement = db.prepare(`
    UPDATE order_sync_exceptions
    SET
      status = 'resolved',
      resolved_at = @resolvedAt,
      resolved_via = @resolvedVia,
      resolution_note = COALESCE(@resolutionNote, resolution_note)
    WHERE provider = @provider
      AND kind = @kind
      AND (
        (external_order_id = @externalOrderId)
        OR (external_order_id IS NULL AND @externalOrderId IS NULL)
      )
      AND (
        (order_id = @orderId)
        OR (order_id IS NULL AND @orderId IS NULL)
      )
      AND status != 'resolved'
  `);

  const selectUnresolvedExceptions = db.prepare(`
    SELECT
      id,
      provider,
      external_order_id as externalOrderId,
      order_id as orderId,
      source_event_id as sourceEventId,
      kind,
      status,
      summary,
      details_json as detailsJson,
      detected_at as detectedAt,
      last_seen_at as lastSeenAt,
      acknowledged_at as acknowledgedAt,
      acknowledged_via as acknowledgedVia,
      resolved_at as resolvedAt,
      resolved_via as resolvedVia,
      resolution_note as resolutionNote
    FROM order_sync_exceptions
    WHERE status != 'resolved'
    ORDER BY last_seen_at DESC, detected_at DESC
  `);

  const selectUnresolvedExceptionForOrder = db.prepare(`
    SELECT
      id,
      provider,
      external_order_id as externalOrderId,
      order_id as orderId,
      source_event_id as sourceEventId,
      kind,
      status,
      summary,
      details_json as detailsJson,
      detected_at as detectedAt,
      last_seen_at as lastSeenAt,
      acknowledged_at as acknowledgedAt,
      acknowledged_via as acknowledgedVia,
      resolved_at as resolvedAt,
      resolved_via as resolvedVia,
      resolution_note as resolutionNote
    FROM order_sync_exceptions
    WHERE order_id = ? AND status != 'resolved'
    ORDER BY last_seen_at DESC, detected_at DESC
    LIMIT 1
  `);

  const selectSyncExceptionsForOrder = db.prepare(`
    SELECT
      id,
      provider,
      external_order_id as externalOrderId,
      order_id as orderId,
      source_event_id as sourceEventId,
      kind,
      status,
      summary,
      details_json as detailsJson,
      detected_at as detectedAt,
      last_seen_at as lastSeenAt,
      acknowledged_at as acknowledgedAt,
      acknowledged_via as acknowledgedVia,
      resolved_at as resolvedAt,
      resolved_via as resolvedVia,
      resolution_note as resolutionNote
    FROM order_sync_exceptions
    WHERE order_id = ?
    ORDER BY detected_at DESC, last_seen_at DESC
  `);

  const runAtomicWork = db.transaction((work: () => unknown) => work());

  function resolveKitchenIdReference(reference: string) {
    const row = selectKitchenIdByReference.get({
      reference,
    }) as { id: string } | undefined;

    return row?.id ?? getDefaultOperationalKitchenByReference(reference)?.id ?? reference;
  }

  function resolveOrderIdByExternalId(externalOrderId: string | null | undefined) {
    if (!externalOrderId) {
      return undefined;
    }

    const row = selectOrderIdByExternalId.get(externalOrderId) as
      | { id: string }
      | undefined;

    return row?.id;
  }

  function createSingleOrderReadRepository(aggregate: OrderAggregate) {
    const kitchens = db
      .prepare(
        `
          SELECT id, slug, name, description
          FROM kitchens
          WHERE activation_status = 'active'
          ORDER BY name ASC
        `,
      )
      .all() as Kitchen[];
    const unresolvedExceptionRow = selectUnresolvedExceptionForOrder.get(
      aggregate.order.id,
    ) as SyncExceptionRow | undefined;
    const unresolvedException = unresolvedExceptionRow
      ? mapSyncExceptionRow(unresolvedExceptionRow)
      : undefined;
    const exceptionHistory = (selectSyncExceptionsForOrder.all(
      aggregate.order.id,
    ) as SyncExceptionRow[]).map(mapSyncExceptionRow);
    const providerStateRow = selectProviderOrderByReference.get({
      provider: "anota_ai",
      externalOrderId: aggregate.order.externalId,
    }) as ProviderOrderRow | undefined;
    const providerState = providerStateRow
      ? mapProviderOrderRow(providerStateRow)
      : undefined;

    return {
      listKitchens() {
        return kitchens;
      },
      listKitchenMappings() {
        return [];
      },
      listImportedExternalOrderIds() {
        return [];
      },
      saveImportedOrder() {
        throw new Error("not implemented");
      },
      replaceImportedOrder() {
        throw new Error("not implemented");
      },
      listOrderAggregates() {
        return [aggregate];
      },
      listOperationalOrderAggregates() {
        return [aggregate];
      },
      getOrderAggregate(requestedOrderId: string) {
        return requestedOrderId === aggregate.order.id ? aggregate : undefined;
      },
      updateItemStatus() {
        throw new Error("not implemented");
      },
      cancelOrderLocally() {
        throw new Error("not implemented");
      },
      startKitchenTicket() {
        throw new Error("not implemented");
      },
      completeKitchenTicket() {
        throw new Error("not implemented");
      },
      getProviderOrder() {
        return providerState;
      },
      getUnresolvedSyncExceptionForOrder(requestedOrderId: string) {
        return requestedOrderId === aggregate.order.id
          ? unresolvedException
          : undefined;
      },
      listSyncExceptionsForOrder(requestedOrderId: string) {
        return requestedOrderId === aggregate.order.id ? exceptionHistory : [];
      },
      listUnresolvedSyncExceptions() {
        return unresolvedException ? [unresolvedException] : [];
      },
      listUnresolvedSyncExceptionsByOrderIds(orderIds: string[]) {
        return unresolvedException && orderIds.includes(aggregate.order.id)
          ? [unresolvedException]
          : [];
      },
    } satisfies ProductionRepository &
      Pick<
        ProviderSyncRepository,
        | "getProviderOrder"
        | "getUnresolvedSyncExceptionForOrder"
        | "listSyncExceptionsForOrder"
        | "listUnresolvedSyncExceptions"
        | "listUnresolvedSyncExceptionsByOrderIds"
      >;
  }

  function buildOperationalOrderViewRecord(orderId: string) {
    const rows = loadAggregateRowsForOrder(db, orderId);

    if (!rows || rows.order.archivedAt) {
      return undefined;
    }

    const aggregate: OrderAggregate = {
      order: rows.order,
      tickets: rows.tickets,
      items: rows.items,
    };
    const scopedRepository = createSingleOrderReadRepository(aggregate);
    const dashboard = getDashboardData(scopedRepository);
    const boardCards = dashboard.kitchens.flatMap((kitchen) =>
      kitchen.columns.flatMap((column) => column.tickets),
    );
    const salonSummary = dashboard.salonSummary[0];

    if (!salonSummary) {
      return undefined;
    }

    const primaryCard = boardCards[0] ?? null;
    const payload = {
      boardCards,
      salonSummary,
    } satisfies OperationalOrderViewPayload;

    return {
      orderId: aggregate.order.id,
      externalOrderId: aggregate.order.externalId,
      reference: aggregate.order.reference,
      customerName: aggregate.order.customerName,
      waiterName: aggregate.order.waiterName,
      createdAt: aggregate.order.createdAt,
      updatedAt: aggregate.order.updatedAt,
      orderStatus: primaryCard?.orderStatus ?? "new",
      hasOpenSyncException: primaryCard?.hasOpenSyncException ? 1 : 0,
      primaryKitchenId:
        primaryCard?.kitchenId ?? aggregate.tickets[0]?.kitchenId ?? null,
      payloadJson: serializeJson(payload),
    };
  }

  function refreshOperationalOrderView(orderId: string) {
    const record = buildOperationalOrderViewRecord(orderId);

    if (!record) {
      deleteOperationalOrderViewStatement.run(orderId);
      notifyOperationalOrderChanged(orderId);
      return;
    }

    upsertOperationalOrderViewStatement.run(record);
    notifyOperationalOrderChanged(orderId);
  }

  function notifyOperationalOrderChanged(orderId: string) {
    // Best-effort: o push nao pode quebrar a mutacao que originou a mudanca.
    // Como better-sqlite3 e sincrono, quando um cliente refizer a leitura via
    // HTTP a transacao ja tera commitado, mesmo que a publicacao ocorra aqui.
    try {
      publishOperationalOrderChanged({ orderId });
    } catch {
      // ignora falha de notificacao
    }
  }

  function refreshOperationalOrderViews(orderIds: string[]) {
    for (const orderId of [...new Set(orderIds)]) {
      refreshOperationalOrderView(orderId);
    }
  }
  const repositoryApi: SqliteProductionRepository = {
    listKitchens() {
      return (
        db
          .prepare(
            `
              SELECT id, slug, name, description
              FROM kitchens
              WHERE activation_status = 'active'
              ORDER BY name ASC
            `,
          )
          .all() as Kitchen[]
      );
    },
    listActiveKitchenAccessAreas() {
      return (
        selectAllKitchensForManagement.all() as Array<
          Parameters<typeof mapKitchenManagementRow>[0]
        >
      )
        .map(mapKitchenManagementRow)
        .filter((kitchen) => kitchen.activationStatus === "active")
        .map((kitchen) => ({
          description: kitchen.description,
          id: kitchen.id,
          name: kitchen.name,
          slug: kitchen.slug,
        }));
    },
    resolveActiveKitchenAccessArea(reference) {
      return selectActiveKitchenAreaByReference.get({
        reference,
      }) as
        | {
            description: string;
            id: string;
            name: string;
            slug: string;
          }
        | undefined;
    },
    validateKitchenStationPin(kitchenId, pin) {
      const row = selectActiveKitchenStationHash.get(
        resolveKitchenIdReference(kitchenId),
      ) as
        | {
            stationPinHash: string | null;
          }
        | undefined;

      return verifyStationPin(pin, row?.stationPinHash ?? null);
    },
    listKitchensForManagement() {
      return (
        selectAllKitchensForManagement
          .all() as Array<Parameters<typeof mapKitchenManagementRow>[0]>
      ).map(mapKitchenManagementRow);
    },
    getKitchen(kitchenId) {
      const row = selectKitchenManagementById.get(
        resolveKitchenIdReference(kitchenId),
      ) as
        | Parameters<typeof mapKitchenManagementRow>[0]
        | undefined;

      return row ? mapKitchenManagementRow(row) : undefined;
    },
    createKitchen(kitchen) {
      insertKitchenStatement.run({
        ...kitchen,
        stationPinHash: kitchen.stationPin
          ? hashStationPin(kitchen.stationPin)
          : null,
      });

      return this.getKitchen(kitchen.id)!;
    },
    updateKitchen(kitchen) {
      const result = updateKitchenStatement.run({
        ...kitchen,
        id: resolveKitchenIdReference(kitchen.id),
        stationPinHash: kitchen.stationPin
          ? hashStationPin(kitchen.stationPin)
          : null,
      });

      if (result.changes === 0) {
        throw new Error(`Kitchen "${kitchen.id}" not found`);
      }

      return this.getKitchen(kitchen.id)!;
    },
    listKitchenMappings() {
      return db
        .prepare(
          `
            SELECT
              menu_item_id as menuItemId,
              menu_item_name as menuItemName,
              kitchen_id as kitchenId,
              provider_item_id as providerItemId,
              provider_external_id as providerExternalId
            FROM menu_item_kitchen_mappings
            ORDER BY menu_item_name ASC
          `,
        )
        .all() as MenuItemKitchenMapping[];
    },
    upsertKitchenMapping(mapping) {
      upsertKitchenMappingStatement.run({
        ...mapping,
        kitchenId: resolveKitchenIdReference(mapping.kitchenId),
        providerItemId: mapping.providerItemId ?? null,
        providerExternalId: mapping.providerExternalId ?? null,
      });
    },
    listProviderCatalogItems() {
      return (
        selectAllProviderCatalogItems.all() as ProviderCatalogItemRow[]
      ).map(mapProviderCatalogItemRow);
    },
    upsertProviderCatalogItems(items) {
      persistProviderCatalogItems(items);
    },
    listImportedExternalOrderIds() {
      const rows = db
        .prepare(
          `
            SELECT external_id as externalId
            FROM orders
          `,
        )
        .all() as Array<{ externalId: string }>;

      return rows.map((row) => row.externalId);
    },
    saveImportedOrder(order) {
      persistImportedOrder(order);
      refreshOperationalOrderView(order.order.id);
    },
    replaceImportedOrder(order) {
      replaceImportedOrder(order);
      refreshOperationalOrderView(order.order.id);
    },
    listOrderAggregates() {
      const { orders, tickets, items } = loadAggregateRows(db);
      const ticketsByOrderId = groupAggregateRowsByOrderId(tickets);
      const itemsByOrderId = groupAggregateRowsByOrderId(items);

      return orders.map<OrderAggregate>((order) => ({
        order,
        tickets: ticketsByOrderId.get(order.id) ?? [],
        items: itemsByOrderId.get(order.id) ?? [],
      }));
    },
    listOperationalOrderAggregates(scope) {
      const { orders, tickets, items } = loadAggregateRowsForOperationalOrders(
        db,
        scope,
      );
      const ticketsByOrderId = groupAggregateRowsByOrderId(tickets);
      const itemsByOrderId = groupAggregateRowsByOrderId(items);

      return orders.map<OrderAggregate>((order) => ({
        order,
        tickets: ticketsByOrderId.get(order.id) ?? [],
        items: itemsByOrderId.get(order.id) ?? [],
      }));
    },
    listOperationalOrderViews() {
      return loadOperationalOrderViewRows(db).map(mapOperationalOrderViewRow);
    },
    getOrderAggregate(orderId: string) {
      const rows = loadAggregateRowsForOrder(db, orderId);

      if (!rows) {
        return undefined;
      }

      return {
        order: rows.order,
        tickets: rows.tickets,
        items: rows.items,
      };
    },
    cancelOrderLocally(orderId, input) {
      const timestamp = new Date().toISOString();
      const normalizedReason = input.reason.trim();
      const result = db
        .prepare(
          `
            UPDATE orders
            SET
              local_canceled_at = ?,
              local_canceled_by_area_id = ?,
              local_canceled_by_role = ?,
              local_cancellation_reason = ?,
              updated_at = ?
            WHERE id = ?
          `,
        )
        .run(
          timestamp,
          input.canceledByAreaId,
          input.canceledByRole,
          normalizedReason,
          timestamp,
          orderId,
        );

      if (result.changes === 0) {
        throw new Error(`Order "${orderId}" not found`);
      }

      refreshOperationalOrderView(orderId);
      return this.getOrderAggregate(orderId)!;
    },
    updateItemStatus(orderId, itemId, status) {
      const timestamp = new Date().toISOString();
      const result = db
        .prepare(
          `
            UPDATE order_items
            SET status = ?, updated_at = ?
            WHERE id = ? AND order_id = ?
          `,
        )
        .run(status, timestamp, itemId, orderId);

      if (result.changes === 0) {
        throw new Error(`Order item "${itemId}" not found`);
      }

      const kitchenId = db
        .prepare(
          `
            SELECT kitchen_id as kitchenId
            FROM order_items
            WHERE id = ?
          `,
        )
        .get(itemId) as { kitchenId: KitchenId } | undefined;

      if (kitchenId?.kitchenId) {
        db.prepare(
          `
            UPDATE kitchen_tickets
            SET provider_ready_at = NULL, updated_at = ?
            WHERE order_id = ? AND kitchen_id = ?
          `,
        ).run(timestamp, orderId, kitchenId.kitchenId);

        if (status === "new") {
          const activeItems = db
            .prepare(
              `
                SELECT COUNT(*) as total
                FROM order_items
                WHERE order_id = ? AND kitchen_id = ? AND status <> 'new'
              `,
            )
            .get(orderId, kitchenId.kitchenId) as { total: number };

          if (activeItems.total === 0) {
            db.prepare(
              `
                UPDATE kitchen_tickets
                SET started_at = NULL, provider_ready_at = NULL, updated_at = ?
                WHERE order_id = ? AND kitchen_id = ?
              `,
            ).run(timestamp, orderId, kitchenId.kitchenId);
          }
        } else {
          db.prepare(
            `
              UPDATE kitchen_tickets
              SET
                started_at = COALESCE(started_at, ?),
                provider_ready_at = NULL,
                updated_at = ?
              WHERE order_id = ? AND kitchen_id = ?
            `,
          ).run(timestamp, timestamp, orderId, kitchenId.kitchenId);
        }
      }

      touchTicketAndOrder(orderId, kitchenId?.kitchenId);
      refreshOperationalOrderView(orderId);
      return this.getOrderAggregate(orderId)!;
    },
    startKitchenTicket(orderId, kitchenId) {
      const resolvedKitchenId = resolveKitchenIdReference(kitchenId);
      const timestamp = new Date().toISOString();
      db.prepare(
        `
          UPDATE kitchen_tickets
          SET
            started_at = COALESCE(started_at, ?),
            provider_ready_at = NULL,
            updated_at = ?
          WHERE order_id = ? AND kitchen_id = ?
        `,
      ).run(timestamp, timestamp, orderId, resolvedKitchenId);

      touchTicketAndOrder(orderId, resolvedKitchenId);
      refreshOperationalOrderView(orderId);
      return this.getOrderAggregate(orderId)!;
    },
    completeKitchenTicket(orderId, kitchenId) {
      const resolvedKitchenId = resolveKitchenIdReference(kitchenId);
      const timestamp = new Date().toISOString();
      db.prepare(
        `
          UPDATE kitchen_tickets
          SET
            started_at = COALESCE(started_at, ?),
            provider_ready_at = NULL,
            updated_at = ?
          WHERE order_id = ? AND kitchen_id = ?
        `,
      ).run(timestamp, timestamp, orderId, resolvedKitchenId);
      db.prepare(
        `
          UPDATE order_items
          SET status = 'ready', updated_at = ?
          WHERE order_id = ? AND kitchen_id = ? AND status != 'ready'
        `,
      ).run(timestamp, orderId, resolvedKitchenId);

      touchTicketAndOrder(orderId, resolvedKitchenId);
      refreshOperationalOrderView(orderId);
      return this.getOrderAggregate(orderId)!;
    },
    archiveCompletedOrders(input) {
      const archivedAt = new Date().toISOString();
      const eligibleOrderIds = (
        db
          .prepare(
            `
              SELECT id
              FROM orders
              WHERE archived_at IS NULL
                AND updated_at < @archivedBefore
                AND (
                  local_canceled_at IS NOT NULL
                  OR NOT EXISTS (
                    SELECT 1
                    FROM order_items
                    WHERE order_items.order_id = orders.id
                      AND order_items.status <> 'ready'
                  )
                )
              ORDER BY updated_at ASC, created_at ASC
              LIMIT COALESCE(@limit, -1)
            `,
          )
          .all({
            archivedBefore: input.archivedBefore,
            limit: input.limit ?? null,
          }) as Array<{ id: string }>
      ).map((row) => row.id);

      if (eligibleOrderIds.length > 0) {
        const placeholders = eligibleOrderIds.map(() => "?").join(", ");

        db.prepare(
          `
            UPDATE orders
            SET archived_at = ?
            WHERE id IN (${placeholders})
          `,
        ).run(archivedAt, ...eligibleOrderIds);
        refreshOperationalOrderViews(eligibleOrderIds);
      }

      return {
        archivedAt,
        archivedBefore: input.archivedBefore,
        archivedOrderIds: eligibleOrderIds,
      };
    },
    listManagedKitchens() {
      return this.listKitchensForManagement();
    },
    recordInboundEvent(event) {
      const rowId = crypto.randomUUID();

      insertProviderEvent.run({
        id: rowId,
        provider: event.provider,
        deliveryKey: event.deliveryKey,
        eventType: event.eventType,
        externalOrderId: event.externalOrderId ?? null,
        payloadJson: serializeJson(event.payload),
        receivedAt: event.receivedAt,
      });

      return mapProviderEventRow(
        selectProviderEventById.get(rowId) as ProviderEventRow,
      );
    },
    getInboundEventByDeliveryKey(input) {
      const row = selectProviderEventByDeliveryKey.get({
        provider: input.provider,
        deliveryKey: input.deliveryKey,
      }) as ProviderEventRow | undefined;

      return row ? mapProviderEventRow(row) : undefined;
    },
    startSyncRun(input) {
      const rowId = crypto.randomUUID();
      const startedAt = input.startedAt ?? new Date().toISOString();

      insertSyncRun.run({
        id: rowId,
        provider: input.provider,
        trigger: input.trigger,
        startedAt,
        candidateCount: input.candidateCount ?? 0,
      });

      if (input.sourceEventId) {
        assignSyncRunToEvent.run({
          eventId: input.sourceEventId,
          syncRunId: rowId,
        });
      }

      return mapSyncRunRow(selectSyncRunById.get(rowId) as SyncRunRow);
    },
    finishSyncRun(input) {
      const finishedAt = input.finishedAt ?? new Date().toISOString();

      finishSyncRunStatement.run({
        syncRunId: input.syncRunId,
        status: input.status,
        finishedAt,
        candidateCount: input.candidateCount ?? null,
        importedCount: input.importedCount ?? null,
        ignoredCount: input.ignoredCount ?? null,
        exceptionCount: input.exceptionCount ?? null,
        errorCount: input.errorCount ?? null,
      });

      if (input.event) {
        finishSyncEventStatement.run({
          eventId: input.event.eventId,
          processStatus: input.event.processStatus,
          processedAt: input.event.processedAt ?? finishedAt,
          syncRunId: input.syncRunId,
          errorCode: input.event.errorCode ?? null,
          errorMessage: input.event.errorMessage ?? null,
        });
      }
    },
    getProviderOrder(input) {
      const row = selectProviderOrderByReference.get({
        provider: input.provider,
        externalOrderId: input.externalOrderId,
      }) as ProviderOrderRow | undefined;

      return row ? mapProviderOrderRow(row) : undefined;
    },
    listProviderOrders() {
      return (selectAllProviderOrders.all() as ProviderOrderRow[]).map(
        mapProviderOrderRow,
      );
    },
    upsertProviderOrder(state) {
      upsertProviderOrderStatement.run({
        provider: state.provider,
        externalOrderId: state.externalOrderId,
        providerStatus: state.providerStatus,
        lifecycle: state.lifecycle,
        snapshotHash: state.snapshotHash,
        normalizedJson: serializeJson(state.snapshot),
        lastSeenAt: state.lastSeenAt,
        lastAppliedAt: state.lastAppliedAt,
        importedOrderId: state.importedOrderId,
      });

      const orderId =
        state.importedOrderId ??
        resolveOrderIdByExternalId(state.externalOrderId);

      if (orderId) {
        refreshOperationalOrderView(orderId);
      }
    },
    openOrRefreshException(input) {
      const existingRow = selectMatchingUnresolvedException.get({
        provider: input.provider,
        kind: input.kind,
        externalOrderId: input.externalOrderId ?? null,
        orderId: input.orderId ?? null,
      }) as SyncExceptionRow | undefined;
      const detectedAt = input.detectedAt ?? new Date().toISOString();
      const lastSeenAt = input.lastSeenAt ?? detectedAt;

      if (existingRow) {
        refreshSyncException.run({
          id: existingRow.id,
          sourceEventId: input.sourceEventId ?? null,
          summary: input.summary,
          detailsJson: serializeJson(input.details),
          lastSeenAt,
        });

        const record = mapSyncExceptionRow(
          selectSyncExceptionById.get(existingRow.id) as SyncExceptionRow,
        );

        if (record.orderId) {
          refreshOperationalOrderView(record.orderId);
        }

        return record;
      }

      const rowId = crypto.randomUUID();
      insertSyncException.run({
        id: rowId,
        provider: input.provider,
        externalOrderId: input.externalOrderId ?? null,
        orderId: input.orderId ?? null,
        sourceEventId: input.sourceEventId ?? null,
        kind: input.kind,
        summary: input.summary,
        detailsJson: serializeJson(input.details),
        detectedAt,
        lastSeenAt,
      });

      const record = mapSyncExceptionRow(
        selectSyncExceptionById.get(rowId) as SyncExceptionRow,
      );

      if (record.orderId) {
        refreshOperationalOrderView(record.orderId);
      }

      return record;
    },
    acknowledgeException(input) {
      const existing = selectSyncExceptionById.get(
        input.exceptionId,
      ) as SyncExceptionRow | undefined;

      if (!existing || existing.orderId !== input.orderId || existing.status === "resolved") {
        throw new Error(
          `Sync exception "${input.exceptionId}" is not linked to order "${input.orderId}" or is already resolved`,
        );
      }

      if (existing.status === "acknowledged") {
        return;
      }

      acknowledgeSyncExceptionStatement.run({
        exceptionId: input.exceptionId,
        orderId: input.orderId,
        acknowledgedAt: input.acknowledgedAt ?? new Date().toISOString(),
        acknowledgedVia: input.acknowledgedVia,
        resolutionNote: input.resolutionNote ?? null,
      });
      refreshOperationalOrderView(input.orderId);
    },
    resolveException(input) {
      resolveSyncExceptionStatement.run({
        provider: input.provider,
        kind: input.kind,
        externalOrderId: input.externalOrderId ?? null,
        orderId: input.orderId ?? null,
        resolvedAt: input.resolvedAt ?? new Date().toISOString(),
        resolvedVia: input.resolvedVia,
        resolutionNote: input.resolutionNote ?? null,
      });

      const orderId =
        input.orderId ??
        resolveOrderIdByExternalId(input.externalOrderId ?? null);

      if (orderId) {
        refreshOperationalOrderView(orderId);
      }
    },
    listUnresolvedSyncExceptions() {
      return (selectUnresolvedExceptions.all() as SyncExceptionRow[]).map(
        mapSyncExceptionRow,
      );
    },
    listUnresolvedSyncExceptionsByOrderIds(orderIds) {
      if (orderIds.length === 0) {
        return [];
      }

      const placeholders = orderIds.map(() => "?").join(", ");
      const rows = db
        .prepare(
          `
            SELECT
              id,
              provider,
              external_order_id as externalOrderId,
              order_id as orderId,
              source_event_id as sourceEventId,
              kind,
              status,
              summary,
              details_json as detailsJson,
              detected_at as detectedAt,
              last_seen_at as lastSeenAt,
              acknowledged_at as acknowledgedAt,
              acknowledged_via as acknowledgedVia,
              resolved_at as resolvedAt,
              resolved_via as resolvedVia,
              resolution_note as resolutionNote
            FROM order_sync_exceptions
            WHERE order_id IN (${placeholders})
              AND status != 'resolved'
            ORDER BY last_seen_at DESC, detected_at DESC
          `,
        )
        .all(...orderIds) as SyncExceptionRow[];

      return rows.map(mapSyncExceptionRow);
    },
    getUnresolvedSyncExceptionForOrder(orderId) {
      const row = selectUnresolvedExceptionForOrder.get(
        orderId,
      ) as SyncExceptionRow | undefined;

      return row ? mapSyncExceptionRow(row) : undefined;
    },
    listSyncExceptionsForOrder(orderId) {
      return (selectSyncExceptionsForOrder.all(orderId) as SyncExceptionRow[]).map(
        mapSyncExceptionRow,
      );
    },
    runInTransaction<T>(work: () => T): T {
      return runAtomicWork(work) as T;
    },
  };

  return repositoryApi;
}

function seedDemoOperationalScenarios(repository: ProductionRepository) {
  const kitchen1Id = getDefaultOperationalKitchenByReference("kitchen-1")!.id;
  const kitchen2Id = getDefaultOperationalKitchenByReference("kitchen-2")!.id;

  repository.startKitchenTicket("order_anota-102", kitchen1Id);
  repository.completeKitchenTicket("order_anota-102", kitchen1Id);
  repository.startKitchenTicket("order_anota-102", kitchen2Id);

  repository.startKitchenTicket("order_anota-103", kitchen1Id);
  repository.completeKitchenTicket("order_anota-103", kitchen1Id);
  repository.startKitchenTicket("order_anota-103", kitchen2Id);
  repository.completeKitchenTicket("order_anota-103", kitchen2Id);

  repository.startKitchenTicket("order_anota-104", kitchen1Id);
}

function seedDemoSyncExceptions(repository: SqliteProductionRepository) {
  const changedDetectedAt = new Date(Date.now() - 5 * 60_000).toISOString();
  const changedSeenAt = new Date(Date.now() - 2 * 60_000).toISOString();
  const failedDetectedAt = new Date(Date.now() - 4 * 60_000).toISOString();
  const failedSeenAt = new Date(Date.now() - 90_000).toISOString();

  repository.openOrRefreshException({
    provider: "anota_ai",
    kind: "changed_externally",
    externalOrderId: "anota-101",
    orderId: "order_anota-101",
    summary: "Pedido Pedido 101 divergiu externamente após a importação",
    details: {
      diffs: [
        {
          type: "quantity_changed",
          externalItemId: "101-1",
        },
        {
          type: "order_notes_changed",
        },
      ],
    },
    detectedAt: changedDetectedAt,
    lastSeenAt: changedSeenAt,
  });

  repository.openOrRefreshException({
    provider: "anota_ai",
    kind: "ingestion_failed",
    externalOrderId: "anota-999",
    orderId: null,
    summary: "Falha técnica na sincronização do pedido externo",
    details: {
      errorCode: "provider_fetch_failed",
      errorMessage: "Pedido externo não pôde ser hidratado pelo provedor.",
      stage: "fetch",
    },
    detectedAt: failedDetectedAt,
    lastSeenAt: failedSeenAt,
  });
}

function initializeRepository({
  applyDemoScenarios,
  db,
  importProviderOrders,
  initialKitchenMappings,
  provider,
  seedDemoExceptions,
}: {
  applyDemoScenarios: boolean;
  db: SqliteDatabase;
  importProviderOrders: boolean;
  initialKitchenMappings: readonly MenuItemKitchenMapping[];
  provider: OrderProviderPort;
  seedDemoExceptions: boolean;
}) {
  migrate(db);
  seedStaticData(db, initialKitchenMappings);

  const nextRepository = createProductionRepository(db);

  if (importProviderOrders) {
    const syncResult = syncOrders(nextRepository, provider);

    if (syncResult.skipped.length > 0) {
      for (const skippedOrder of syncResult.skipped) {
        console.warn(
          `[order-sync] skipped ${skippedOrder.externalId} (${skippedOrder.reference}) due to missing mapping for ${skippedOrder.providerExternalId}`,
        );
      }
    }
  }

  if (applyDemoScenarios) {
    seedDemoOperationalScenarios(nextRepository);
  }

  if (seedDemoExceptions && importProviderOrders) {
    seedDemoSyncExceptions(nextRepository);
  }

  return nextRepository;
}

export interface ProductionTestContext {
  database: SqliteDatabase;
  close(): void;
  repository: SqliteProductionRepository;
}

export function createProductionTestContext({
  applyDemoScenarios = false,
  importProviderOrders = false,
  initialKitchenMappings = listMockKitchenMappings(),
  provider = createMockOrderProvider(),
  seedDemoExceptions = false,
}: {
  applyDemoScenarios?: boolean;
  importProviderOrders?: boolean;
  initialKitchenMappings?: readonly MenuItemKitchenMapping[];
  provider?: OrderProviderPort;
  seedDemoExceptions?: boolean;
} = {}): ProductionTestContext {
  const db = createDatabase(":memory:");
  const nextRepository = initializeRepository({
    applyDemoScenarios,
    db,
    importProviderOrders,
    initialKitchenMappings,
    provider,
    seedDemoExceptions,
  });

  return {
    database: db,
    close() {
      db.close();
    },
    repository: nextRepository,
  };
}

function getRuntimeRepositoryConfig(env: NodeJS.ProcessEnv = process.env) {
  const mode = parseOrderSyncProviderMode(env.BISTRO_ORDER_SYNC_PROVIDER_MODE) ?? "mock";

  if (mode === "anota_ai") {
    return {
      applyDemoScenarios: false,
      importProviderOrders: false,
      initialKitchenMappings: [],
      provider: createMockOrderProvider(),
      seedDemoExceptions: false,
    } as const;
  }

  return {
    applyDemoScenarios: true,
    importProviderOrders: true,
    initialKitchenMappings: listMockKitchenMappings(),
    provider: createMockOrderProvider(),
    seedDemoExceptions: true,
  } as const;
}

export function getProductionRepository() {
  if (!repository) {
    database = createDatabase(getConfiguredDatabasePath());
    repository = initializeRepository({
      db: database,
      ...getRuntimeRepositoryConfig(),
    });
  }

  return repository;
}

export function resetProductionRepositoryForTests() {
  if (database) {
    database.close();
  }

  database = undefined;
  repository = undefined;
}
