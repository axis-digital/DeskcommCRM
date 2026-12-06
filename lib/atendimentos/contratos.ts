import { z } from "zod";

import type { Lead } from "@/lib/types/leads";

/** Categoria da demanda; indicação continua sendo origem de captação. */
export const TIPOS_ATENDIMENTO = ["informacao_geral", "suporte", "financeiro", "outros"] as const;
export type TipoAtendimento = (typeof TIPOS_ATENDIMENTO)[number];
export const ROTULOS_TIPO_ATENDIMENTO: Record<TipoAtendimento, string> = {
  informacao_geral: "Informação geral",
  suporte: "Suporte",
  financeiro: "Financeiro",
  outros: "Outros",
};

export const ESTADOS_ATENDIMENTO = ["aberta", "em_atendimento", "aguardando_cliente", "resolvida"] as const;
export type EstadoAtendimento = (typeof ESTADOS_ATENDIMENTO)[number];
export const ROTULOS_ESTADO_ATENDIMENTO: Record<EstadoAtendimento, string> = {
  aberta: "Novo",
  em_atendimento: "Em atendimento",
  aguardando_cliente: "Aguardando retorno",
  resolvida: "Resolvido",
};
export const ORIGEM_ATENDIMENTO_CRM = "crm_nao_comercial";

export interface DemandaAtendimento {
  id: string;
  lead_id: string;
  estado: EstadoAtendimento | "encerrada";
  revision: number;
  proximo_passo: string | null;
  proximo_passo_em: string | null;
  prazo_em: string | null;
  aberta_em: string;
  fechada_em: string | null;
  desfecho: string | null;
  dono_kind: "ia" | "humano";
  dono_user_id: string | null;
}

export interface Atendimento {
  lead: Lead;
  /** Legado sem contato não ganha demanda fictícia: permanece visível. */
  demanda: DemandaAtendimento | null;
}

export interface QuadroAtendimentos {
  atendimentos: Atendimento[];
  truncado: boolean;
}

export const patchAtendimentoSchema = z.object({
  /** Zero provisiona uma demanda de legado após vincular seu contato. */
  expected_revision: z.number().int().nonnegative(),
  estado: z.enum(ESTADOS_ATENDIMENTO).optional(),
  proximo_passo: z.string().trim().min(3).max(500).optional(),
  proximo_passo_em: z.string().datetime({ offset: true }).nullable().optional(),
  prazo_em: z.string().datetime({ offset: true }).nullable().optional(),
}).strict().refine((p) => Object.keys(p).some((k) => k !== "expected_revision"), {
  message: "Informe uma alteração para o atendimento.",
});
export type PatchAtendimento = z.infer<typeof patchAtendimentoSchema>;

export function tipoDoAtendimento(lead: Pick<Lead, "nao_comercial_tipo">): TipoAtendimento {
  return lead.nao_comercial_tipo ?? "outros";
}

/** Opt-out/encerramento ficam na coluna terminal, com seu desfecho preservado. */
export function estadoDoAtendimento(demanda: DemandaAtendimento | null): EstadoAtendimento {
  if (!demanda) return "aberta";
  return demanda.estado === "encerrada" ? "resolvida" : demanda.estado;
}
