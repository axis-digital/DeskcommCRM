import { describe, expect, it } from "vitest";
import { ESTADOS_ATENDIMENTO, TIPOS_ATENDIMENTO, patchAtendimentoSchema, tipoDoAtendimento, estadoDoAtendimento, type DemandaAtendimento } from "./contratos";

describe("a demanda não comercial preserva intenção e ciclo próprios", () => {
  it("conhece apenas os quatro motivos aprovados e preserva legado como Outros", () => {
    expect(TIPOS_ATENDIMENTO).toEqual(["informacao_geral", "suporte", "financeiro", "outros"]);
    expect(tipoDoAtendimento({ nao_comercial_tipo: null })).toBe("outros");
    expect(tipoDoAtendimento({ nao_comercial_tipo: "financeiro" })).toBe("financeiro");
  });
  it("representa encerramento por opt-out na coluna terminal sem apagar desfecho", () => {
    const demanda = { estado: "encerrada", desfecho: "encerrada_pelo_cliente" } as DemandaAtendimento;
    expect(estadoDoAtendimento(demanda)).toBe("resolvida");
    expect(demanda.desfecho).toBe("encerrada_pelo_cliente");
    expect(estadoDoAtendimento(null)).toBe("aberta");
    expect(ESTADOS_ATENDIMENTO).toHaveLength(4);
  });
  it("exige revisão e alteração, valida datas absolutas e permite provisionar revisão zero", () => {
    expect(patchAtendimentoSchema.safeParse({ expected_revision: 0, estado: "em_atendimento" }).success).toBe(true);
    for (const body of [ { estado: "resolvida" }, { expected_revision: 1 }, { expected_revision: -1, estado: "aberta" }, { expected_revision: 1, estado: "won" }, { expected_revision: 1, proximo_passo_em: "amanhã" }, { expected_revision: 1, proximo_passo: " " } ]) {
      expect(patchAtendimentoSchema.safeParse(body).success).toBe(false);
    }
  });
});
