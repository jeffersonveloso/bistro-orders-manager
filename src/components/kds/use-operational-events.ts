"use client";

import { useQueryClient } from "@tanstack/react-query";
import { useEffect } from "react";

import {
  boardQueryKey,
  orderQueryRootKey,
  salonQueryKey,
} from "@/src/components/kds/production-client-contracts";

const EVENTS_ENDPOINT = "/api/events";

/**
 * Assina o canal de push SSE e invalida as queries afetadas.
 *
 * O evento carrega apenas o `orderId`; o dado em si continua vindo das rotas
 * REST via refetch do TanStack Query. Toda mudanca operacional pode afetar o
 * board e o salao, entao ambos sao invalidados; o detalhe e invalidado por
 * prefixo (`["order", orderId]`) para cobrir todas as cozinhas.
 *
 * Ao voltar o foco reinvalidamos board e salao para recuperar eventuais
 * eventos perdidos enquanto a aba estava em background. O `EventSource`
 * reconecta sozinho apos quedas.
 */
export function useOperationalEvents() {
  const queryClient = useQueryClient();

  useEffect(() => {
    if (typeof window === "undefined" || typeof EventSource === "undefined") {
      return;
    }

    const invalidateBoardAndSalon = () => {
      queryClient.invalidateQueries({ queryKey: boardQueryKey });
      queryClient.invalidateQueries({ queryKey: salonQueryKey });
    };

    const source = new EventSource(EVENTS_ENDPOINT);

    source.onmessage = (message) => {
      const orderId = parseOrderId(message.data);

      invalidateBoardAndSalon();

      if (orderId) {
        queryClient.invalidateQueries({
          queryKey: [...orderQueryRootKey, orderId],
        });
      }
    };

    const handleVisibilityChange = () => {
      if (document.visibilityState === "visible") {
        invalidateBoardAndSalon();
      }
    };

    document.addEventListener("visibilitychange", handleVisibilityChange);

    return () => {
      document.removeEventListener("visibilitychange", handleVisibilityChange);
      source.close();
    };
  }, [queryClient]);
}

function parseOrderId(data: unknown): string | null {
  if (typeof data !== "string") {
    return null;
  }

  try {
    const parsed = JSON.parse(data) as { orderId?: unknown };

    return typeof parsed.orderId === "string" ? parsed.orderId : null;
  } catch {
    return null;
  }
}
