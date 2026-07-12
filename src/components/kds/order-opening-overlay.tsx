"use client";

import { Loader2, X } from "lucide-react";
import { useEffect } from "react";

import { Button } from "@/src/components/ui/button";
import { Card } from "@/src/components/ui/card";

export function OrderOpeningOverlay({
  customerName,
  isOpen,
  onDismiss,
  reference,
}: {
  customerName?: string | null;
  isOpen: boolean;
  onDismiss(): void;
  reference?: string | null;
}) {
  useEffect(() => {
    if (!isOpen) {
      return;
    }

    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        onDismiss();
      }
    };

    window.addEventListener("keydown", handleKeyDown);

    return () => {
      window.removeEventListener("keydown", handleKeyDown);
    };
  }, [isOpen, onDismiss]);

  if (!isOpen) {
    return null;
  }

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-[rgba(24,22,19,0.62)] px-4 py-6 backdrop-blur-sm"
      data-testid="order-opening-overlay"
      onClick={onDismiss}
      role="presentation"
    >
      <Card
        aria-busy="true"
        aria-labelledby="order-opening-title"
        aria-live="assertive"
        aria-modal="true"
        className="relative w-full max-w-md space-y-5 border-[color-mix(in_oklab,var(--accent-hot)_28%,white)] bg-[rgba(255,255,255,0.98)] p-6 text-center shadow-[0_28px_90px_rgba(24,22,19,0.28)]"
        onClick={(event) => event.stopPropagation()}
        role="alertdialog"
      >
        <Button
          aria-label="Fechar carregamento"
          className="absolute right-3 top-3"
          data-testid="order-opening-overlay-dismiss"
          onClick={onDismiss}
          size="sm"
          type="button"
          variant="ghost"
        >
          <X className="size-4" />
          Fechar
        </Button>

        <div className="flex justify-center pt-2">
          <span className="grid size-16 place-items-center rounded-full border border-[color-mix(in_oklab,var(--accent-hot)_32%,white)] bg-[color-mix(in_oklab,var(--accent-hot)_10%,white)]">
            <Loader2 className="size-8 animate-spin text-[var(--accent-hot)]" />
          </span>
        </div>

        <div className="space-y-2">
          <h2
            className="font-display text-3xl uppercase tracking-[0.08em] text-[var(--ink-strong)]"
            id="order-opening-title"
          >
            Abrindo pedido
          </h2>
          <p className="text-sm leading-6 text-[var(--ink-soft)]">
            {reference
              ? `Preparando a comanda ${reference}${
                  customerName ? ` • ${customerName}` : ""
                }.`
              : "Preparando os detalhes do pedido."}
          </p>
          <p className="font-mono text-[11px] uppercase tracking-[0.2em] text-[var(--ink-muted)]">
            Pode fechar este aviso e continuar operando o board.
          </p>
        </div>
      </Card>
    </div>
  );
}
