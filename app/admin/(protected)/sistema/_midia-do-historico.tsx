"use client";

import { useState, useTransition } from "react";

import { updateMidiaDoHistorico } from "@/app/actions/settings/updateMidiaDoHistorico";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Label } from "@/components/ui/label";
import { Switch } from "@/components/ui/switch";
import { useT } from "@/hooks/i18n/useT";
import {
  MENSAGEM_DA_RECUSA_DE_ESCRITA,
  ehRecusaDeEscrita,
} from "@/lib/auth/recusa-de-escrita-de-admin";

export interface MidiaDoHistoricoNaTela {
  /** `false` só quando o administrador desligou; a instalação que nunca opinou aparece ligada. */
  ligada: boolean;
  /** Downloads de hoje (dia em UTC); `null` = a leitura falhou, e a tela não inventa zero. */
  baixadasHoje: number | null;
  /** Teto diário; 0 = sem teto. */
  teto: number;
}

/**
 * O freio manual de disco da mídia do histórico (decisão do dono do produto): salva na hora, como os
 * interruptores vizinhos, e a volta explícita no erro evita a tela dizer "desligado" com o cron
 * ainda baixando. A métrica ao lado é o teto diário, a outra metade da proteção de disco.
 */
export function FormularioDaMidiaDoHistorico({ inicial }: { inicial: MidiaDoHistoricoNaTela }) {
  const t = useT();
  const [ligada, setLigada] = useState(inicial.ligada);
  const [erro, setErro] = useState<string | null>(null);
  const [pendente, startTransition] = useTransition();

  function trocar(valor: boolean) {
    const anterior = ligada;
    setErro(null);
    setLigada(valor);
    startTransition(async () => {
      const r = await updateMidiaDoHistorico({ ligada: valor });
      if (!r.ok) {
        setLigada(anterior);
        setErro(
          t(
            ehRecusaDeEscrita(r.error)
              ? MENSAGEM_DA_RECUSA_DE_ESCRITA[r.error]
              : "Não deu para salvar. Tente de novo em instantes.",
          ),
        );
      }
    });
  }

  const gastas = inicial.baixadasHoje === null ? "?" : String(inicial.baixadasHoje);
  const metrica =
    inicial.teto > 0
      ? t("Hoje: {baixadas} de {teto} downloads do teto diário.")
          .replace("{baixadas}", gastas)
          .replace("{teto}", String(inicial.teto))
      : t("Hoje: {baixadas} downloads (sem teto diário).").replace("{baixadas}", gastas);

  return (
    <Card>
      <CardHeader>
        <CardTitle>{t("Mídia das conversas antigas importadas")}</CardTitle>
        <CardDescription>
          {t(
            "Áudios e imagens do histórico importado são baixados em segundo plano. O sistema não mede o espaço em disco do servidor de mensagens nem do armazenamento: a proteção é o teto diário de downloads e este interruptor. Desligado, nada novo é baixado nem marcado, para todas as empresas daqui, na próxima execução.",
          )}
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-2">
        <div className="flex items-start justify-between gap-4 rounded-lg border p-4">
          <div className="space-y-1">
            <Label htmlFor="midia-do-historico" className="text-base">
              {t("Baixar áudios e imagens do histórico")}
            </Label>
            <p className="text-sm text-muted-foreground" data-testid="midia-do-historico-metrica">
              {metrica}
            </p>
          </div>
          <Switch
            id="midia-do-historico"
            checked={ligada}
            onCheckedChange={trocar}
            disabled={pendente}
            aria-label={t("Baixar áudios e imagens do histórico")}
          />
        </div>
        {erro && (
          <p role="alert" className="text-sm text-destructive">
            {erro}
          </p>
        )}
      </CardContent>
    </Card>
  );
}
