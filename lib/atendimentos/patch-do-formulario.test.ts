import { describe, expect, it } from "vitest";

import { patchAtendimentoSchema } from "./contratos";
import { montarPatchDoFormulario } from "./patch-do-formulario";

const base = { revisao: 3, proximoPasso: "", proximoPassoEm: null, prazoEm: null };

describe("montarPatchDoFormulario — o que a ficha envia é o que a API aceita", () => {
  it("resolver com próximo passo vazio NÃO envia `null` (a API recusava com 422)", () => {
    const patch = montarPatchDoFormulario({ ...base, estado: "resolvida" });
    expect(patch).not.toHaveProperty("proximo_passo");
    expect(patchAtendimentoSchema.safeParse(patch).success).toBe(true);
  });

  it("salvar de novo um atendimento resolvido (campo vazio) continua válido", () => {
    const patch = montarPatchDoFormulario({ ...base, estado: "encerrada", revisao: 7 });
    expect(patch.estado).toBe("resolvida");
    expect(patch.expected_revision).toBe(7);
    expect(patchAtendimentoSchema.safeParse(patch).success).toBe(true);
  });

  it("etapa aberta com próximo passo escrito envia o texto aparado", () => {
    const patch = montarPatchDoFormulario({ ...base, estado: "em_atendimento", proximoPasso: "  Conferir acesso  " });
    expect(patch.proximo_passo).toBe("Conferir acesso");
    expect(patchAtendimentoSchema.safeParse(patch).success).toBe(true);
  });

  it("etapa aberta com próximo passo vazio também omite o campo (a RPC mantém o atual)", () => {
    const patch = montarPatchDoFormulario({ ...base, estado: "aberta" });
    expect(patch).not.toHaveProperty("proximo_passo");
    expect(patchAtendimentoSchema.safeParse(patch).success).toBe(true);
  });

  it("resolvida descarta o texto antigo do próximo passo (a RPC zera o campo ao resolver)", () => {
    const patch = montarPatchDoFormulario({ ...base, estado: "resolvida", proximoPasso: "Ligar amanhã" });
    expect(patch).not.toHaveProperty("proximo_passo");
  });

  it("retorno e prazo vazios seguem como null (o schema os aceita nulos)", () => {
    const patch = montarPatchDoFormulario({ ...base, estado: "aberta", proximoPassoEm: null, prazoEm: null });
    expect(patch.proximo_passo_em).toBeNull();
    expect(patch.prazo_em).toBeNull();
    expect(patchAtendimentoSchema.safeParse(patch).success).toBe(true);
  });
});
