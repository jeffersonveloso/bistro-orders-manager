/**
 * Barramento de eventos operacionais in-process.
 *
 * Serve de ponte entre o ponto onde a projecao operacional muda (mutacoes
 * locais, upserts de provider, excecoes de sync) e o transporte de push
 * (SSE em `app/api/events`). O barramento nao conhece o transporte: publica
 * um evento leve com o `orderId` afetado e cada assinante decide o que fazer.
 *
 * Como o deploy atual e um processo Node unico e long-running, um conjunto de
 * listeners em memoria e suficiente. Em cenario multi-instancia isto precisaria
 * de um broker externo (fora do escopo desta fase).
 */

export interface OperationalOrderChangedEvent {
  orderId: string;
}

export type OperationalEventListener = (
  event: OperationalOrderChangedEvent,
) => void;

const listeners = new Set<OperationalEventListener>();

/**
 * Notifica todos os assinantes de que a projecao de um pedido mudou.
 *
 * A publicacao e best-effort: um assinante que lanca erro nao pode quebrar os
 * demais nem a mutacao que originou o evento.
 */
export function publishOperationalOrderChanged(
  event: OperationalOrderChangedEvent,
): void {
  for (const listener of [...listeners]) {
    try {
      listener(event);
    } catch {
      // best-effort: falha de um assinante nao propaga
    }
  }
}

/**
 * Assina eventos operacionais. Retorna uma funcao para cancelar a assinatura.
 */
export function subscribeToOperationalEvents(
  listener: OperationalEventListener,
): () => void {
  listeners.add(listener);

  return () => {
    listeners.delete(listener);
  };
}

/** Numero de assinantes ativos. Util para testes e diagnostico. */
export function getOperationalEventListenerCount(): number {
  return listeners.size;
}

/**
 * Serializa um evento no formato de um bloco `text/event-stream`.
 *
 * Mantido puro e sem dependencia de transporte para permitir teste isolado.
 */
export function formatOperationalSseEvent(
  event: OperationalOrderChangedEvent,
): string {
  return `data: ${JSON.stringify(event)}\n\n`;
}
