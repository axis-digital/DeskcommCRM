/**
 * O passo "onde ele organiza": LEITURA do quadro atual + proposta da IA.
 *
 * ─── Por que isto mora em `lib/`, e não na action ───────────────────────────
 * A separação do passo é deliberada: `dadosDoPasso` só LÊ (chama a IA no render
 * e devolve a proposta para a tela mostrar) e `aplicarQuadro` só ESCREVE (grava
 * o que a pessoa aprovou).
 *
 * A regra: no App Router, todo export de um módulo `"use server"` é endpoint
 * próprio. Função que recebe `orgId` do chamador e usa `createAdminClient()`
 * (service-role, sem RLS) não mora num módulo desses — a organização de uma
 * Server Action vem sempre da sessão.
 *
 * Aqui o `orgId` é parâmetro, e quem chama é o SERVIDOR no render
 * (`app/onboarding/funil/page.tsx`), com a organização tirada da sessão. Módulo
 * comum não tem endpoint.
 */
import { generateText } from "ai";

import { loadOnboardingState } from "@/app/actions/onboarding/_shared";
import { buildModel, chaveDePlataforma } from "@/lib/ai/runtime/agent";
import { loadCredential } from "@/lib/ai/credentials";
import { escolherPacote, sugerirFunil, type Sugestao } from "@/lib/onboarding/sugerir-funil";
import {
  lerPerfilDeNegocio,
  rotuloDoObjetivo,
  type ObjetivoDoNegocio,
  type PerfilDeNegocio,
} from "@/lib/onboarding/perfil-de-negocio";
import {
  contextoDoPerfil,
  objetivosExtras,
  planoDosFunisExtras,
  type FunilExistente,
} from "@/lib/onboarding/funis-por-objetivo";
import { createAdminClient } from "@/lib/supabase/admin";

/** O funil que o gatilho semeou — o que a pessoa tem antes deste passo. */
export interface QuadroAtual {
  pipelineId: string;
  nome: string;
  colunas: string[];
}

/** Um funil a mais que o perfil pede — a tela oferece, pré-marcado. */
export interface FunilExtraOferecido {
  objetivo: ObjetivoDoNegocio;
  rotulo: string;
}

export interface DadosDoPasso {
  atual: QuadroAtual | null;
  sugestao: Sugestao;
  /** Vazio sem perfil, com um objetivo só, ou quando todos os extras já existem. */
  extras: FunilExtraOferecido[];
}

/**
 * A versão publicada do funcionário criado no passo anterior.
 *
 * A sugestão sai DAQUI e não de uma configuração própria: é a chave que a pessoa
 * acabou de confirmar, e uma sugestão que funcionasse com outro modelo esconderia
 * justamente o defeito que ela precisa descobrir agora.
 */
async function cerebroDoFuncionario(
  admin: ReturnType<typeof createAdminClient>,
  orgId: string,
): Promise<{ provider: string; model: string; apiKey: string } | { erro: string }> {
  const { data: agente } = await admin
    .from("ai_agents")
    .select("published_version_id")
    .eq("organization_id", orgId)
    .eq("is_default", true)
    .maybeSingle();

  const versionId = agente?.published_version_id as string | null | undefined;
  if (!versionId) {
    // Quem pulou o passo de treinar, ou ficou com o agente em rascunho por não
    // ter número, chega aqui sem cérebro. Não é erro: é o quadro pronto.
    return { erro: "seu funcionário ainda não está no ar" };
  }

  const { data: versao } = await admin
    .from("ai_agent_versions")
    .select("provider, model, credential_id")
    .eq("id", versionId)
    .eq("organization_id", orgId)
    .maybeSingle();
  if (!versao) return { erro: "não achei a configuração do seu funcionário" };

  const provider = String(versao.provider ?? "");
  const model = String(versao.model ?? "");
  if (!provider || !model) return { erro: "seu funcionário está sem modelo definido" };

  // Mesma ordem do turno de produção e do ensaio: a credencial cadastrada vence,
  // e na falta dela vale a chave que veio na instalação.
  const credentialId = versao.credential_id as string | null;
  if (credentialId) {
    try {
      const cred = await loadCredential(credentialId, orgId);
      return { provider, model, apiKey: cred.apiKey };
    } catch {
      return { erro: "não consegui usar a chave cadastrada" };
    }
  }

  const daInstalacao = chaveDePlataforma(provider);
  if (!daInstalacao) return { erro: `esta instalação não tem chave de ${provider}` };
  return { provider, model, apiKey: daInstalacao };
}

export async function carregarQuadroAtual(
  admin: ReturnType<typeof createAdminClient>,
  orgId: string,
): Promise<QuadroAtual | null> {
  const { data: funil } = await admin
    .from("crm_pipelines")
    .select("id, name")
    .eq("organization_id", orgId)
    .eq("is_default", true)
    .eq("is_archived", false)
    .maybeSingle();
  if (!funil) return null;

  const { data: etapas } = await admin
    .from("crm_stages")
    .select("name, position")
    .eq("organization_id", orgId)
    .eq("pipeline_id", funil.id)
    .eq("is_archived", false)
    .order("position");

  return {
    pipelineId: funil.id as string,
    nome: String(funil.name ?? ""),
    colunas: (etapas ?? []).map((e) => String(e.name ?? "")),
  };
}

/**
 * O perfil do negócio gravado no passo de boas-vindas. Ausente, inválido ou
 * ilegível = `null`, e o passo se comporta exatamente como antes do perfil.
 */
export async function lerPerfilDaOrg(
  admin: ReturnType<typeof createAdminClient>,
  orgId: string,
): Promise<PerfilDeNegocio | null> {
  const { data, error } = await admin
    .from("organizations")
    .select("settings")
    .eq("id", orgId)
    .maybeSingle();
  if (error || !data) return null;
  return lerPerfilDeNegocio(data.settings);
}

/** Todos os funis da organização, arquivados inclusive (o slug deles segue ocupado). */
export async function lerFunisDaOrg(
  admin: ReturnType<typeof createAdminClient>,
  orgId: string,
): Promise<FunilExistente[] | { erro: string }> {
  const { data, error } = await admin
    .from("crm_pipelines")
    .select("id, name, slug, position, is_archived, settings")
    .eq("organization_id", orgId)
    .order("position");
  if (error) return { erro: error.message };
  return (data ?? []).map((f) => ({
    id: String(f.id),
    name: String(f.name ?? ""),
    slug: String(f.slug ?? ""),
    position: Number(f.position ?? 0),
    is_archived: Boolean(f.is_archived),
    settings: f.settings,
  }));
}

/**
 * O que a tela precisa para se desenhar: o quadro que existe hoje e a proposta.
 *
 * Roda no SERVIDOR, no render da página — não num clique. A pessoa chega no
 * passo com a proposta pronta na tela; pedir que ela clique em "gerar sugestão"
 * primeiro cobraria um passo a mais para chegar ao mesmo lugar.
 */
export async function dadosDoPasso(orgId: string, negocio: string): Promise<DadosDoPasso> {
  const admin = createAdminClient();
  const atual = await carregarQuadroAtual(admin, orgId);

  let oQueFaz = "";
  try {
    const { state } = await loadOnboardingState(orgId);
    oQueFaz = state.welcome?.o_que_faz ?? "";
  } catch {
    oQueFaz = "";
  }

  const perfil = await lerPerfilDaOrg(admin, orgId);
  const funis = await lerFunisDaOrg(admin, orgId);
  // Os extras que ainda não têm funil: o plano já descarta objetivo existente,
  // então ele mesmo diz o que oferecer. O funil padrão sai da conta — é o
  // quadro de cima, que ainda vai receber o 1º objetivo.
  const outros = "erro" in funis ? [] : funis.filter((f) => f.id !== atual?.pipelineId);
  const extras = planoDosFunisExtras(objetivosExtras(perfil), outros).map((f) => ({
    objetivo: f.objetivo,
    rotulo: rotuloDoObjetivo(f.objetivo),
  }));

  const ctx = { nome: negocio, oQueFaz, perfil: contextoDoPerfil(perfil) };
  const cerebro = await cerebroDoFuncionario(admin, orgId);

  if ("erro" in cerebro) {
    return {
      atual,
      sugestao: {
        origem: "pacote",
        pacote: escolherPacote(ctx),
        porque: cerebro.erro,
      },
      extras,
    };
  }

  const sugestao = await sugerirFunil(ctx, async ({ system, prompt }) => {
    const r = await generateText({
      model: buildModel(cerebro.provider, cerebro.apiKey, cerebro.model),
      system,
      prompt,
      // Teto baixo de propósito: são sete linhas de JSON. Um modelo que resolva
      // discursar bate no teto em vez de queimar o crédito de quem acabou de
      // colar a chave.
      maxOutputTokens: 900,
    });
    return r.text;
  });

  return { atual, sugestao, extras };
}
