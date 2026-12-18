/**
 * Cron de minuto: busca no canal de WhatsApp o que o webhook não entregou
 * (`lib/channels/conferencia/`). A cada hora — e na primeira rodada depois de
 * subir — olha as últimas 24 h; nas demais, os últimos 15 minutos.
 */
import { randomUUID } from "node:crypto";
import type { NextRequest } from "next/server";

import { fail, ok } from "@/lib/api/wrappers";
import { audit } from "@/lib/audit";
import { autorizaCron } from "@/lib/auth/cron-auth";
import { conferirTodasAsSessoes } from "@/lib/channels/conferencia/executar";
import { logger } from "@/lib/logger";
import { createAdminClient } from "@/lib/supabase/admin";

export const dynamic = "force-dynamic";

const JANELA_CURTA_MS = 15 * 60_000;
const JANELA_LONGA_MS = 24 * 3_600_000;
const ENTRE_LONGAS_MS = 3_600_000;
const PRAZO_MS = 90_000;

let rodando = false;
let ultimaLonga = 0;

async function handle(req: NextRequest): Promise<Response> {
  const requestId = randomUUID();
  if (!autorizaCron(req)) {
    return fail("forbidden", "Cron secret missing or invalid.", 403, { requestId });
  }
  if (rodando) return ok({ ocupado: true }, { requestId });
  rodando = true;
  try {
    const longa = Date.now() - ultimaLonga >= ENTRE_LONGAS_MS;
    const rodada = await conferirTodasAsSessoes(createAdminClient(), {
      janelaMs: longa ? JANELA_LONGA_MS : JANELA_CURTA_MS,
      prazoMs: PRAZO_MS,
    });
    // Se sobrou conexão, a próxima rodada repete a janela longa: o que já foi
    // recuperado sai barato, e a vez chega a quem ficou.
    if (longa && rodada.puladas === 0) ultimaLonga = Date.now();
    if (rodada.recuperadas.length > 0) {
      for (const r of rodada.recuperadas) {
        await audit({
          action: "channel.mensagens_recuperadas",
          organizationId: r.organizationId,
          resourceType: "channel_session",
          resourceId: r.channelSessionId,
          requestId,
          metadata: { quantas: r.quantas, janela: longa ? "24h" : "15min", actor_type: "system" },
        });
      }
    }
    return ok(
      {
        conexoes: rodada.conexoes,
        conexoes_com_erro: rodada.conexoesComErro,
        lidas: rodada.lidas,
        recuperadas: rodada.recuperadas.reduce((s, r) => s + r.quantas, 0),
        falhas: rodada.falhas,
        puladas: rodada.puladas,
      },
      { requestId },
    );
  } catch (err) {
    logger.error("[cron conferir-mensagens] falhou", {
      request_id: requestId,
      detail: err instanceof Error ? err.message : String(err),
    });
    return fail("internal_error", "Não foi possível conferir as mensagens.", 500, { requestId });
  } finally {
    rodando = false;
  }
}

export const GET = handle;
export const POST = handle;
