"use client";

import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  ArrowUpRight,
  Building2,
  KeyRound,
  Plus,
  ShieldCheck,
  Sparkles,
} from "lucide-react";
import Link from "next/link";
import { useState } from "react";

import type {
  KitchenManagementPageData,
  KitchenManagementRecord,
} from "@/src/application/kitchen-management-service";
import { AreaSwitchButton } from "@/src/components/kds/area-switch-button";
import { Button } from "@/src/components/ui/button";
import { Card } from "@/src/components/ui/card";
import { Input } from "@/src/components/ui/input";
import { fetchJson, isFetchJsonError } from "@/src/lib/fetch-json";
import { cn, formatOperationalTime } from "@/src/lib/utils";

function fetchKitchenManagementData() {
  return fetchJson<KitchenManagementPageData>("/api/kitchens");
}

function toDraftKitchenSlug(value: string) {
  return value
    .trim()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

function getRoleLabel(role: "manager" | "admin") {
  return role === "admin" ? "Administracao" : "Gerencia";
}

function getStatusLabel(kitchen: Pick<KitchenManagementRecord, "activationStatus">) {
  return kitchen.activationStatus === "active" ? "Ativa" : "Rascunho";
}

function getStatusTone(kitchen: Pick<KitchenManagementRecord, "activationStatus">) {
  return kitchen.activationStatus === "active"
    ? "border-[var(--accent-ready)] bg-[color-mix(in_oklab,var(--accent-ready)_16%,transparent)] text-[var(--accent-ready)]"
    : "border-[color-mix(in_oklab,var(--accent-warm)_42%,white)] bg-[color-mix(in_oklab,var(--accent-warm)_12%,white)] text-[color-mix(in_oklab,var(--accent-warm)_82%,black)]";
}

interface KitchenDraftFormState {
  activationStatus: "active" | "draft";
  description: string;
  name: string;
  slug: string;
  stationPin: string;
}

function buildKitchenFormState(kitchen: KitchenManagementRecord): KitchenDraftFormState {
  return {
    activationStatus: kitchen.activationStatus,
    description: kitchen.description,
    name: kitchen.name,
    slug: kitchen.slug,
    stationPin: "",
  };
}

export function KitchenManagementClient({
  initialData,
  role,
}: {
  initialData?: KitchenManagementPageData;
  role: "manager" | "admin";
}) {
  const queryClient = useQueryClient();
  const [draftName, setDraftName] = useState("");
  const [draftSlug, setDraftSlug] = useState("");
  const [draftDescription, setDraftDescription] = useState("");
  const [draftStationPin, setDraftStationPin] = useState("");
  const [draftActivationStatus, setDraftActivationStatus] = useState<"active" | "draft">(
    "draft",
  );
  const [slugTouched, setSlugTouched] = useState(false);
  const [feedback, setFeedback] = useState<{
    message: string;
    tone: "error" | "success";
  } | null>(null);
  const [kitchenForms, setKitchenForms] = useState<
    Record<string, KitchenDraftFormState>
  >({});

  const resolvedDraftSlug = slugTouched
    ? draftSlug
    : toDraftKitchenSlug(draftName);

  const kitchensQuery = useQuery({
    initialData,
    queryFn: fetchKitchenManagementData,
    queryKey: ["kitchens", "management"],
  });

  const kitchens = kitchensQuery.data?.kitchens ?? [];

  const createKitchenMutation = useMutation({
    mutationFn: async () =>
      fetchJson<{ kitchen: KitchenManagementRecord }>("/api/kitchens", {
        body: JSON.stringify({
          activationStatus: draftActivationStatus,
          description: draftDescription,
          name: draftName,
          slug: resolvedDraftSlug,
          stationPin: draftStationPin,
        }),
        headers: {
          "Content-Type": "application/json",
        },
        method: "POST",
      }),
    onError(error) {
      setFeedback({
        message: isFetchJsonError(error)
          ? error.message
          : "Nao foi possivel cadastrar a cozinha agora.",
        tone: "error",
      });
    },
    onSuccess: async ({ kitchen }) => {
      setFeedback({
        message:
          kitchen.activationStatus === "active"
            ? `${kitchen.name} foi cadastrada e ativada para operacao.`
            : `${kitchen.name} foi cadastrada como cozinha em configuracao.`,
        tone: "success",
      });
      setDraftName("");
      setDraftSlug("");
      setDraftDescription("");
      setDraftStationPin("");
      setDraftActivationStatus("draft");
      setSlugTouched(false);
      await queryClient.invalidateQueries({
        queryKey: ["kitchens", "management"],
      });
    },
  });

  const updateKitchenMutation = useMutation({
    mutationFn: async ({
      activationStatus,
      kitchenId,
    }: {
      activationStatus?: "active" | "draft";
      kitchenId: string;
    }) => {
      const kitchen =
        kitchens.find((candidate) => candidate.id === kitchenId) ?? null;
      const formState =
        kitchenForms[kitchenId] ?? (kitchen ? buildKitchenFormState(kitchen) : null);

      if (!formState) {
        throw new Error("Kitchen form state not found");
      }

      return fetchJson<{ kitchen: KitchenManagementRecord }>(
        `/api/kitchens/${kitchenId}`,
        {
          body: JSON.stringify({
            activationStatus: activationStatus ?? formState.activationStatus,
            description: formState.description,
            name: formState.name,
            slug: formState.slug,
            stationPin: formState.stationPin,
          }),
          headers: {
            "Content-Type": "application/json",
          },
          method: "PATCH",
        },
      );
    },
    onError(error) {
      setFeedback({
        message: isFetchJsonError(error)
          ? error.message
          : "Nao foi possivel atualizar a cozinha agora.",
        tone: "error",
      });
    },
    onSuccess: async ({ kitchen }) => {
      setFeedback({
        message:
          kitchen.activationStatus === "active"
            ? `${kitchen.name} esta pronta para aparecer no acesso e no board.`
            : `${kitchen.name} foi atualizada com sucesso.`,
        tone: "success",
      });
      setKitchenForms((current) => ({
        ...current,
        [kitchen.id]: buildKitchenFormState(kitchen),
      }));
      await queryClient.invalidateQueries({
        queryKey: ["kitchens", "management"],
      });
    },
  });

  return (
    <main className="min-h-screen px-4 py-4 md:px-6 md:py-6">
      <div className="mx-auto flex max-w-[1480px] flex-col gap-6">
        <header className="grid gap-4 rounded-[2.2rem] border border-[var(--panel-border)] bg-[linear-gradient(135deg,rgba(252,245,233,0.92),rgba(255,255,255,0.88))] p-6 shadow-[0_24px_70px_rgba(34,30,25,0.12)] lg:grid-cols-[1.15fr_0.85fr]">
          <div className="space-y-4">
            <div className="flex flex-wrap items-center gap-3">
              <span className="rounded-full border border-[var(--panel-border-strong)] bg-[var(--accent-hot)]/20 px-3 py-1 font-mono text-xs uppercase tracking-[0.28em] text-[var(--accent-hot)]">
                Vó Ziluca
              </span>
              <span className="font-mono text-xs uppercase tracking-[0.28em] text-[var(--ink-muted)]">
                Cadastro protegido de cozinhas
              </span>
            </div>

            <div className="space-y-3">
              <h1 className="font-display text-5xl uppercase tracking-[0.08em] text-[var(--ink-strong)] md:text-7xl">
                Operacao real por cozinha
              </h1>
              <p className="max-w-3xl text-base leading-7 text-[var(--ink-soft)] md:text-lg">
                Cada cozinha possui UUID interno, slug tecnico separado, PIN
                proprio e ativacao manual. Somente cozinhas ativas entram no
                acesso operacional e passam a aparecer automaticamente no board
                e no catalogo.
              </p>
            </div>
          </div>

          <div className="grid gap-3 sm:grid-cols-2">
            <Card className="rounded-[1.8rem] border-[var(--panel-border)] bg-[rgba(255,255,255,0.74)] p-4">
              <div className="mb-8 flex items-center justify-between">
                <span className="font-mono text-[11px] uppercase tracking-[0.22em] text-[var(--ink-muted)]">
                  Perfil ativo
                </span>
                <ShieldCheck className="size-4 text-[var(--accent-hot)]" />
              </div>
              <div className="font-display text-4xl uppercase tracking-[0.08em] text-[var(--ink-strong)]">
                {getRoleLabel(role)}
              </div>
            </Card>

            <Card className="rounded-[1.8rem] border-[var(--panel-border)] bg-[rgba(255,255,255,0.74)] p-4">
              <div className="mb-8 flex items-center justify-between">
                <span className="font-mono text-[11px] uppercase tracking-[0.22em] text-[var(--ink-muted)]">
                  Cozinhas registradas
                </span>
                <Building2 className="size-4 text-[var(--accent-hot)]" />
              </div>
              <div className="font-display text-4xl uppercase tracking-[0.08em] text-[var(--ink-strong)]">
                {kitchens.length}
              </div>
            </Card>
          </div>
        </header>

        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex flex-wrap items-center gap-3">
            <Button asChild data-testid="open-dashboard-action" variant="secondary">
              <Link href="/">
                Board
                <ArrowUpRight className="size-4" />
              </Link>
            </Button>
            <Button asChild data-testid="open-catalog-action" variant="secondary">
              <Link href="/catalog">
                Catálogo
                <ArrowUpRight className="size-4" />
              </Link>
            </Button>
          </div>

          <AreaSwitchButton />
        </div>

        <section className="grid gap-5 xl:grid-cols-[0.95fr_1.05fr]">
          <Card className="rounded-[2rem] border-[var(--panel-border-strong)] bg-[linear-gradient(180deg,rgba(255,255,255,0.94),rgba(249,244,235,0.98))] p-5">
            <div className="space-y-5">
              <div className="space-y-2">
                <p className="font-mono text-xs uppercase tracking-[0.24em] text-[var(--ink-muted)]">
                  Nova cozinha
                </p>
                <h2 className="font-display text-3xl uppercase tracking-[0.08em] text-[var(--ink-strong)]">
                  Registrar cozinha real
                </h2>
                <p className="text-sm leading-6 text-[var(--ink-soft)]">
                  O UUID e gerado automaticamente. Se o PIN vier preenchido e o
                  status for ativo, a cozinha ja entra no acesso operacional.
                </p>
              </div>

              <div className="grid gap-4">
                <label className="space-y-2">
                  <span className="font-mono text-[11px] uppercase tracking-[0.22em] text-[var(--ink-muted)]">
                    Nome visivel
                  </span>
                  <Input
                    data-testid="kitchen-name-input"
                    onChange={(event) => setDraftName(event.target.value)}
                    placeholder="Ex.: Cozinha de sobremesas"
                    value={draftName}
                  />
                </label>

                <label className="space-y-2">
                  <span className="font-mono text-[11px] uppercase tracking-[0.22em] text-[var(--ink-muted)]">
                    Slug tecnico
                  </span>
                  <Input
                    data-testid="kitchen-slug-input"
                    onChange={(event) => {
                      setSlugTouched(true);
                      setDraftSlug(event.target.value);
                    }}
                    placeholder="Ex.: cozinha-de-sobremesas"
                    value={resolvedDraftSlug}
                  />
                </label>

                <label className="space-y-2">
                  <span className="font-mono text-[11px] uppercase tracking-[0.22em] text-[var(--ink-muted)]">
                    Descricao operacional
                  </span>
                  <Input
                    data-testid="kitchen-description-input"
                    onChange={(event) => setDraftDescription(event.target.value)}
                    placeholder="Ex.: Linha fria e sobremesas montadas"
                    value={draftDescription}
                  />
                </label>

                <label className="space-y-2">
                  <span className="font-mono text-[11px] uppercase tracking-[0.22em] text-[var(--ink-muted)]">
                    PIN inicial da estacao
                  </span>
                  <Input
                    data-testid="kitchen-pin-input"
                    inputMode="numeric"
                    onChange={(event) => setDraftStationPin(event.target.value)}
                    placeholder="4 a 8 digitos"
                    value={draftStationPin}
                  />
                </label>

                <label className="space-y-2">
                  <span className="font-mono text-[11px] uppercase tracking-[0.22em] text-[var(--ink-muted)]">
                    Status inicial
                  </span>
                  <select
                    className="h-11 rounded-[1rem] border border-[var(--panel-border)] bg-white px-4 text-sm text-[var(--ink-strong)]"
                    onChange={(event) =>
                      setDraftActivationStatus(
                        event.target.value === "active" ? "active" : "draft",
                      )
                    }
                    value={draftActivationStatus}
                  >
                    <option value="draft">Rascunho</option>
                    <option value="active">Ativa</option>
                  </select>
                </label>
              </div>

              {feedback ? (
                <div
                  className={cn(
                    "rounded-[1.4rem] border px-4 py-3 text-sm leading-6",
                    feedback.tone === "success"
                      ? "border-[var(--accent-ready)] bg-[color-mix(in_oklab,var(--accent-ready)_10%,white)] text-[var(--ink-strong)]"
                      : "border-[color-mix(in_oklab,var(--accent-hot)_42%,white)] bg-[color-mix(in_oklab,var(--accent-hot)_12%,white)] text-[var(--ink-strong)]",
                  )}
                  data-testid="kitchen-management-feedback"
                >
                  {feedback.message}
                </div>
              ) : null}

              <div className="flex flex-wrap items-center gap-3">
                <Button
                  data-testid="create-kitchen-action"
                  disabled={createKitchenMutation.isPending}
                  onClick={() => createKitchenMutation.mutate()}
                  type="button"
                >
                  <Plus className="size-4" />
                  Cadastrar cozinha
                </Button>
                <p className="font-mono text-[11px] uppercase tracking-[0.2em] text-[var(--ink-muted)]">
                  Rascunho ou ativacao imediata
                </p>
              </div>
            </div>
          </Card>

          <Card className="rounded-[2rem] border-[var(--panel-border-strong)] bg-[linear-gradient(180deg,rgba(255,255,255,0.94),rgba(247,241,231,0.98))] p-5">
            <div className="space-y-5">
              <div className="flex flex-wrap items-end justify-between gap-3">
                <div className="space-y-2">
                  <p className="font-mono text-xs uppercase tracking-[0.24em] text-[var(--ink-muted)]">
                    Cadastro atual
                  </p>
                  <h2 className="font-display text-3xl uppercase tracking-[0.08em] text-[var(--ink-strong)]">
                    Cozinhas registradas
                  </h2>
                </div>
                <span className="rounded-full border border-[var(--panel-border)] bg-white/80 px-4 py-2 font-mono text-[11px] uppercase tracking-[0.2em] text-[var(--ink-muted)]">
                  Atualizado em {formatOperationalTime(kitchensQuery.data?.generatedAt ?? initialData?.generatedAt ?? new Date().toISOString())}
                </span>
              </div>

              <div className="grid gap-4">
                {kitchens.map((kitchen) => {
                  const formState = kitchenForms[kitchen.id] ?? buildKitchenFormState(kitchen);

                  return (
                    <div
                      className="rounded-[1.8rem] border border-[var(--panel-border)] bg-white/80 p-4"
                      data-testid={`managed-kitchen-card-${kitchen.id}`}
                      key={kitchen.id}
                    >
                      <div className="flex flex-wrap items-start justify-between gap-3">
                        <div className="space-y-1">
                          <p className="font-display text-2xl uppercase tracking-[0.08em] text-[var(--ink-strong)]">
                            {kitchen.name}
                          </p>
                          <p className="font-mono text-[11px] uppercase tracking-[0.18em] text-[var(--ink-muted)]">
                            UUID {kitchen.id}
                          </p>
                        </div>
                        <span
                          className={cn(
                            "rounded-full border px-3 py-1 font-mono text-[11px] uppercase tracking-[0.18em]",
                            getStatusTone(kitchen),
                          )}
                        >
                          {getStatusLabel(kitchen)}
                        </span>
                      </div>

                      <div className="mt-4 grid gap-3 md:grid-cols-2">
                        <label className="space-y-2">
                          <span className="font-mono text-[11px] uppercase tracking-[0.18em] text-[var(--ink-muted)]">
                            Nome
                          </span>
                          <Input
                            onChange={(event) =>
                              setKitchenForms((current) => ({
                                ...current,
                                [kitchen.id]: {
                                  ...formState,
                                  name: event.target.value,
                                },
                              }))
                            }
                            value={formState.name}
                          />
                        </label>

                        <label className="space-y-2">
                          <span className="font-mono text-[11px] uppercase tracking-[0.18em] text-[var(--ink-muted)]">
                            Slug
                          </span>
                          <Input
                            onChange={(event) =>
                              setKitchenForms((current) => ({
                                ...current,
                                [kitchen.id]: {
                                  ...formState,
                                  slug: event.target.value,
                                },
                              }))
                            }
                            value={formState.slug}
                          />
                        </label>

                        <label className="space-y-2 md:col-span-2">
                          <span className="font-mono text-[11px] uppercase tracking-[0.18em] text-[var(--ink-muted)]">
                            Descricao
                          </span>
                          <Input
                            onChange={(event) =>
                              setKitchenForms((current) => ({
                                ...current,
                                [kitchen.id]: {
                                  ...formState,
                                  description: event.target.value,
                                },
                              }))
                            }
                            value={formState.description}
                          />
                        </label>

                        <label className="space-y-2">
                          <span className="font-mono text-[11px] uppercase tracking-[0.18em] text-[var(--ink-muted)]">
                            Novo PIN da estacao
                          </span>
                          <Input
                            inputMode="numeric"
                            onChange={(event) =>
                              setKitchenForms((current) => ({
                                ...current,
                                [kitchen.id]: {
                                  ...formState,
                                  stationPin: event.target.value,
                                },
                              }))
                            }
                            placeholder={
                              kitchen.stationPinConfigured
                                ? "Deixe vazio para manter"
                                : "Obrigatorio para ativar"
                            }
                            value={formState.stationPin}
                          />
                        </label>

                        <label className="space-y-2">
                          <span className="font-mono text-[11px] uppercase tracking-[0.18em] text-[var(--ink-muted)]">
                            Status
                          </span>
                          <select
                            className="h-11 rounded-[1rem] border border-[var(--panel-border)] bg-white px-4 text-sm text-[var(--ink-strong)]"
                            onChange={(event) =>
                              setKitchenForms((current) => ({
                                ...current,
                                [kitchen.id]: {
                                  ...formState,
                                  activationStatus:
                                    event.target.value === "active" ? "active" : "draft",
                                },
                              }))
                            }
                            value={formState.activationStatus}
                          >
                            <option value="draft">Rascunho</option>
                            <option value="active">Ativa</option>
                          </select>
                        </label>
                      </div>

                      <div className="mt-4 flex flex-wrap items-center gap-3">
                        <span className="inline-flex items-center gap-2 rounded-full border border-[var(--panel-border)] bg-[var(--panel)] px-3 py-1 font-mono text-[11px] uppercase tracking-[0.18em] text-[var(--ink-muted)]">
                          <KeyRound className="size-3.5" />
                          {kitchen.stationPinConfigured
                            ? "PIN configurado"
                            : "PIN pendente"}
                        </span>
                        <span className="font-mono text-[11px] uppercase tracking-[0.18em] text-[var(--ink-muted)]">
                          Criada em {formatOperationalTime(kitchen.createdAt ?? kitchen.updatedAt ?? new Date().toISOString())}
                        </span>
                      </div>

                      <div className="mt-5 flex flex-wrap gap-3">
                        <Button
                          disabled={updateKitchenMutation.isPending}
                          onClick={() =>
                            updateKitchenMutation.mutate({
                              kitchenId: kitchen.id,
                            })
                          }
                          type="button"
                          variant="secondary"
                        >
                          Salvar dados
                        </Button>
                        {kitchen.activationStatus !== "active" ? (
                          <Button
                            disabled={updateKitchenMutation.isPending}
                            onClick={() =>
                              updateKitchenMutation.mutate({
                                activationStatus: "active",
                                kitchenId: kitchen.id,
                              })
                            }
                            type="button"
                          >
                            <Sparkles className="size-4" />
                            Ativar cozinha
                          </Button>
                        ) : null}
                      </div>
                    </div>
                  );
                })}

                {kitchens.length === 0 ? (
                  <div className="rounded-[1.6rem] border border-dashed border-[var(--panel-border-strong)] bg-white/70 px-5 py-8 text-center text-sm text-[var(--ink-soft)]">
                    Nenhuma cozinha cadastrada ainda.
                  </div>
                ) : null}
              </div>
            </div>
          </Card>
        </section>
      </div>
    </main>
  );
}
