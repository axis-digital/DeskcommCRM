import type { EstadoAtendimento, PatchAtendimento } from "./contratos";

export interface EntradaDoFormularioDeAtendimento {
  /** `revision` da demanda que a ficha mostrou (0 quando ainda não há demanda). */
  revisao: number;
  /** A demanda encerrada chega como `encerrada`; para a API isso é `resolvida`. */
  estado: EstadoAtendimento | "encerrada";
  proximoPasso: string;
  /** ISO-8601 com offset, ou `null` quando o campo está vazio. */
  proximoPassoEm: string | null;
  prazoEm: string | null;
}

/**
 * O corpo do PATCH que a ficha envia — e só o que `patchAtendimentoSchema` aceita.
 *
 * `proximo_passo` é string OU ausente, nunca `null`: o formulário mandava `null` quando o
 * campo estava vazio, e a API respondia 422 ao resolver (a RPC já zera o passo ao resolver)
 * e a cada novo salvamento de um atendimento resolvido. Vazio significa "não alterar":
 * a RPC mantém o passo atual (ou usa o padrão). `encerrada` não existe no enum da API.
 */
export function montarPatchDoFormulario(entrada: EntradaDoFormularioDeAtendimento): PatchAtendimento {
  const estado: EstadoAtendimento = entrada.estado === "encerrada" ? "resolvida" : entrada.estado;
  const passo = entrada.proximoPasso.trim();
  return {
    expected_revision: entrada.revisao,
    estado,
    ...(estado !== "resolvida" && passo ? { proximo_passo: passo } : {}),
    proximo_passo_em: entrada.proximoPassoEm,
    prazo_em: entrada.prazoEm,
  };
}
