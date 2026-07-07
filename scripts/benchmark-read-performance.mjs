import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";
import { performance } from "node:perf_hooks";
import process from "node:process";
import { fileURLToPath } from "node:url";

import { chromium } from "playwright";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const projectRoot = path.resolve(__dirname, "..");
const defaultOutputPath = path.join(
  projectRoot,
  "docs",
  "artifacts",
  "read-performance-phase-6.json",
);

const defaultOptions = {
  browserRuns: 5,
  build: true,
  counts: [200, 1000, 5000],
  host: "127.0.0.1",
  iterationsPerClient: 8,
  mutationConcurrency: 4,
  mutationRequests: 24,
  outputPath: defaultOutputPath,
  port: 3201,
  readSamples: 25,
  readTimeoutMs: 15_000,
  simultaneousClients: 6,
};

const options = parseArguments(process.argv.slice(2));

async function main() {
  const startedAt = performance.now();
  const results = [];

  if (options.build) {
    console.log("[phase-6] Building production bundle");
    await runCommand("npm", ["run", "build"]);
  }

  for (const count of options.counts) {
    console.log(`[phase-6] Running scenario with ${count} seeded orders`);
    results.push(await runScenario(count));
  }

  const report = {
    generatedAt: new Date().toISOString(),
    summary: buildHighLevelSummary(results),
    system: {
      host: options.host,
      port: options.port,
      readSamples: options.readSamples,
      simultaneousClients: options.simultaneousClients,
      iterationsPerClient: options.iterationsPerClient,
      mutationRequests: options.mutationRequests,
      mutationConcurrency: options.mutationConcurrency,
      browserRuns: options.browserRuns,
    },
    scenarios: results,
    elapsedMs: round(performance.now() - startedAt),
  };

  fs.mkdirSync(path.dirname(options.outputPath), { recursive: true });
  fs.writeFileSync(options.outputPath, `${JSON.stringify(report, null, 2)}\n`);

  console.log(`[phase-6] Report written to ${path.relative(projectRoot, options.outputPath)}`);
  console.log(JSON.stringify(report.summary, null, 2));
}

async function runScenario(count) {
  const databasePath = path.join(
    projectRoot,
    "data",
    `bistro-production.phase6-${count}.sqlite`,
  );
  const prefix = `phase6-${count}`;
  const env = {
    ...process.env,
    BISTRO_ACCESS_PIN_KITCHEN_1: "1111",
    BISTRO_ACCESS_PIN_KITCHEN_2: "2222",
    BISTRO_ACCESS_PIN_SALON: "3333",
    BISTRO_ACCESS_SESSION_SECRET: "phase6-session-secret",
    BISTRO_DATABASE_PATH: databasePath,
    BISTRO_ORDER_SYNC_PROVIDER_MODE: "mock",
  };
  let serverProcess = null;

  await runCommand("node", ["scripts/reset-sqlite-db.mjs", databasePath]);

  try {
    serverProcess = startServer(env);
    await waitForServer(`http://${options.host}:${options.port}/access`);
    await runCommand("node", [
      "scripts/seed-load-orders.mjs",
      "--database",
      databasePath,
      "--count",
      String(count),
      "--prefix",
      prefix,
    ]);

    const kitchenCookie = await createAccessCookie({
      areaId: "kitchen-1",
      baseUrl: `http://${options.host}:${options.port}`,
      pin: "1111",
    });
    const salonCookie = await createAccessCookie({
      areaId: "salon",
      baseUrl: `http://${options.host}:${options.port}`,
      pin: "3333",
    });
    const boardData = await fetchJson("/api/board", kitchenCookie);
    const loadTicket = selectBenchmarkTicket(boardData, prefix);

    if (!loadTicket) {
      throw new Error(`No benchmark ticket found for scenario ${count}`);
    }

    const orderDetailPath = `/api/orders/${loadTicket.orderId}`;
    const orderDetail = await fetchJson(orderDetailPath, kitchenCookie);
    const mutableItems = orderDetail.focusItems.slice(0, 6);

    if (mutableItems.length === 0) {
      throw new Error(`No mutable items found for order ${loadTicket.orderId}`);
    }

    await warmupReads({
      kitchenCookie,
      orderDetailPath,
      salonCookie,
    });

    const endpoints = {
      board: await measureReadEndpoint({
        cookieHeader: kitchenCookie,
        label: "board",
        path: "/api/board",
      }),
      orderDetail: await measureReadEndpoint({
        cookieHeader: kitchenCookie,
        label: "order-detail",
        path: orderDetailPath,
      }),
      salon: await measureReadEndpoint({
        cookieHeader: salonCookie,
        label: "salon",
        path: "/api/salon",
      }),
    };

    const multiClient = await measureMultiClientLoad({
      kitchenCookie,
      orderDetailPath,
      salonCookie,
    });
    const mutationThroughput = await measureMutationThroughput({
      items: mutableItems,
      kitchenCookie,
      orderId: loadTicket.orderId,
    });
    const boardRender = await measureBoardRender(kitchenCookie);

    return {
      seededOrders: count,
      databasePath: path.relative(projectRoot, databasePath),
      benchmarkOrderId: loadTicket.orderId,
      readEndpoints: endpoints,
      boardRender,
      mutationThroughput,
      multiClient,
      conclusion: buildScenarioConclusion({
        boardRender,
        endpoints,
        multiClient,
      }),
    };
  } finally {
    await stopServer(serverProcess);
  }
}

async function warmupReads({
  kitchenCookie,
  orderDetailPath,
  salonCookie,
}) {
  await fetchJson("/api/board", kitchenCookie);
  await fetchJson(orderDetailPath, kitchenCookie);
  await fetchJson("/api/salon", salonCookie);
}

async function measureReadEndpoint({
  cookieHeader,
  label,
  path: targetPath,
}) {
  const endToEndDurations = [];
  const serverTotals = [];
  const repositoryReads = [];
  const readModelAssemblies = [];

  for (let index = 0; index < options.readSamples; index += 1) {
    const sample = await timedFetch(targetPath, cookieHeader);

    endToEndDurations.push(sample.durationMs);
    serverTotals.push(sample.serverTiming.total ?? sample.durationMs);
    repositoryReads.push(sample.serverTiming["repository-read"] ?? 0);
    readModelAssemblies.push(sample.serverTiming["read-model-assembly"] ?? 0);
  }

  return {
    label,
    sampleCount: options.readSamples,
    endToEndMs: summarizeSeries(endToEndDurations),
    serverTotalMs: summarizeSeries(serverTotals),
    repositoryReadMs: summarizeSeries(repositoryReads),
    readModelAssemblyMs: summarizeSeries(readModelAssemblies),
  };
}

async function measureMultiClientLoad({
  kitchenCookie,
  orderDetailPath,
  salonCookie,
}) {
  const clients = Array.from(
    { length: options.simultaneousClients },
    (_, index) => {
      const kind = index % 3;

      if (kind === 0) {
        return {
          cookieHeader: kitchenCookie,
          label: "board",
          path: "/api/board",
        };
      }

      if (kind === 1) {
        return {
          cookieHeader: kitchenCookie,
          label: "order-detail",
          path: orderDetailPath,
        };
      }

      return {
        cookieHeader: salonCookie,
        label: "salon",
        path: "/api/salon",
      };
    },
  );

  const durations = [];
  const elapsedStartedAt = performance.now();
  let requestCount = 0;

  await Promise.all(
    clients.map(async (client) => {
      for (let index = 0; index < options.iterationsPerClient; index += 1) {
        const sample = await timedFetch(client.path, client.cookieHeader);

        durations.push(sample.durationMs);
        requestCount += 1;
      }
    }),
  );

  const elapsedMs = performance.now() - elapsedStartedAt;

  return {
    clients: options.simultaneousClients,
    iterationsPerClient: options.iterationsPerClient,
    totalRequests: requestCount,
    elapsedMs: round(elapsedMs),
    requestsPerSecond: round(requestCount / (elapsedMs / 1000)),
    endToEndMs: summarizeSeries(durations),
  };
}

async function measureMutationThroughput({
  items,
  kitchenCookie,
  orderId,
}) {
  const tasks = Array.from({ length: options.mutationRequests }, (_, index) => ({
    item: items[index % items.length],
    status: index % 2 === 0 ? "in_preparation" : "new",
  }));
  const durations = [];
  let cursor = 0;
  let successCount = 0;
  const startedAt = performance.now();

  await Promise.all(
    Array.from({ length: options.mutationConcurrency }, async () => {
      while (cursor < tasks.length) {
        const currentIndex = cursor;

        cursor += 1;

        const task = tasks[currentIndex];
        const endpoint = `/api/orders/${orderId}/items/${task.item.id}`;
        const requestStartedAt = performance.now();
        const response = await fetch(`http://${options.host}:${options.port}${endpoint}`, {
          body: JSON.stringify({ status: task.status }),
          headers: {
            "content-type": "application/json",
            cookie: kitchenCookie,
          },
          method: "PATCH",
        });

        if (!response.ok) {
          const body = await response.text();
          throw new Error(`Mutation benchmark failed with ${response.status}: ${body}`);
        }

        await response.json();
        successCount += 1;
        durations.push(performance.now() - requestStartedAt);
      }
    }),
  );

  const elapsedMs = performance.now() - startedAt;

  return {
    requestCount: tasks.length,
    successCount,
    concurrency: options.mutationConcurrency,
    elapsedMs: round(elapsedMs),
    requestsPerSecond: round(successCount / (elapsedMs / 1000)),
    endToEndMs: summarizeSeries(durations),
  };
}

async function measureBoardRender(kitchenCookie) {
  const browser = await chromium.launch({ headless: true });
  const durations = [];

  try {
    for (let index = 0; index < options.browserRuns; index += 1) {
      const context = await browser.newContext();

      await context.addCookies([
        {
          name: kitchenCookie.split("=")[0],
          value: kitchenCookie.split("=").slice(1).join("="),
          url: `http://${options.host}:${options.port}`,
        },
      ]);

      const page = await context.newPage();
      const startedAt = performance.now();

      await page.goto(`http://${options.host}:${options.port}/`, {
        waitUntil: "domcontentloaded",
      });
      await page
        .getByRole("heading", { name: "Sync board para duas cozinhas" })
        .waitFor({ state: "visible", timeout: options.readTimeoutMs });

      durations.push(performance.now() - startedAt);
      await context.close();
    }
  } finally {
    await browser.close();
  }

  return {
    runs: options.browserRuns,
    visibleBoardMs: summarizeSeries(durations),
  };
}

function buildScenarioConclusion({
  boardRender,
  endpoints,
  multiClient,
}) {
  const boardP95 = endpoints.board.serverTotalMs.p95;
  const detailP95 = endpoints.orderDetail.serverTotalMs.p95;
  const salonP95 = endpoints.salon.serverTotalMs.p95;
  const worstReadP95 = Math.max(boardP95, detailP95, salonP95);
  const concurrentP95 = multiClient.endToEndMs.p95;
  const boardVisibleAvg = boardRender.visibleBoardMs.avg;

  return {
    sqliteFitForMvp:
      worstReadP95 <= 120 &&
      concurrentP95 <= 250 &&
      boardVisibleAvg <= 1500,
    dominantBottleneck:
      boardVisibleAvg > worstReadP95 * 5 ? "cliente/renderizacao" : "servidor/leitura",
    worstReadP95Ms: worstReadP95,
    concurrentP95Ms: concurrentP95,
    boardVisibleAvgMs: boardVisibleAvg,
  };
}

function buildHighLevelSummary(results) {
  const lastScenario = results[results.length - 1];
  const worstScenarioReadP95 = Math.max(
    ...results.flatMap((scenario) => [
      scenario.readEndpoints.board.serverTotalMs.p95,
      scenario.readEndpoints.orderDetail.serverTotalMs.p95,
      scenario.readEndpoints.salon.serverTotalMs.p95,
    ]),
  );
  const worstConcurrentP95 = Math.max(
    ...results.map((scenario) => scenario.multiClient.endToEndMs.p95),
  );
  const slowestBoardVisibleAvg = Math.max(
    ...results.map((scenario) => scenario.boardRender.visibleBoardMs.avg),
  );

  return {
    sqliteFitForPilot:
      results.every((scenario) => scenario.conclusion.sqliteFitForMvp),
    dominantBottleneck: lastScenario?.conclusion.dominantBottleneck ?? null,
    worstScenarioReadP95Ms: round(worstScenarioReadP95),
    worstConcurrentP95Ms: round(worstConcurrentP95),
    slowestBoardVisibleAvgMs: round(slowestBoardVisibleAvg),
  };
}

async function fetchJson(targetPath, cookieHeader) {
  const response = await fetch(`http://${options.host}:${options.port}${targetPath}`, {
    headers: {
      cookie: cookieHeader,
    },
  });

  if (!response.ok) {
    const body = await response.text();

    throw new Error(`Request to ${targetPath} failed with ${response.status}: ${body}`);
  }

  return response.json();
}

async function timedFetch(targetPath, cookieHeader) {
  const startedAt = performance.now();
  const response = await fetch(`http://${options.host}:${options.port}${targetPath}`, {
    headers: {
      cookie: cookieHeader,
    },
  });
  const durationMs = performance.now() - startedAt;

  if (!response.ok) {
    const body = await response.text();

    throw new Error(`Request to ${targetPath} failed with ${response.status}: ${body}`);
  }

  await response.text();

  return {
    durationMs: round(durationMs),
    serverTiming: parseServerTiming(response.headers.get("server-timing")),
  };
}

function selectBenchmarkTicket(boardData, prefix) {
  const allTickets = boardData.kitchens.flatMap((kitchen) =>
    kitchen.columns.flatMap((column) => column.tickets),
  );

  return (
    allTickets.find((ticket) => ticket.orderId.startsWith(`${prefix}-order-`)) ??
    allTickets[0] ??
    null
  );
}

function parseServerTiming(header) {
  if (!header) {
    return {};
  }

  return Object.fromEntries(
    header
      .split(",")
      .map((entry) => entry.trim())
      .filter(Boolean)
      .map((entry) => {
        const [name, ...parts] = entry.split(";");
        const durationPart = parts.find((part) => part.startsWith("dur="));

        return [name, durationPart ? Number(durationPart.slice(4)) : 0];
      }),
  );
}

function summarizeSeries(values) {
  const sorted = [...values].sort((left, right) => left - right);

  return {
    min: round(sorted[0] ?? 0),
    p50: round(percentile(sorted, 0.5)),
    p95: round(percentile(sorted, 0.95)),
    p99: round(percentile(sorted, 0.99)),
    max: round(sorted[sorted.length - 1] ?? 0),
    avg: round(sorted.reduce((sum, value) => sum + value, 0) / Math.max(sorted.length, 1)),
  };
}

function percentile(sortedValues, ratio) {
  if (sortedValues.length === 0) {
    return 0;
  }

  const index = Math.min(
    sortedValues.length - 1,
    Math.max(0, Math.ceil(sortedValues.length * ratio) - 1),
  );

  return sortedValues[index];
}

async function createAccessCookie({
  areaId,
  baseUrl,
  pin,
}) {
  const response = await fetch(`${baseUrl}/api/access/session`, {
    body: JSON.stringify({ areaId, pin }),
    headers: {
      "content-type": "application/json",
    },
    method: "POST",
  });

  if (!response.ok) {
    const body = await response.text();

    throw new Error(`Access bootstrap failed for ${areaId}: ${response.status} ${body}`);
  }

  const setCookie = response.headers.get("set-cookie");

  if (!setCookie) {
    throw new Error(`Access bootstrap failed for ${areaId}: missing set-cookie`);
  }

  return setCookie.split(";")[0];
}

function startServer(env) {
  const child = spawn(
    "npm",
    ["run", "start", "--", "--hostname", options.host, "--port", String(options.port)],
    {
      cwd: projectRoot,
      env,
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
  const tail = [];
  let stopping = false;

  child.stdout.on("data", (chunk) => pushTail(tail, chunk));
  child.stderr.on("data", (chunk) => pushTail(tail, chunk));
  child.on("exit", (code) => {
    if (!stopping && code !== null && code !== 0) {
      const output = tail.join("");

      console.error(`[phase-6] Server exited with code ${code}\n${output}`);
    }
  });

  child.markStopping = () => {
    stopping = true;
  };
  return child;
}

async function waitForServer(url) {
  const deadline = Date.now() + 120_000;
  let lastError = null;

  while (Date.now() < deadline) {
    try {
      const response = await fetch(url);

      if (response.ok) {
        return;
      }

      lastError = new Error(`Unexpected response ${response.status}`);
    } catch (error) {
      lastError = error;
    }

    await sleep(500);
  }

  throw new Error(`Timed out waiting for server: ${lastError?.message ?? "unknown error"}`);
}

async function stopServer(serverProcess) {
  if (!serverProcess || serverProcess.killed) {
    return;
  }

  serverProcess.markStopping?.();

  await new Promise((resolve) => {
    const timer = setTimeout(() => {
      serverProcess.kill("SIGKILL");
      resolve();
    }, 5_000);

    serverProcess.once("exit", () => {
      clearTimeout(timer);
      resolve();
    });
    serverProcess.kill("SIGTERM");
  });
}

async function runCommand(command, args) {
  await new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      cwd: projectRoot,
      env: process.env,
      stdio: "inherit",
    });

    child.on("exit", (code) => {
      if (code === 0) {
        resolve();
        return;
      }

      reject(new Error(`${command} ${args.join(" ")} exited with code ${code}`));
    });
    child.on("error", reject);
  });
}

function pushTail(tail, chunk) {
  tail.push(chunk.toString());

  if (tail.length > 40) {
    tail.shift();
  }
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function round(value) {
  return Number(value.toFixed(2));
}

function parseArguments(argv) {
  const parsed = { ...defaultOptions };

  for (let index = 0; index < argv.length; index += 1) {
    const current = argv[index];
    const next = argv[index + 1];

    switch (current) {
      case "--counts":
        parsed.counts = next
          .split(",")
          .map((value) => Number(value.trim()))
          .filter((value) => Number.isInteger(value) && value > 0);
        index += 1;
        break;
      case "--samples":
        parsed.readSamples = readPositiveInteger(next, "--samples");
        index += 1;
        break;
      case "--clients":
        parsed.simultaneousClients = readPositiveInteger(next, "--clients");
        index += 1;
        break;
      case "--iterations-per-client":
        parsed.iterationsPerClient = readPositiveInteger(
          next,
          "--iterations-per-client",
        );
        index += 1;
        break;
      case "--mutation-requests":
        parsed.mutationRequests = readPositiveInteger(next, "--mutation-requests");
        index += 1;
        break;
      case "--mutation-concurrency":
        parsed.mutationConcurrency = readPositiveInteger(
          next,
          "--mutation-concurrency",
        );
        index += 1;
        break;
      case "--browser-runs":
        parsed.browserRuns = readPositiveInteger(next, "--browser-runs");
        index += 1;
        break;
      case "--output":
        parsed.outputPath = path.resolve(projectRoot, next);
        index += 1;
        break;
      case "--port":
        parsed.port = readPositiveInteger(next, "--port");
        index += 1;
        break;
      case "--skip-build":
        parsed.build = false;
        break;
      default:
        throw new Error(`Unknown argument: ${current}`);
    }
  }

  if (parsed.counts.length === 0) {
    throw new Error("At least one scenario count is required.");
  }

  return parsed;
}

function readPositiveInteger(value, flagName) {
  const parsedValue = Number(value);

  if (!Number.isInteger(parsedValue) || parsedValue <= 0) {
    throw new Error(`Invalid value for ${flagName}: ${value}`);
  }

  return parsedValue;
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
