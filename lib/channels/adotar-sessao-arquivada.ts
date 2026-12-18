/**
 * Reconectar o MESMO número depois de excluir o canal reaproveita a sessão arquivada.
 *
 * ─── O defeito (uma instalação em produção, 2026-12-03) ─────────────────────────────────────────
 * Excluir um canal WAHA com histórico o ARQUIVA (`archived_at`): a linha fica como âncora das FKs
 * (conversations e messages são ON DELETE RESTRICT). Reconectar abre uma `channel_sessions` NOVA, e a
 * conversa é única por (organização, contato, channel_session_id) — então cada contato que escreveu de
 * novo ganhou uma conversa gêmea, e a inbox mostrou dois históricos do mesmo número.
 *
 * ─── Por que só aqui ────────────────────────────────────────────────────────
 * A reserva (`fn_reserve_channel_connection`) não sabe qual número vai parear: ele só aparece depois do
 * QR, quando a rota de saúde o lê do transporte. Esse é o primeiro instante em que dá para dizer "este
 * número já teve um canal". A decisão e a troca moram na função SQL `fn_adotar_sessao_arquivada` (uma
 * transação, com trava); este arquivo só a chama e traduz o resultado.
 *
 * Compatibilidade com o trabalho inicial da 9913: a resolução agora passa pela
 * transação canônica. `null` significa que não houve adoção; falha exige nova
 * tentativa e nunca autoriza consolidar uma identidade concorrente.
 */
import type { SupabaseClient } from "@supabase/supabase-js";

import { ErroDeIdentidadeDoCanal } from "@/lib/waha/identidade-da-sessao";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Chave que a função SQL grava na lápide: `metadata.adotada_por = <id da sessão que assumiu>`. */
export const ADOTADA_POR = "adotada_por";

export interface AdotarSessaoArquivadaInput {
  organizationId: string;
  /** A sessão que acabou de parear, ainda sem número. */
  novaId: string;
  /** O número que o transporte acabou de observar. */
  numero: string;
}

/**
 * Devolve o id da sessão ARQUIVADA que voltou a viver (e que agora é o canal), ou `null` quando não há
 * o que adotar. `admin` é o cliente de serviço: a função é só do servidor, e a organização vai nos
 * parâmetros e em todo WHERE dela.
 */
export async function adotarSessaoArquivada(
  admin: SupabaseClient,
  input: AdotarSessaoArquivadaInput,
): Promise<string | null> {
  const numero = input.numero.trim();
  if (!numero) return null;
  try {
    const { data, error } = await admin.rpc("fn_confirmar_identidade_canal", {
      p_org: input.organizationId,
      p_sessao: input.novaId,
      p_numero: numero,
    });
    if (error || typeof data !== "string" || !UUID.test(data))
      throw new ErroDeIdentidadeDoCanal("connection_identity_pending");
    return data === input.novaId ? null : data;
  } catch {
    throw new ErroDeIdentidadeDoCanal("connection_identity_pending");
  }
}

/**
 * A sessão que a tela ainda segura virou lápide? Devolve o id de quem a assumiu. Leitura estrita:
 * só uuid em `adotada_por` conta.
 */
export function idDaAdotante(metadata: unknown): string | null {
  if (!metadata || typeof metadata !== "object" || Array.isArray(metadata)) return null;
  const valor = (metadata as Record<string, unknown>)[ADOTADA_POR];
  return typeof valor === "string" && UUID.test(valor) ? valor : null;
}
