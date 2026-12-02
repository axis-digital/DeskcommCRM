/**
 * O mesmo recorte comercial nas consultas que contam negócios. A classificação
 * é filtrada no banco, antes da paginação e da contagem, não no lote recebido.
 */
export const FILTRO_COMERCIAL = ["nao_comercial_em", null] as const;

/** Atividades com vínculo obrigatório ao negócio que ainda é comercial. */
export const FILTRO_ATIVIDADE_COMERCIAL = ["crm_leads.nao_comercial_em", null] as const;
