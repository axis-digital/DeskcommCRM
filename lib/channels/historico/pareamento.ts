/** O pareamento grava intenção e cursor no banco; a aba e o processo podem morrer. */
import type { SupabaseClient } from "@supabase/supabase-js";

import { audit } from "@/lib/audit";
import { FalhaTransitoriaDeIngestao } from "@/lib/waha/falha-transitoria";

export async function registrarHistoricoDoPareamento(
  admin: SupabaseClient,
  sessao: { id: string; organization_id: string },
  status: string,
  dias: number,
): Promise<boolean> {
  if (dias <= 0 || !["SCAN_QR_CODE", "WORKING"].includes(status)) return false;
  let resposta;
  try {
    resposta = await admin.rpc(
      "fn_agendar_historico_do_pareamento" as never,
      {
        p_org: sessao.organization_id,
        p_sessao: sessao.id,
        p_status: status,
        p_dias: dias,
      } as never,
    );
  } catch {
    throw new FalhaTransitoriaDeIngestao("historico_pareamento", { message: "banco_indisponivel" });
  }
  if (resposta.error) throw new FalhaTransitoriaDeIngestao("historico_pareamento", resposta.error);
  if (resposta.data !== true) return false;
  void audit({
    action: "channel.historico_import_started",
    organizationId: sessao.organization_id,
    resourceType: "channel_session",
    resourceId: sessao.id,
    bypassedRls: true,
    metadata: { origem: "pareamento", dias },
  });
  return true;
}

export async function prepararPareamentosAguardando(
  admin: SupabaseClient,
  organizationId: string,
): Promise<number> {
  const { data, error } = await admin.rpc(
    "fn_preparar_historico_do_pareamento" as never,
    { p_org: organizationId } as never,
  );
  if (error) throw new Error(`historico_pareamento_preparar: ${error.code}`);
  return typeof data === "number" ? data : 0;
}

/** Só passagens completas/erros são reagendados; uma página parcial mantém seu cursor. */
export async function finalizarPassagemDoPareamento(
  admin: SupabaseClient,
  organizationId: string,
  importacaoId: string,
  status: string,
): Promise<string> {
  if (status !== "concluida" && status !== "erro") return status;
  const { data, error } = await admin.rpc(
    "fn_finalizar_passagem_do_pareamento" as never,
    {
      p_org: organizationId,
      p_importacao: importacaoId,
    } as never,
  );
  if (error) throw new Error(`historico_pareamento_finalizar: ${error.code}`);
  if (typeof data !== "string")
    throw new Error("historico_pareamento_finalizar: resposta_invalida");
  return data;
}
