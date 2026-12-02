import type { SupabaseClient } from "@supabase/supabase-js";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { audit } from "@/lib/audit";
import { emitLeadActivity } from "@/lib/leads/activity-emitter";
import { classificaNegocioComoNaoComercial, reverteClassificacaoNaoComercial } from "./classificacao-comercial";

const atendimentoRpc = vi.hoisted(() => ({ rpc: vi.fn() }));
vi.mock("@/lib/supabase/admin", () => ({ createAdminClient: () => atendimentoRpc }));
vi.mock("@/lib/audit", () => ({ audit: vi.fn(async () => undefined) }));
vi.mock("@/lib/leads/activity-emitter", () => ({ emitLeadActivity: vi.fn() }));
vi.mock("@/lib/leads/activity-write-failure", () => ({ registraFalhaDeAtividade: vi.fn(async () => undefined) }));

const ORG = "22222222-2222-4222-8222-222222222222";
const LEAD = "33333333-3333-4333-8333-333333333333";
const ATOR = "11111111-1111-4111-8111-111111111111";
const aberto = (extra: Record<string, unknown> = {}) => ({
  id: LEAD, organization_id: ORG, contact_id: "44444444-4444-4444-8444-444444444444", status: "open",
  nao_comercial_em: null, nao_comercial_motivo: null, nao_comercial_por: null, nao_comercial_tipo: null, ...extra,
});
const entrada = (extra = {}) => ({ organizationId: ORG, leadId: LEAD, motivo: "Ajuda no aplicativo", actorUserId: ATOR, requestId: "req-atendimento", ...extra });

function clienteFalso(linha: Record<string, unknown> | null) {
  const filtros: Array<[string, unknown]> = [];
  const leitura = { select: () => leitura, eq: (coluna: string, valor: unknown) => { filtros.push([coluna, valor]); return leitura; }, maybeSingle: async () => ({ data: linha, error: null }) };
  return { cliente: { from: () => leitura } as unknown as SupabaseClient, filtros };
}

beforeEach(() => {
  atendimentoRpc.rpc.mockReset().mockImplementation(async (nome: string, params: Record<string, unknown>) => ({
    data: { lead: aberto(nome === "fn_crm_atendimento_restaurar" ? {} : { nao_comercial_em: "2026-12-02T12:00:00Z", nao_comercial_motivo: params.p_motivo, nao_comercial_tipo: params.p_tipo, nao_comercial_por: ATOR }), demanda: null, ja_estava: false }, error: null,
  }));
  vi.mocked(emitLeadActivity).mockReset().mockResolvedValue({ ok: true } as never);
  vi.mocked(audit).mockReset().mockResolvedValue(undefined);
});

describe("classificação alimenta CRM → Atendimentos atomicamente", () => {
  it("envia categoria e estado observado à RPC depois de provar a visibilidade do lead", async () => {
    const { cliente, filtros } = clienteFalso(aberto());
    const resultado = await classificaNegocioComoNaoComercial(cliente, entrada({ tipo: "suporte" }));
    expect(resultado.ok).toBe(true);
    expect(filtros).toContainEqual(["organization_id", ORG]);
    expect(filtros).toContainEqual(["id", LEAD]);
    expect(atendimentoRpc.rpc).toHaveBeenCalledWith("fn_crm_atendimento_classificar", {
      p_org: ORG, p_lead: LEAD, p_motivo: "Ajuda no aplicativo", p_tipo: "suporte", p_actor: ATOR, p_expected_status: "open",
    });
  });

  it("preserva chamadas legadas sem categoria, sem inventar sua intenção", async () => {
    const { cliente } = clienteFalso(aberto());
    await classificaNegocioComoNaoComercial(cliente, entrada({ motivo: "  golpe  " }));
    expect(atendimentoRpc.rpc).toHaveBeenCalledWith("fn_crm_atendimento_classificar", expect.objectContaining({ p_tipo: null, p_motivo: "golpe" }));
  });

  it("registra decisão apenas no negócio alvo e não põe motivo livre no audit", async () => {
    const { cliente } = clienteFalso(aberto());
    await classificaNegocioComoNaoComercial(cliente, entrada());
    expect(emitLeadActivity).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ leadId: LEAD, type: "demand_classified", payload: { desfecho: "nao_comercial", motivo: "Ajuda no aplicativo" } }));
    expect(audit).toHaveBeenCalledWith(expect.objectContaining({ action: "lead.non_commercial", resourceId: LEAD, metadata: { motivo_presente: true, motivo_caracteres: 19 } }));
  });

  it("não chama service role para um lead que a sessão não enxerga", async () => {
    const { cliente } = clienteFalso(null);
    expect(await classificaNegocioComoNaoComercial(cliente, entrada())).toMatchObject({ ok: false, httpStatus: 404 });
    expect(atendimentoRpc.rpc).not.toHaveBeenCalled();
  });

  it("recusa negócio encerrado e categoria fora das quatro aprovadas", async () => {
    const { cliente } = clienteFalso(aberto({ status: "lost" }));
    expect(await classificaNegocioComoNaoComercial(cliente, entrada())).toMatchObject({ ok: false, codigo: "negocio_encerrado", httpStatus: 409 });
    const abertoCliente = clienteFalso(aberto()).cliente;
    expect(await classificaNegocioComoNaoComercial(abertoCliente, entrada({ tipo: "indicacao" }))).toMatchObject({ ok: false, httpStatus: 422 });
    expect(atendimentoRpc.rpc).not.toHaveBeenCalled();
  });

  it("repetir uma decisão não chama RPC nem duplica atividade/auditoria", async () => {
    const { cliente } = clienteFalso(aberto({ nao_comercial_em: "2026-12-02T12:00:00Z", nao_comercial_motivo: "Ajuda no aplicativo" }));
    expect(await classificaNegocioComoNaoComercial(cliente, entrada())).toMatchObject({ ok: true, jaEstava: true });
    expect(atendimentoRpc.rpc).not.toHaveBeenCalled();
    expect(emitLeadActivity).not.toHaveBeenCalled();
    expect(audit).not.toHaveBeenCalled();
  });

  it("a disputa recusada pelo banco é conflito, nunca segunda atividade", async () => {
    atendimentoRpc.rpc.mockResolvedValueOnce({ data: null, error: { code: "PT409", message: "atendimento_stale" } });
    const { cliente } = clienteFalso(aberto());
    expect(await classificaNegocioComoNaoComercial(cliente, entrada())).toMatchObject({ ok: false, codigo: "classificacao_conflitante", httpStatus: 409 });
    expect(emitLeadActivity).not.toHaveBeenCalled();
  });

  it("motivo vazio falha antes de consultar o banco", async () => {
    const { cliente, filtros } = clienteFalso(aberto());
    expect(await classificaNegocioComoNaoComercial(cliente, entrada({ motivo: " " }))).toMatchObject({ ok: false, httpStatus: 422 });
    expect(filtros).toEqual([]);
    expect(atendimentoRpc.rpc).not.toHaveBeenCalled();
  });
});

describe("restaurar como comercial", () => {
  it("usa o carimbo exato observado e a RPC que encerra a demanda própria", async () => {
    const { cliente } = clienteFalso(aberto({ nao_comercial_em: "2026-12-02T12:00:00Z", nao_comercial_motivo: "Ajuda no aplicativo" }));
    expect(await reverteClassificacaoNaoComercial(cliente, entrada())).toMatchObject({ ok: true, jaEstava: false });
    expect(atendimentoRpc.rpc).toHaveBeenCalledWith("fn_crm_atendimento_restaurar", { p_org: ORG, p_lead: LEAD, p_actor: ATOR, p_expected_em: "2026-12-02T12:00:00Z" });
    expect(emitLeadActivity).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ leadId: LEAD, reason: "Voltou a ser comercial: Ajuda no aplicativo" }));
    expect(audit).toHaveBeenCalledWith(expect.objectContaining({ action: "lead.non_commercial_reverted" }));
  });

  it("não altera quem já é comercial", async () => {
    const { cliente } = clienteFalso(aberto());
    expect(await reverteClassificacaoNaoComercial(cliente, entrada())).toMatchObject({ ok: true, jaEstava: true });
    expect(atendimentoRpc.rpc).not.toHaveBeenCalled();
    expect(emitLeadActivity).not.toHaveBeenCalled();
  });
});
