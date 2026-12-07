import type { SupabaseClient } from "@supabase/supabase-js";
import { describe, expect, it, vi } from "vitest";

vi.mock("@/lib/audit", () => ({ audit: vi.fn(async () => {}) }));

import {
  finalizarPassagemDoPareamento,
  prepararPareamentosAguardando,
  registrarHistoricoDoPareamento,
} from "./pareamento";

const sessao = { id: "canal", organization_id: "org" };
function db(data: unknown = true, error: unknown = null) {
  const rpc = vi.fn().mockResolvedValue({ data, error });
  return { admin: { rpc } as unknown as SupabaseClient, rpc };
}

describe("o histórico do pareamento usa estado durável", () => {
  it("registra o QR no banco e devolve só depois da confirmação", async () => {
    const f = db(false);
    await expect(
      registrarHistoricoDoPareamento(f.admin, sessao, "SCAN_QR_CODE", 365),
    ).resolves.toBe(false);
    expect(f.rpc).toHaveBeenCalledWith("fn_agendar_historico_do_pareamento", {
      p_org: "org",
      p_sessao: "canal",
      p_status: "SCAN_QR_CODE",
      p_dias: 365,
    });
  });

  it("WORKING consulta o marcador persistido, inclusive em outro processo", async () => {
    const f = db(true);
    await expect(registrarHistoricoDoPareamento(f.admin, sessao, "WORKING", 90)).resolves.toBe(
      true,
    );
    expect(f.rpc).toHaveBeenCalledOnce();
    expect(f.rpc.mock.calls[0]?.[1]).toMatchObject({ p_status: "WORKING", p_dias: 90 });
  });

  it("feature desligada e eventos alheios não disparam nem criam timers", async () => {
    const f = db();
    await expect(registrarHistoricoDoPareamento(f.admin, sessao, "WORKING", 0)).resolves.toBe(
      false,
    );
    await expect(registrarHistoricoDoPareamento(f.admin, sessao, "STARTING", 365)).resolves.toBe(
      false,
    );
    expect(f.rpc).not.toHaveBeenCalled();
  });

  it("erro de enfileiramento pede reentrega em vez de declarar sucesso", async () => {
    const f = db(null, { code: "08006", message: "indisponivel" });
    await expect(
      registrarHistoricoDoPareamento(f.admin, sessao, "WORKING", 365),
    ).rejects.toMatchObject({
      name: "FalhaTransitoriaDeIngestao",
      etapa: "historico_pareamento",
    });
  });

  it("promove só os trabalhos da organização que o cron está drenando", async () => {
    const f = db(2);
    await expect(prepararPareamentosAguardando(f.admin, "org")).resolves.toBe(2);
    expect(f.rpc).toHaveBeenCalledWith("fn_preparar_historico_do_pareamento", { p_org: "org" });
  });

  it("passagem parcial não é reiniciada e cancelamento não é retomado", async () => {
    const f = db("cancelada");
    await expect(finalizarPassagemDoPareamento(f.admin, "org", "job", "rodando")).resolves.toBe(
      "rodando",
    );
    expect(f.rpc).not.toHaveBeenCalled();
    await expect(finalizarPassagemDoPareamento(f.admin, "org", "job", "concluida")).resolves.toBe(
      "cancelada",
    );
    expect(f.rpc).toHaveBeenCalledWith("fn_finalizar_passagem_do_pareamento", {
      p_org: "org",
      p_importacao: "job",
    });
  });

  it("resposta sem confirmação não declara que importou", async () => {
    const f = db({ sucesso: true });
    await expect(registrarHistoricoDoPareamento(f.admin, sessao, "WORKING", 90)).resolves.toBe(
      false,
    );
  });

  it("rede interrompida ao gravar o pareamento também pede nova tentativa", async () => {
    const f = db();
    f.rpc.mockRejectedValue(new Error("fetch failed"));
    await expect(
      registrarHistoricoDoPareamento(f.admin, sessao, "WORKING", 90),
    ).rejects.toMatchObject({ name: "FalhaTransitoriaDeIngestao" });
  });

  it("falhas de promoção e finalização chegam ao cron", async () => {
    const f = db(null, { code: "08006" });
    await expect(prepararPareamentosAguardando(f.admin, "org")).rejects.toThrow("08006");
    await expect(finalizarPassagemDoPareamento(f.admin, "org", "job", "erro")).rejects.toThrow(
      "08006",
    );
  });

  it("respostas inválidas não escondem estado desconhecido", async () => {
    const f = db(null);
    await expect(prepararPareamentosAguardando(f.admin, "org")).resolves.toBe(0);
    await expect(finalizarPassagemDoPareamento(f.admin, "org", "job", "erro")).rejects.toThrow(
      "resposta_invalida",
    );
  });
});
