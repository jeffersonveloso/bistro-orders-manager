import type { AreaAccessRouteDependencies } from "@/app/api/_lib/area-access-route";
import { withAreaSession } from "@/app/api/_lib/area-access-route";
import {
  formatOperationalSseEvent,
  subscribeToOperationalEvents,
} from "@/src/application/operational-events";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const HEARTBEAT_INTERVAL_MS = 25_000;

/**
 * Canal de push operacional via SSE.
 *
 * Transporta apenas um sinal leve ("o pedido X mudou"); o payload continua
 * vindo das rotas REST protegidas. Por isso basta exigir uma sessao de area
 * valida (cozinha ou salao) — os dados sensiveis seguem protegidos na leitura.
 */
export async function handleGetEvents(
  request: Request,
  dependencies: AreaAccessRouteDependencies = {},
) {
  return withAreaSession(
    request,
    () => createOperationalEventStream(request),
    dependencies,
  );
}

export async function GET(request: Request) {
  return handleGetEvents(request);
}

function createOperationalEventStream(request: Request): Response {
  const encoder = new TextEncoder();
  let unsubscribe: (() => void) | undefined;
  let heartbeat: ReturnType<typeof setInterval> | undefined;
  let closed = false;

  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      const send = (chunk: string) => {
        if (closed) {
          return;
        }

        try {
          controller.enqueue(encoder.encode(chunk));
        } catch {
          cleanup();
        }
      };

      const cleanup = () => {
        if (closed) {
          return;
        }

        closed = true;
        request.signal.removeEventListener("abort", cleanup);
        unsubscribe?.();

        if (heartbeat) {
          clearInterval(heartbeat);
        }

        try {
          controller.close();
        } catch {
          // controller ja pode estar fechado
        }
      };

      // Abre o stream imediatamente para o EventSource considerar conectado.
      send(": connected\n\n");

      unsubscribe = subscribeToOperationalEvents((event) => {
        send(formatOperationalSseEvent(event));
      });

      // Heartbeat como comentario SSE: mantem a conexao viva sem disparar
      // onmessage no cliente.
      heartbeat = setInterval(() => {
        send(": ping\n\n");
      }, HEARTBEAT_INTERVAL_MS);

      if (request.signal.aborted) {
        cleanup();
        return;
      }

      request.signal.addEventListener("abort", cleanup);
    },
    cancel() {
      unsubscribe?.();

      if (heartbeat) {
        clearInterval(heartbeat);
      }

      closed = true;
    },
  });

  return new Response(stream, {
    headers: {
      "Cache-Control": "no-store, no-transform",
      Connection: "keep-alive",
      "Content-Type": "text/event-stream; charset=utf-8",
    },
  });
}
