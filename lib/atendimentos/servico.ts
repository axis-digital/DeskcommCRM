import type { SupabaseClient } from "@supabase/supabase-js";

import { audit } from "@/lib/audit";
import { withOwnerUserNames } from "@/lib/kanban/nome-do-dono";
import { emitLeadActivity } from "@/lib/leads/activity-emitter";
import { registraFalhaDeAtividade } from "@/lib/leads/activity-write-failure";
import { ehNaoComercial } from "@/lib/leads/elegibilidade-comercial";
import { createAdminClient } from "@/lib/supabase/admin";
import { lerPaginado, lerPaginadoEmLotes } from "@/lib/supabase/pagina";
import type { Lead } from "@/lib/types/leads";

import {
  ORIGEM_ATENDIMENTO_CRM,
  patchAtendimentoSchema,
  type Atendimento,
  type DemandaAtendimento,
  type PatchAtendimento,
  type QuadroAtendimentos,
} from "./contratos";

export interface ErroAtendimento {
  ok: false;
  codigo: string;
  mensagem: string;
  httpStatus: number;
}
export interface MutacaoAtendimento {
  ok: true;
  lead: Lead;
  demanda: DemandaAtendimento | null;
  jaEstava: boolean;
}
export type ResultadoMutacaoAtendimento = MutacaoAtendimento | ErroAtendimento;

/** A leitura de sessão prova o alcance antes de qualquer escrita service role. */
export async function lerLeadVisivel(
  supabase: SupabaseClient,
  organizationId: string,
  leadId: string,
): Promise<{ ok: true; lead: Lead } | ErroAtendimento> {
  const { data, error } = await supabase.from("crm_leads").select("*")
    .eq("organization_id", organizationId).eq("id", leadId).maybeSingle();
  if (error) return { ok: false, codigo: "internal_error", mensagem: "Não foi possível consultar o negócio.", httpStatus: 500 };
  if (!data) return { ok: false, codigo: "not_found", mensagem: "Negócio não encontrado.", httpStatus: 404 };
  return { ok: true, lead: data as Lead };
}

type NomeRpc = "fn_crm_atendimento_classificar" | "fn_crm_atendimento_restaurar" | "fn_crm_atendimento_atualizar";

/** As RPCs unem classificação, demanda e cancelamento de cadência numa transação. */
export async function executarRpcAtendimento(
  nome: NomeRpc,
  parametros: Record<string, unknown>,
): Promise<ResultadoMutacaoAtendimento> {
  const admin: SupabaseClient = createAdminClient();
  const { data, error } = await admin.rpc(nome, parametros);
  if (error) {
    if (error.code === "PT409" || error.code === "40001") return {
      ok: false, codigo: "classificacao_conflitante", mensagem: "Este atendimento mudou. Atualize antes de salvar.", httpStatus: 409,
    };
    if (error.code === "P0002") return { ok: false, codigo: "not_found", mensagem: "Atendimento não encontrado.", httpStatus: 404 };
    if (error.code === "22023" || error.code === "23514") return {
      ok: false, codigo: "validation_failed", mensagem: "Confira o contato, a etapa e o próximo passo do atendimento.", httpStatus: 422,
    };
    return { ok: false, codigo: "internal_error", mensagem: "Não foi possível salvar o atendimento.", httpStatus: 500 };
  }
  if (!data || typeof data !== "object" || !data.lead) return {
    ok: false, codigo: "internal_error", mensagem: "Não foi possível confirmar o atendimento. Atualize antes de tentar novamente.", httpStatus: 500,
  };
  return {
    ok: true,
    lead: data.lead as Lead,
    demanda: (data.demanda ?? null) as DemandaAtendimento | null,
    jaEstava: data.ja_estava === true,
  };
}

/** A fila parte dos leads sob RLS; demandas sozinhas têm alcance mais amplo. */
export async function listarAtendimentos(
  supabase: SupabaseClient,
  organizationId: string,
): Promise<{ ok: true; quadro: QuadroAtendimentos } | ErroAtendimento> {
  const leitura = await lerPaginado<Lead>((inicio, fim, contar) => supabase.from("crm_leads")
    .select<string, Lead>("*", contar ? { count: "exact" } : undefined)
    .eq("organization_id", organizationId).not("nao_comercial_em", "is", null)
    .neq("status", "archived").order("nao_comercial_em", { ascending: false }).order("id").range(inicio, fim));
  if (leitura.erro) return { ok: false, codigo: "internal_error", mensagem: "Não foi possível consultar os atendimentos.", httpStatus: 500 };
  const demandas = await lerPaginadoEmLotes<DemandaAtendimento>(leitura.linhas.map((l) => l.id), (lote, inicio, fim, contar) => supabase.from("demandas")
    .select<string, DemandaAtendimento>("*", contar ? { count: "exact" } : undefined)
    .eq("organization_id", organizationId).eq("origem", ORIGEM_ATENDIMENTO_CRM)
    .in("lead_id", lote).order("id").range(inicio, fim));
  if (demandas.erro) return { ok: false, codigo: "internal_error", mensagem: "Não foi possível consultar as etapas dos atendimentos.", httpStatus: 500 };
  const porLead = new Map(demandas.linhas.map((d) => [d.lead_id, d]));
  const leads = await withOwnerUserNames(organizationId, leitura.linhas);
  const atendimentos: Atendimento[] = leads.map((lead) => ({ lead, demanda: porLead.get(lead.id) ?? null }));
  return { ok: true, quadro: { atendimentos, truncado: leitura.truncado || demandas.truncado } };
}

export async function atualizarAtendimento(
  supabase: SupabaseClient,
  input: { organizationId: string; leadId: string; actorUserId: string; requestId: string; patch: PatchAtendimento },
): Promise<ResultadoMutacaoAtendimento> {
  const parsed = patchAtendimentoSchema.safeParse(input.patch);
  if (!parsed.success) return { ok: false, codigo: "validation_failed", mensagem: "Confira a etapa, o próximo passo e as datas do atendimento.", httpStatus: 422 };
  const leitura = await lerLeadVisivel(supabase, input.organizationId, input.leadId);
  if (!leitura.ok) return leitura;
  if (!ehNaoComercial(leitura.lead)) return { ok: false, codigo: "conflict", mensagem: "Este negócio voltou ao comercial. Atualize a tela.", httpStatus: 409 };
  if (!leitura.lead.contact_id) return { ok: false, codigo: "validation_failed", mensagem: "Vincule um contato ao negócio antes de acompanhar o atendimento.", httpStatus: 422 };
  const { expected_revision, ...patch } = parsed.data;
  const resultado = await executarRpcAtendimento("fn_crm_atendimento_atualizar", {
    p_org: input.organizationId, p_lead: input.leadId, p_actor: input.actorUserId,
    p_expected_revision: expected_revision, p_patch: patch,
  });
  if (!resultado.ok || resultado.jaEstava) return resultado;
  const campos = Object.keys(patch);
  const atividade = await emitLeadActivity(supabase, {
    organizationId: input.organizationId, leadId: input.leadId, contactId: leitura.lead.contact_id,
    sourceModule: "crm_atendimentos", sourceId: resultado.demanda?.id ?? input.leadId,
    type: patch.estado === "resolvida" ? "demand_closed" : "lead_edited",
    actor: { type: "user", id: input.actorUserId },
    reason: patch.estado === "resolvida" ? "Atendimento não comercial resolvido" : "Atendimento não comercial atualizado",
    payload: { campos, ...patch },
  });
  if (!atividade.ok) await registraFalhaDeAtividade(supabase, {
    organizationId: input.organizationId, leadId: input.leadId,
    tipo: patch.estado === "resolvida" ? "demand_closed" : "lead_edited",
    origem: "lib/atendimentos/servico", erro: atividade.error, requestId: input.requestId,
  });
  await audit({
    action: "lead.updated", actorUserId: input.actorUserId, organizationId: input.organizationId,
    resourceType: "crm_lead", resourceId: input.leadId, requestId: input.requestId,
    metadata: { operacao: "atendimento_atualizado", campos, estado: resultado.demanda?.estado ?? null },
  });
  return resultado;
}
