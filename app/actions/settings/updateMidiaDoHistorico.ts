"use server";

import { headers } from "next/headers";
import { revalidatePath } from "next/cache";
import { z } from "zod";

import { audit } from "@/lib/audit";
import { escritaDeAdminOuRecusa } from "@/lib/auth/escritaDeAdminOuRecusa";
import { semearLinhaDaInstalacao } from "@/lib/auth/politica-de-cadastro";
import { midiaDoHistoricoLigada } from "@/lib/channels/historico/interruptor";
import { ipDoCliente } from "@/lib/http/ip-do-cliente";
import { logger } from "@/lib/logger";
import { createAdminClient } from "@/lib/supabase/admin";

export type UpdateMidiaDoHistoricoResult = { ok: true } | { ok: false; error: string };

/**
 * Liga ou desliga, para a INSTALAÇÃO inteira, o download da mídia (áudio e imagem) do histórico
 * importado: a drenagem do cron e o backfill. É o freio MANUAL de disco que o dono do produto
 * escolheu no lugar de medir o espaço livre do servidor de mensagens e do Storage (o app não os enxerga): o
 * administrador da instalação desliga em `/admin/sistema` e o cron obedece na execução seguinte,
 * sem redeploy (`lib/channels/historico/interruptor.ts`).
 *
 * Mesmo gate das irmãs (`updateComportamento`, `updateModuloDaInstalacao`): `is_platform_admin`,
 * porque o objeto é o servidor, e não uma empresa. A mudança grava
 * `platform.historico_midia_updated` em `api_audit_log` com o valor ANTERIOR e o novo, e é isso
 * que responde "por que o histórico parou de baixar áudio e imagem?".
 */
const entradaSchema = z.object({ ligada: z.boolean() });

export async function updateMidiaDoHistorico(
  input: z.infer<typeof entradaSchema>,
): Promise<UpdateMidiaDoHistoricoResult> {
  const escrita = await escritaDeAdminOuRecusa();
  if (!escrita.ok) return escrita;
  const { user } = escrita.ctx;

  const parsed = entradaSchema.safeParse(input);
  if (!parsed.success) return { ok: false, error: "invalid_input" };

  const admin = createAdminClient();
  const anterior = await midiaDoHistoricoLigada(admin);

  try {
    // Sem a semente, esta gravação criaria a linha com `signup_mode='aberto'` e reabriria o
    // cadastro de quem declarou `SIGNUP_MODE=so_convite` (mesmo cuidado de `updateComportamento`).
    if (!(await semearLinhaDaInstalacao())) return { ok: false, error: "write_failed" };
    const { error } = await admin
      .from("platform_settings")
      .update({ historico_midia_ligada: parsed.data.ligada, updated_by: user.id })
      .eq("id", 1);
    if (error) {
      logger.error("mídia do histórico: não deu para gravar o interruptor", {
        codigo: error.code,
        detalhe: error.message,
      });
      return { ok: false, error: "write_failed" };
    }
  } catch (erro) {
    logger.error("mídia do histórico: gravação do interruptor falhou", {
      detalhe: erro instanceof Error ? erro.message : String(erro),
    });
    return { ok: false, error: "write_failed" };
  }

  const hdrs = await headers();
  await audit({
    action: "platform.historico_midia_updated",
    actorUserId: user.id,
    resourceType: "platform_settings",
    metadata: { de: anterior, para: parsed.data.ligada },
    requestId: hdrs.get("x-request-id"),
    ip: ipDoCliente(hdrs),
    userAgent: hdrs.get("user-agent"),
  });

  revalidatePath("/admin/sistema");
  return { ok: true };
}
