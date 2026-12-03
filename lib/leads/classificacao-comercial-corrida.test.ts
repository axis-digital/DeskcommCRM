/**
 * #4191, item 4 — A CORRIDA entre a leitura e a escrita da classificação.
 *
 * O defeito original: o UPDATE de classificar só exigia `nao_comercial_em is null`, então um
 * negócio fechado entre a leitura e a escrita era classificado assim mesmo, e uma reversão
 * atrasada apagava uma classificação MAIS NOVA.
 *
 * ─── Onde o compare-and-set mora hoje ───────────────────────────────────────
 *
 * Desde a migration 9908 a escrita é a RPC `fn_crm_atendimento_classificar/restaurar`, que trava
 * a linha (`for update`) e compara o status / o carimbo ESPERADO dentro da transação. A prova de
 * que o banco recusa a disputa está em `tests/invariants/crm-atendimentos.test.ts` (e a de
 * idempotência da reversão, no mesmo arquivo). Este arquivo prova o que sobrou do lado do
 * TypeScript, e é só isto:
 *
 *  - a RPC recebe o status e o carimbo EXATOS que a leitura viu (sem eles não há CAS);
 *  - a disputa perdida (PT409) vira 409 `classificacao_conflitante`, sem atividade e sem audit —
 *    nunca "deu certo" e nunca uma segunda linha na timeline;
 *  - negócio encerrado é recusado ANTES de chamar o service role.
 */
import type { SupabaseClient } from "@supabase/supabase-js";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { audit } from "@/lib/audit";
import { emitLeadActivity } from "@/lib/leads/activity-emitter";
import {
  classificaNegocioComoNaoComercial,
  reverteClassificacaoNaoComercial,
} from "./classificacao-comercial";

const admin = vi.hoisted(() => ({ rpc: vi.fn() }));
vi.mock("@/lib/supabase/admin", () => ({ createAdminClient: () => admin }));
vi.mock("@/lib/audit", () => ({ audit: vi.fn(async () => undefined) }));
vi.mock("@/lib/leads/activity-emitter", () => ({ emitLeadActivity: vi.fn() }));
vi.mock("@/lib/leads/activity-write-failure", () => ({
  registraFalhaDeAtividade: vi.fn(async () => undefined),
}));

const ORG = "22222222-2222-4222-8222-222222222222";
const LEAD = "33333333-3333-4333-8333-333333333333";
const ATOR = "11111111-1111-4111-8111-111111111111";
const T1 = "2026-11-18T10:00:00.000Z";

const linha = (extra: Record<string, unknown> = {}) => ({
  id: LEAD, organization_id: ORG, contact_id: null, status: "open",
  nao_comercial_em: null, nao_comercial_motivo: null, nao_comercial_por: null, nao_comercial_tipo: null,
  ...extra,
});
const sessao = (l: Record<string, unknown>) => {
  const q = { select: () => q, eq: () => q, maybeSingle: async () => ({ data: l, error: null }) };
  return { from: () => q } as unknown as SupabaseClient;
};
const entrada = { organizationId: ORG, leadId: LEAD, motivo: "Golpe", actorUserId: ATOR, requestId: "req" };
const conflito = { data: null, error: { code: "PT409", message: "atendimento_stale" } };

beforeEach(() => {
  admin.rpc.mockReset().mockResolvedValue({ data: { lead: linha(), demanda: null, ja_estava: false }, error: null });
  vi.mocked(audit).mockClear();
  vi.mocked(emitLeadActivity).mockReset().mockResolvedValue({ ok: true } as never);
});

describe("#4191 item 4 — classificar é compare-and-set (na RPC)", () => {
  it("⭐ envia à RPC o status que a leitura viu", async () => {
    await classificaNegocioComoNaoComercial(sessao(linha({ status: "open" })), entrada);
    expect(admin.rpc).toHaveBeenCalledWith(
      "fn_crm_atendimento_classificar",
      expect.objectContaining({ p_org: ORG, p_lead: LEAD, p_expected_status: "open" }),
    );
  });

  it("não classifica negócio fechado: recusa antes do service role", async () => {
    const r = await classificaNegocioComoNaoComercial(sessao(linha({ status: "won" })), entrada);
    expect(r).toMatchObject({ ok: false, codigo: "negocio_encerrado", httpStatus: 409 });
    expect(admin.rpc).not.toHaveBeenCalled();
  });

  it("a corrida perdida no banco é 409 e não deixa rastro", async () => {
    admin.rpc.mockResolvedValueOnce(conflito);
    const r = await classificaNegocioComoNaoComercial(sessao(linha()), entrada);
    expect(r).toMatchObject({ ok: false, codigo: "classificacao_conflitante", httpStatus: 409 });
    expect(emitLeadActivity).not.toHaveBeenCalled();
    expect(audit).not.toHaveBeenCalled();
  });
});

describe("#4191 item 4 — reverter é compare-and-set (na RPC)", () => {
  const classificado = () => linha({ nao_comercial_em: T1, nao_comercial_motivo: "Golpe" });

  it("⭐ envia à RPC o carimbo EXATO que a leitura viu", async () => {
    await reverteClassificacaoNaoComercial(sessao(classificado()), entrada);
    expect(admin.rpc).toHaveBeenCalledWith(
      "fn_crm_atendimento_restaurar",
      expect.objectContaining({ p_expected_em: T1 }),
    );
  });

  it("não apaga classificação mais nova: a recusa do banco é 409 e não deixa rastro", async () => {
    admin.rpc.mockResolvedValueOnce(conflito);
    const r = await reverteClassificacaoNaoComercial(sessao(classificado()), entrada);
    expect(r).toMatchObject({ ok: false, codigo: "classificacao_conflitante", httpStatus: 409 });
    expect(emitLeadActivity).not.toHaveBeenCalled();
    expect(audit).not.toHaveBeenCalled();
  });
});
