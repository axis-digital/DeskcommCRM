/**
 * Liga a conferência ao banco e ao WAHA: uma rodada sobre todas as conexões em
 * WORKING das organizações operantes. Toda consulta filtra a organização.
 */
import { randomUUID } from "node:crypto";
import type { SupabaseClient } from "@supabase/supabase-js";

import { CHANNEL_PROVIDER_WAHA } from "@/lib/channels/capabilities";
import { logger } from "@/lib/logger";
import { ehOperante, statusDaOrgEmbutida } from "@/lib/organizacao/operante";
import { getWahaClient, type WahaClient } from "@/lib/waha/client";
import { processarEventoWaha } from "@/lib/waha/desfecho-do-webhook";

import { conferirSessao, memoriaDeTentativas, type DepsDaConferencia } from "./conferir";

const PAGINA_DE_IDS = 1000;

type Admin = Parameters<typeof processarEventoWaha>[0];
type Sessao = Parameters<typeof processarEventoWaha>[1] & {
  organization_id: string;
  id: string;
  waha_session_name: string | null;
};

export interface Rodada {
  conexoes: number;
  conexoesComErro: number;
  /** Ficaram para a próxima rodada porque o prazo acabou. */
  puladas: number;
  lidas: number;
  recuperadas: Array<{ organizationId: string; channelSessionId: string; quantas: number }>;
  falhas: number;
}

const memoria = memoriaDeTentativas();

export function depsDaSessao(admin: Admin, waha: WahaClient, sessao: Sessao): DepsDaConferencia {
  const db = admin as unknown as SupabaseClient;
  const nome = sessao.waha_session_name as string;
  return {
    listar: (p) => waha.listarMensagensRecentes(nome, p),
    obter: (chatId, id) => waha.obterMensagem(nome, chatId, id),
    async idsGravados(desde) {
      const ids: string[] = [];
      for (let de = 0; ; de += PAGINA_DE_IDS) {
        const { data, error } = await db
          .from("messages")
          .select("external_id")
          .eq("organization_id", sessao.organization_id)
          .eq("channel_session_id", sessao.id)
          .gte("sent_at", new Date(desde * 1000).toISOString())
          .not("external_id", "is", null)
          .order("id")
          .range(de, de + PAGINA_DE_IDS - 1);
        if (error) throw new Error(`messages: ${error.message}`);
        const lote = (data ?? []) as Array<{ external_id: string }>;
        ids.push(...lote.map((l) => l.external_id));
        if (lote.length < PAGINA_DE_IDS) return ids;
      }
    },
    async gruposLigados() {
      const { data, error } = await db
        .from("channel_session_groups")
        .select("group_chat_id")
        .eq("organization_id", sessao.organization_id)
        .eq("channel_session_id", sessao.id)
        .eq("enabled", true);
      if (error) throw new Error(`channel_session_groups: ${error.message}`);
      return new Set(
        ((data ?? []) as Array<{ group_chat_id: string }>).map((g) => g.group_chat_id),
      );
    },
    processar: (payload, atrasada) =>
      processarEventoWaha(
        admin,
        sessao,
        { event: "message.any", session: nome, payload },
        randomUUID(),
        null,
        { atrasada },
      ),
  };
}

export async function conferirTodasAsSessoes(
  admin: Admin,
  opcoes: { janelaMs: number; prazoMs: number },
): Promise<Rodada> {
  const rodada: Rodada = {
    conexoes: 0,
    conexoesComErro: 0,
    puladas: 0,
    lidas: 0,
    recuperadas: [],
    falhas: 0,
  };
  const waha = getWahaClient();
  if (!waha) return rodada;
  const db = admin as unknown as SupabaseClient;
  const { data, error } = await db
    .from("channel_sessions")
    .select(
      "id, organization_id, waha_session_name, webhook_secret_encrypted, status, is_warmup_complete, warmup_started_at, organizations:organization_id(status)",
    )
    .eq("provider", CHANNEL_PROVIDER_WAHA)
    .eq("status", "WORKING")
    .is("archived_at", null);
  if (error) throw new Error(`channel_sessions: ${error.message}`);

  const inicio = Date.now();
  const operantes = ((data ?? []) as unknown as Array<Sessao & { organizations?: unknown }>).filter(
    (s) => ehOperante(statusDaOrgEmbutida(s.organizations as never)),
  );
  for (const sessao of operantes) {
    if (!sessao.waha_session_name) continue;
    if (Date.now() - inicio > opcoes.prazoMs) {
      rodada.puladas += 1;
      continue;
    }
    rodada.conexoes += 1;
    try {
      const r = await conferirSessao(depsDaSessao(admin, waha, sessao), {
        janelaMs: opcoes.janelaMs,
        agora: Date.now(),
        memoria,
      });
      rodada.lidas += r.lidas;
      rodada.falhas += r.falhas;
      if (r.recuperadas > 0) {
        rodada.recuperadas.push({
          organizationId: sessao.organization_id,
          channelSessionId: sessao.id,
          quantas: r.recuperadas,
        });
      }
    } catch (err) {
      rodada.conexoesComErro += 1;
      logger.warn("[conferencia] conexão não conferida", {
        organization_id: sessao.organization_id,
        channel_session_id: sessao.id,
        detail: err instanceof Error ? err.message : String(err),
      });
    }
  }
  return rodada;
}
