import type { OrderItemModifierPresentation } from "@/src/application/production-service";
import { cn } from "@/src/lib/utils";

export function ItemModifierList({
  modifiers,
  size = "default",
  tone = "light",
}: {
  modifiers: OrderItemModifierPresentation[];
  size?: "compact" | "default";
  tone?: "light" | "dark";
}) {
  if (modifiers.length === 0) {
    return null;
  }

  return (
    <div
      className={cn(
        "relative ml-2 pl-4",
        tone === "light"
          ? "border-l-2 border-[color-mix(in_oklab,var(--panel-border)_82%,white)]"
          : "border-l-2 border-white/12",
      )}
    >
      <span
        aria-hidden="true"
        className={cn(
          "absolute -left-[0.42rem] top-6 h-3 w-3 rounded-full border-2",
          tone === "light"
            ? "border-[color-mix(in_oklab,var(--accent-hot)_38%,white)] bg-[var(--panel-elevated)]"
            : "border-[color-mix(in_oklab,var(--accent-warm)_44%,white)] bg-[rgb(24,28,31)]",
        )}
      />
      <p
        className={cn(
          "pb-1 font-mono uppercase tracking-[0.22em]",
          size === "compact" ? "text-[9px]" : "text-[10px]",
          tone === "light"
            ? "text-[var(--ink-muted)]"
            : "text-white/55",
        )}
      >
        Adicionais
      </p>
      <div className="space-y-2 pb-1">
        {modifiers.map((modifier, index) => {
          const isCanceled = modifier.status === "canceled";

          return (
            <div
              className={cn(
                "relative rounded-[1.1rem] border px-3 py-2",
                tone === "light"
                  ? "border-[var(--panel-border)] bg-white/72"
                  : "border-white/10 bg-white/6",
                isCanceled &&
                  (tone === "light"
                    ? "border-[color-mix(in_oklab,var(--accent-hot)_36%,white)] bg-[color-mix(in_oklab,var(--accent-hot)_8%,white)]"
                    : "border-[color-mix(in_oklab,var(--accent-hot)_42%,white)] bg-[color-mix(in_oklab,var(--accent-hot)_14%,transparent)]"),
              )}
              key={`${modifier.name}:${modifier.notes ?? ""}:${index}`}
            >
              <span
                aria-hidden="true"
                className={cn(
                  "absolute -left-[1.05rem] top-1/2 h-px w-3 -translate-y-1/2",
                  tone === "light"
                    ? "bg-[color-mix(in_oklab,var(--panel-border)_82%,white)]"
                    : "bg-white/12",
                )}
              />
              <div className="flex items-start justify-between gap-3">
                <div className="space-y-1">
                  <p
                    className={cn(
                      "font-semibold leading-5",
                      size === "compact" ? "text-xs" : "text-sm",
                      tone === "light" ? "text-[var(--ink-strong)]" : "text-white/88",
                      isCanceled &&
                        (tone === "light"
                          ? "text-[var(--accent-hot)] line-through decoration-2"
                          : "text-[color-mix(in_oklab,var(--accent-hot)_80%,white)] line-through decoration-2"),
                    )}
                  >
                    {modifier.name}
                  </p>
                  {modifier.notes ? (
                    <p
                      className={cn(
                        size === "compact" ? "text-[11px]" : "text-xs",
                        tone === "light"
                          ? "text-[var(--ink-soft)]"
                          : "text-white/64",
                        isCanceled &&
                          (tone === "light"
                            ? "text-[var(--accent-hot)]"
                            : "text-[color-mix(in_oklab,var(--accent-hot)_76%,white)]"),
                      )}
                    >
                      {modifier.notes}
                    </p>
                  ) : null}
                </div>
                <div className="flex items-center gap-2">
                  {modifier.quantity !== null ? (
                    <span
                      className={cn(
                        "inline-flex rounded-full border px-2.5 py-1 font-mono text-[10px] uppercase tracking-[0.18em]",
                        tone === "light"
                          ? "border-[var(--panel-border)] text-[var(--ink-muted)]"
                          : "border-white/12 text-white/64",
                        isCanceled &&
                          (tone === "light"
                            ? "border-[color-mix(in_oklab,var(--accent-hot)_36%,white)] text-[var(--accent-hot)]"
                            : "border-[color-mix(in_oklab,var(--accent-hot)_42%,white)] text-[color-mix(in_oklab,var(--accent-hot)_76%,white)]"),
                      )}
                    >
                      x{modifier.quantity}
                    </span>
                  ) : null}
                  {isCanceled ? (
                    <span
                      className={cn(
                        "inline-flex rounded-full border px-2.5 py-1 text-[10px] font-semibold uppercase tracking-[0.16em]",
                        tone === "light"
                          ? "border-[color-mix(in_oklab,var(--accent-hot)_48%,white)] bg-[color-mix(in_oklab,var(--accent-hot)_12%,white)] text-[var(--accent-hot)]"
                          : "border-[color-mix(in_oklab,var(--accent-hot)_48%,white)] bg-[color-mix(in_oklab,var(--accent-hot)_12%,transparent)] text-[color-mix(in_oklab,var(--accent-hot)_80%,white)]",
                      )}
                    >
                      Cancelado
                    </span>
                  ) : null}
                </div>
              </div>
            </div>
          );
        })}
      </div>
    </div>
  );
}
