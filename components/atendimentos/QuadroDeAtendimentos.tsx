"use client";

import { useCallback, useMemo, useRef, useState, type FormEvent } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useQuery, useQueryClient } from "@tanstack/react-query";

import { useActiveOrg, usePermission, useUser } from "@/hooks/auth/AuthProvider";
import { useT } from "@/hooks/i18n/useT";
import { useTagDeIdioma } from "@/hooks/i18n/useLocaleDeData";
import { useLeadTimeline } from "@/hooks/leads/useLeadTimeline";
import { useRealtimeChannel } from "@/hooks/realtime/useRealtimeChannel";
import { apiClient } from "@/lib/api/client";
import { ApiError } from "@/lib/api/types";
import { ROLE_RANK } from "@/lib/auth/types";
import {
  ESTADOS_ATENDIMENTO,
  ROTULOS_ESTADO_ATENDIMENTO,
  ROTULOS_TIPO_ATENDIMENTO,
  TIPOS_ATENDIMENTO,
  type Atendimento,
  type EstadoAtendimento,
} from "@/lib/atendimentos/contratos";
import { montarPatchDoFormulario } from "@/lib/atendimentos/patch-do-formulario";
import { resolveLeadOwner } from "@/lib/kanban/owner";
import { termoSemAcento } from "@/lib/inbox/termo-de-busca";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { Sheet, SheetContent, SheetHeader, SheetTitle } from "@/components/ui/sheet";
import { OwnerBadge } from "@/components/kanban/OwnerBadge";
import { ResponsavelDoNegocio } from "@/components/kanban/ResponsavelDoNegocio";
import { ClassificacaoComercial } from "@/components/kanban/ClassificacaoComercial";
import { LeadTimeline } from "@/components/kanban/LeadTimeline";

const CHAVE = ["atendimentos"] as const;
const ESTILO_SELECT = "min-h-11 w-full rounded-md border border-input bg-background px-3 py-2 text-base focus-visible:ring-2 focus-visible:ring-ring md:text-sm";

interface Lista {
  atendimentos: Atendimento[];
  truncado: boolean;
}

/** A conclusão de um atendimento não altera a etapa ou o resultado de venda. */
function colunaDe(item: Atendimento): EstadoAtendimento {
  const estado = item.demanda?.estado ?? "aberta";
  return estado === "encerrada" ? "resolvida" : estado;
}

function dataLocal(iso: string | null | undefined): string {
  if (!iso) return "";
  const data = new Date(iso);
  if (!Number.isFinite(data.getTime())) return "";
  return new Date(data.getTime() - data.getTimezoneOffset() * 60_000).toISOString().slice(0, 16);
}

function dataUTC(local: string): string | null {
  return local ? new Date(local).toISOString() : null;
}

function FichaDoAtendimento({ item, podeEditar, podeAtribuir }: {
  item: Atendimento;
  podeEditar: boolean;
  podeAtribuir: boolean;
}) {
  const t = useT();
  const qc = useQueryClient();
  const { lead, demanda } = item;
  const timeline = useLeadTimeline(lead.id, lead.contact_id);
  const [estado, setEstado] = useState<EstadoAtendimento | "encerrada">(demanda?.estado ?? "aberta");
  const [passo, setPasso] = useState(demanda?.proximo_passo ?? "");
  const [retorno, setRetorno] = useState(dataLocal(demanda?.proximo_passo_em));
  const [prazo, setPrazo] = useState(dataLocal(demanda?.prazo_em));
  const [salvando, setSalvando] = useState(false);
  const [erro, setErro] = useState<string | null>(null);
  const [aviso, setAviso] = useState<string | null>(null);
  const trava = useRef(false);
  const terminal = estado === "resolvida" || estado === "encerrada";

  async function salvar(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (trava.current || !podeEditar || !lead.contact_id) return;
    trava.current = true;
    setSalvando(true);
    setErro(null);
    setAviso(null);
    try {
      await apiClient.patch(`/api/v1/crm/atendimentos/${lead.id}`, montarPatchDoFormulario({
        revisao: demanda?.revision ?? 0,
        estado,
        proximoPasso: passo,
        proximoPassoEm: dataUTC(retorno),
        prazoEm: dataUTC(prazo),
      }));
      setAviso(t("Atendimento atualizado."));
      void qc.invalidateQueries({ queryKey: CHAVE });
      void qc.invalidateQueries({ queryKey: ["timeline", lead.id] });
    } catch (error) {
      setErro(error instanceof ApiError && !error.semEnvelope
        ? error.message
        : t("Não foi possível salvar o atendimento. Tente novamente."));
    } finally {
      trava.current = false;
      setSalvando(false);
    }
  }

  return (
    <div className="space-y-6 py-4">
      <section aria-label={t("Responsável")} className="space-y-2">
        <p className="text-sm font-medium">{t("Responsável")}</p>
        <ResponsavelDoNegocio
          leadId={lead.id}
          pipelineId={lead.pipeline_id}
          donoUserId={lead.owner_user_id}
          owner={resolveLeadOwner(lead, undefined)}
          podeAtribuir={podeAtribuir}
        />
        <div className="flex flex-wrap gap-3 text-sm">
          {lead.contact_id && <Link className="text-primary underline underline-offset-4" href={`/app/contacts/${lead.contact_id}`}>{t("Abrir contato")}</Link>}
          {lead.conversa?.id && <Link className="text-primary underline underline-offset-4" href={`/app/inbox?conversation=${lead.conversa.id}`}>{t("Abrir conversa")}</Link>}
          <Link className="text-primary underline underline-offset-4" href={`/app/leads/${lead.id}/pagina?voltar=${encodeURIComponent("/app/crm/atendimentos")}`}>{t("Abrir ficha original")}</Link>
        </div>
      </section>

      <ClassificacaoComercial lead={lead} podeEditar={podeEditar} />

      {!lead.contact_id ? (
        <p role="alert" className="rounded-md border border-warning p-3 text-sm">
          {t("Vincule um contato na ficha original para acompanhar etapas, prazo e próximo passo. O histórico foi preservado.")}
        </p>
      ) : podeEditar ? (
        <form className="space-y-4" onSubmit={salvar}>
          <label className="block space-y-1 text-sm">
            <span>{t("Etapa do atendimento")}</span>
            <select className={ESTILO_SELECT} value={estado} disabled={salvando} onChange={(e) => setEstado(e.target.value as EstadoAtendimento)}>
              {estado === "encerrada" && <option value="encerrada">{t("Encerrado")}</option>}
              {ESTADOS_ATENDIMENTO.map((opcao) => <option key={opcao} value={opcao}>{t(ROTULOS_ESTADO_ATENDIMENTO[opcao])}</option>)}
            </select>
          </label>
          <label className="block space-y-1 text-sm">
            <span>{t("Próximo passo")}</span>
            <Textarea value={passo} onChange={(e) => setPasso(e.target.value)} disabled={salvando} required={!terminal} maxLength={1000} rows={2} />
          </label>
          <div className="grid gap-4 sm:grid-cols-2">
            <label className="block min-w-0 space-y-1 text-sm">
              <span>{t("Quando retornar")}</span>
              <Input type="datetime-local" value={retorno} onChange={(e) => setRetorno(e.target.value)} disabled={salvando} required={!terminal} />
            </label>
            <label className="block min-w-0 space-y-1 text-sm">
              <span>{t("Prazo de resolução")}</span>
              <Input type="datetime-local" value={prazo} onChange={(e) => setPrazo(e.target.value)} disabled={salvando} />
            </label>
          </div>
          {demanda?.desfecho && <p className="text-sm">{t("Desfecho registrado")}: {demanda.desfecho}</p>}
          {erro && <p role="alert" className="text-sm text-destructive">{erro}</p>}
          {aviso && <p role="status" className="text-sm">{aviso}</p>}
          <Button type="submit" disabled={salvando}>{salvando ? t("Salvando…") : t("Salvar atendimento")}</Button>
        </form>
      ) : (
        <dl className="space-y-3 text-sm">
          <div><dt className="font-medium">{t("Etapa do atendimento")}</dt><dd>{demanda?.estado === "encerrada" ? t("Encerrado") : t(ROTULOS_ESTADO_ATENDIMENTO[colunaDe(item)])}</dd></div>
          <div><dt className="font-medium">{t("Próximo passo")}</dt><dd>{demanda?.proximo_passo ?? t("Sem próximo passo")}</dd></div>
          {demanda?.desfecho && <div><dt className="font-medium">{t("Desfecho registrado")}</dt><dd>{demanda.desfecho}</dd></div>}
        </dl>
      )}

      <section aria-label={t("Histórico")} className="space-y-2 border-t pt-4">
        <h3 className="text-sm font-medium">{t("Histórico")}</h3>
        <LeadTimeline itens={timeline.itens} chegouAoVivo={timeline.chegouAoVivo} isLoading={timeline.isLoading} isError={timeline.isError} />
      </section>
    </div>
  );
}

export function QuadroDeAtendimentos({ leadPedido = null }: { leadPedido?: string | null }) {
  const t = useT();
  const idiomaDaData = useTagDeIdioma();
  const router = useRouter();
  const org = useActiveOrg();
  const user = useUser();
  const qc = useQueryClient();
  const [selecionado, setSelecionado] = useState(leadPedido);
  const [pedidoAnterior, setPedidoAnterior] = useState(leadPedido);
  if (leadPedido !== pedidoAnterior) {
    setPedidoAnterior(leadPedido);
    setSelecionado(leadPedido);
  }
  const [busca, setBusca] = useState("");
  const [tipo, setTipo] = useState("");
  const somenteLeitura = user.support?.access_mode === "support_readonly";
  const podeEditar = !somenteLeitura && ((user.is_platform_admin && !user.support) || !!org && ROLE_RANK[org.role] >= ROLE_RANK.agent);
  const permissaoDeAtribuir = usePermission("pipeline.assign");
  const podeAtribuir = podeEditar && permissaoDeAtribuir;

  const query = useQuery({
    queryKey: CHAVE,
    queryFn: async () => (await apiClient.get<{ data: Lista }>("/api/v1/crm/atendimentos")).data,
    refetchInterval: 30_000,
  });
  const atualizar = useCallback(() => { void qc.invalidateQueries({ queryKey: CHAVE }); }, [qc]);
  const canal = useRealtimeChannel({
    name: `atendimentos-${org?.orgId ?? "nenhuma"}`,
    postgresChanges: { event: "*", schema: "public", table: "crm_leads", filter: `organization_id=eq.${org?.orgId}` },
    enabled: !!org?.orgId,
    onChange: atualizar,
  });
  const demandas = useRealtimeChannel({
    name: `demandas-atendimentos-${org?.orgId ?? "nenhuma"}`,
    postgresChanges: { event: "*", schema: "public", table: "demandas", filter: `organization_id=eq.${org?.orgId}` },
    enabled: !!org?.orgId,
    onChange: atualizar,
  });
  const itens = query.data?.atendimentos ?? [];
  const selecionadoAtual = itens.find((item) => item.lead.id === selecionado) ?? null;
  const filtro = termoSemAcento(busca.trim());
  const visiveis = itens.filter((item) => (!tipo || (item.lead.nao_comercial_tipo ?? "outros") === tipo) && (!filtro || termoSemAcento(`${item.lead.title} ${item.lead.nao_comercial_motivo ?? ""} ${item.demanda?.proximo_passo ?? ""}`).includes(filtro)));
  const formato = useMemo(() => new Intl.DateTimeFormat(idiomaDaData, { dateStyle: "short", timeStyle: "short" }), [idiomaDaData]);

  function abrir(id: string | null) {
    setSelecionado(id);
    router.replace(id ? `/app/crm/atendimentos?lead=${encodeURIComponent(id)}` : "/app/crm/atendimentos", { scroll: false });
  }

  return (
    <div className="min-w-0 space-y-5" data-testid="quadro-atendimentos">
      <header className="space-y-1">
        <h1 className="text-2xl font-semibold tracking-tight">{t("Atendimentos")}</h1>
        <p className="text-sm text-muted-foreground">{t("Informações, suporte e financeiro, acompanhados até a resolução.")}</p>
      </header>
      <div className="grid gap-3 sm:grid-cols-[minmax(0,1fr)_15rem]">
        <Input aria-label={t("Buscar atendimentos")} value={busca} onChange={(e) => setBusca(e.target.value)} placeholder={t("Buscar por assunto ou próximo passo")} />
        <label className="block text-sm">
          <span className="sr-only">{t("Filtrar por motivo")}</span>
          <select className={ESTILO_SELECT} value={tipo} onChange={(e) => setTipo(e.target.value)}>
            <option value="">{t("Todos os motivos")}</option>
            {TIPOS_ATENDIMENTO.map((opcao) => <option key={opcao} value={opcao}>{t(ROTULOS_TIPO_ATENDIMENTO[opcao])}</option>)}
          </select>
        </label>
      </div>
      {(canal.status === "channel_error" || canal.status === "timed_out" || demandas.status === "channel_error" || demandas.status === "timed_out") && (
        <p role="status" className="text-sm text-warning-fg">{t("Conexão ao vivo indisponível. A fila é conferida a cada 30 segundos.")}</p>
      )}
      {query.isLoading ? <p role="status">{t("Carregando atendimentos…")}</p> : query.isError ? (
        <div role="alert" className="space-y-3 rounded-md border p-4">
          <p>{t("Não foi possível carregar os atendimentos.")}</p>
          <Button variant="outline" onClick={() => void query.refetch()}>{t("Tentar novamente")}</Button>
        </div>
      ) : (
        <>
          {query.data?.truncado && <p role="alert" className="rounded-md border border-warning p-3 text-sm">{t("Há mais atendimentos do que os exibidos. Esta fila mostra apenas o recorte carregado.")}</p>}
          {itens.length === 0 && <p className="rounded-md border border-dashed p-6 text-sm text-muted-foreground">{t("Nenhum atendimento não comercial.")}</p>}
          <div className="grid min-w-0 gap-4 md:grid-cols-2 xl:grid-cols-4">
            {ESTADOS_ATENDIMENTO.map((etapa) => {
              const cards = visiveis.filter((item) => colunaDe(item) === etapa);
              return (
                <section key={etapa} aria-label={t(ROTULOS_ESTADO_ATENDIMENTO[etapa])} className="min-w-0 rounded-lg border bg-muted/30 p-3">
                  <h2 className="mb-3 flex items-center justify-between gap-2 text-sm font-semibold">
                    {t(ROTULOS_ESTADO_ATENDIMENTO[etapa])}<span className="rounded-full bg-background px-2 py-0.5 text-xs tabular-nums">{cards.length}</span>
                  </h2>
                  <div className="space-y-3">
                    {cards.map((item) => {
                      const owner = resolveLeadOwner(item.lead, undefined);
                      const proximo = item.demanda?.proximo_passo_em;
                      const atrasado = proximo && etapa !== "resolvida" && new Date(proximo).getTime() < Date.now();
                      return (
                        <button
                          key={item.lead.id}
                          type="button"
                          data-testid={`atendimento-card-${item.lead.id}`}
                          aria-label={`${t("Abrir atendimento")}: ${item.lead.title}`}
                          className="w-full space-y-2 rounded-md border bg-background p-3 text-left shadow-sm transition-colors hover:border-primary focus-visible:ring-2 focus-visible:ring-ring"
                          onClick={() => abrir(item.lead.id)}
                        >
                          <h3 className="break-words text-sm font-semibold">{item.lead.title}</h3>
                          <p className="text-xs text-muted-foreground">{t(ROTULOS_TIPO_ATENDIMENTO[item.lead.nao_comercial_tipo ?? "outros"])}</p>
                          <OwnerBadge ownerKind={owner.kind} ownerName={owner.name} agentVersion={owner.agentVersion} />
                          {!item.lead.contact_id ? <p className="text-xs text-warning-fg">{t("Sem contato vinculado")}</p> : (
                            <p className="break-words text-xs">{item.demanda?.proximo_passo ?? t("Definir próximo passo")}</p>
                          )}
                          {proximo && <p className="text-xs text-muted-foreground"><time dateTime={proximo}>{formato.format(new Date(proximo))}</time></p>}
                          {atrasado && <p className="text-xs font-medium text-warning-fg">{t("Retorno atrasado")}</p>}
                          {item.demanda?.estado === "encerrada" && <p className="text-xs font-medium">{t("Encerrado")}</p>}
                        </button>
                      );
                    })}
                    {cards.length === 0 && <p className="py-4 text-center text-xs text-muted-foreground">{t("Nenhum atendimento nesta etapa.")}</p>}
                  </div>
                </section>
              );
            })}
          </div>
        </>
      )}
      <Sheet open={!!selecionadoAtual} onOpenChange={(aberto) => { if (!aberto) abrir(null); }}>
        {selecionadoAtual && (
          <SheetContent className="w-full overflow-y-auto sm:max-w-2xl" aria-describedby={undefined}>
            <SheetHeader><SheetTitle>{selecionadoAtual.lead.title}</SheetTitle></SheetHeader>
            <FichaDoAtendimento key={`${selecionadoAtual.lead.id}:${selecionadoAtual.demanda?.revision ?? 0}`} item={selecionadoAtual} podeEditar={podeEditar} podeAtribuir={podeAtribuir} />
          </SheetContent>
        )}
      </Sheet>
    </div>
  );
}
