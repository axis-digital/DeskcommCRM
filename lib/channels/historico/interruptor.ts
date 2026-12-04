/**
 * O INTERRUPTOR DA MÍDIA DO HISTÓRICO (decisão do dono do produto, PR #88).
 *
 * O app não mede o disco de quem guarda o arquivo (o `/app/.media` do WAHA e o Storage do Supabase
 * moram em outra máquina), então a proteção de disco é o TETO DIÁRIO de downloads
 * (`HISTORICO_MIDIA_MAX_POR_DIA`) mais esta chave MANUAL: o administrador da instalação desliga a
 * drenagem e o backfill pela tela `/admin/sistema`, sem redeploy, quando o disco aperta.
 *
 * É configuração da INSTALAÇÃO (`platform_settings.historico_midia_ligada`), nunca por organização,
 * e é lida do banco A CADA execução do cron: nada de memo, porque o ponto da chave é valer no
 * minuto seguinte ao clique. `null`/`true` = ligada (o comportamento de quem nunca abriu a tela);
 * `false` = desligada. Só o cron obedece: a importação manual da tela segue sujeita ao teto diário.
 *
 * Falhou ao ler? Fica DESLIGADA nesta execução (falha fechada): uma chave de segurança que, sem
 * conseguir ler, baixa mesmo assim não protege nada, e a próxima execução (um minuto depois) tenta
 * de novo.
 */
import type { SupabaseClient } from "@supabase/supabase-js";

import { logger } from "@/lib/logger";

export async function midiaDoHistoricoLigada(admin: SupabaseClient): Promise<boolean> {
  try {
    const { data, error } = await admin
      .from("platform_settings")
      .select("historico_midia_ligada")
      .eq("id", 1)
      .maybeSingle();
    if (error) throw new Error(error.message);
    return (
      (data as { historico_midia_ligada?: boolean | null } | null)?.historico_midia_ligada !== false
    );
  } catch (err) {
    logger.warn("[historico-midia] não consegui ler o interruptor; esta execução não baixa", {
      detail: err instanceof Error ? err.message : String(err),
    });
    return false;
  }
}

export interface MetricaDoDia {
  /** Chamadas de download reservadas hoje (dia em UTC), a instalação inteira. */
  baixadasHoje: number | null;
  /** Teto diário configurado; 0 = sem teto. */
  teto: number;
}

/** O que a tela mostra ao lado do interruptor: quanto do teto já foi gasto hoje. */
export async function lerMetricaDoDia(admin: SupabaseClient, teto: number): Promise<MetricaDoDia> {
  const hoje = new Date().toISOString().slice(0, 10);
  const { data, error } = await admin
    .from("historico_midia_orcamento")
    .select("chamadas")
    .eq("dia", hoje)
    .maybeSingle();
  if (error) return { baixadasHoje: null, teto };
  return { baixadasHoje: Number((data as { chamadas?: number } | null)?.chamadas ?? 0), teto };
}
