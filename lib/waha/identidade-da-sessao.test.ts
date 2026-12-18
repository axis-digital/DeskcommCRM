import type { SupabaseClient } from "@supabase/supabase-js";
import { beforeEach, describe, expect, it, vi } from "vitest";

const { audit, sincronizarGrupos } = vi.hoisted(() => ({
  audit: vi.fn(async () => undefined),
  sincronizarGrupos: vi.fn(async () => "sincronizado"),
}));
vi.mock("@/lib/audit", () => ({ audit }));
vi.mock("@/lib/grupos/sincronizar-filtro", () => ({
  sincronizarRecebimentoDeGrupos: sincronizarGrupos,
}));

import {
  confirmarIdentidadeDaSessao,
  prepararSessaoDoEvento,
  ErroDeIdentidadeDoCanal,
  mensagemDaIdentidade,
} from "./identidade-da-sessao";

const ORG = "a0000000-0000-4000-8000-000000000001";
const NOVA = "b0000000-0000-4000-8000-000000000001";
const ANTIGA = "b0000000-0000-4000-8000-000000000002";
const linha = (extra: Record<string, unknown> = {}) => ({
  id: NOVA,
  organization_id: ORG,
  provider: "waha",
  waha_session_name: "transporte_novo",
  phone_number: "5511999999999",
  display_name: "Vendas",
  status: "WORKING",
  archived_at: null,
  metadata: {},
  updated_at: "2026-12-04T20:00:00Z",
  is_warmup_complete: true,
  warmup_started_at: null,
  ...extra,
});

function banco(
  rows: ReturnType<typeof linha>[],
  canonical = NOVA,
  error: unknown = null,
  escritaConfirmada = true,
) {
  const escritas: unknown[] = [];
  const rpc = vi.fn(async () => ({ data: error ? null : canonical, error }));
  const from = vi.fn(() => {
    let id: string | null = null;
    let org: string | null = null;
    let update: Record<string, unknown> | null = null;
    const q = {
      select: () => q,
      eq: (col: string, value: string) => {
        if (col === "id") id = value;
        if (col === "organization_id") org = value;
        return q;
      },
      is: () => q,
      update: (patch: Record<string, unknown>) => {
        update = patch;
        escritas.push(patch);
        return q;
      },
      maybeSingle: async () => ({
        data: update
          ? escritaConfirmada
            ? { id }
            : null
          : (rows.find((r) => r.id === id && r.organization_id === org) ?? null),
        error: null,
      }),
    };
    return q;
  });
  return { admin: { from, rpc } as unknown as SupabaseClient, rpc, escritas };
}
const transporte = () => ({
  convergirConfigDaSessao: vi.fn(async () => true),
  definirRecebimentoDeGrupos: vi.fn(async () => true),
  getVerifiedSession: vi.fn(async () => ({
    name: "transporte_novo",
    status: "WORKING",
    me: { id: "5511999999999@c.us" },
  })),
});
beforeEach(() => vi.clearAllMocks());

describe("identidade canônica antes da ingestão", () => {
  it("perda da confirmação CAS mantém a configuração pendente para retentar", async () => {
    const original = linha({
      id: ANTIGA,
      metadata: { identidade_config_pendente: true, guardar_historico: true },
    });
    const db = banco([original], ANTIGA, null, false);
    await expect(
      confirmarIdentidadeDaSessao(db.admin, {
        organizationId: ORG,
        sessionId: NOVA,
        transporte: transporte(),
      }),
    ).rejects.toMatchObject({ code: "connection_configuration_pending" });
    expect(original.metadata).toMatchObject({ identidade_config_pendente: true });
    expect(audit).not.toHaveBeenCalled();
  });

  it("linha de outro tenant não pode ser devolvida nem configurar o transporte", async () => {
    const db = banco([linha({ organization_id: "outro-tenant" })]);
    const waha = transporte();
    await expect(
      confirmarIdentidadeDaSessao(db.admin, {
        organizationId: ORG,
        sessionId: NOVA,
        transporte: waha,
      }),
    ).rejects.toMatchObject({ code: "connection_identity_pending" });
    expect(waha.convergirConfigDaSessao).not.toHaveBeenCalled();
  });

  it("sem confirmação dos grupos a recuperação continua pendente", async () => {
    const db = banco([linha({ metadata: { identidade_config_pendente: true } })]);
    sincronizarGrupos.mockResolvedValueOnce("nao_confirmado");
    await expect(
      confirmarIdentidadeDaSessao(db.admin, {
        organizationId: ORG,
        sessionId: NOVA,
        transporte: transporte(),
      }),
    ).rejects.toMatchObject({ code: "connection_configuration_pending" });
    expect(db.escritas).toHaveLength(0);
  });

  it("me do envelope autenticado confirma o aparelho sem uma segunda consulta remota", async () => {
    const db = banco([linha()]);
    const waha = transporte();
    const r = await prepararSessaoDoEvento(
      db.admin,
      { id: NOVA, organization_id: ORG, waha_session_name: "transporte_novo" },
      { event: "message.any", me: { id: "5511999999999@c.us" } },
      waha,
    );
    expect(r.id).toBe(NOVA);
    expect(waha.getVerifiedSession).not.toHaveBeenCalled();
    expect(db.rpc).toHaveBeenLastCalledWith(
      "fn_confirmar_identidade_canal",
      expect.objectContaining({ p_numero: "5511999999999" }),
    );
  });

  it("aparelho indisponível pede nova tentativa sem consolidar o número", async () => {
    const db = banco([linha({ phone_number: null })]);
    const waha = transporte();
    waha.getVerifiedSession.mockRejectedValueOnce(new Error("erro remoto privado"));
    await expect(
      prepararSessaoDoEvento(
        db.admin,
        { id: NOVA, organization_id: ORG },
        { event: "message.any" },
        waha,
      ),
    ).rejects.toMatchObject({
      code: "connection_identity_pending",
      message: "connection_identity_pending",
    });
    expect(db.rpc).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["channel_number_changed", /outro número/],
    ["channel_history_conflict", /mais de um vínculo/],
    ["channel_session_archived", /removida ou substituída/],
    ["channel_session_replaced", /removida ou substituída/],
    ["connection_configuration_pending", /configurações/],
    ["erro SQL privado", /atendimentos foram preservados/],
  ])("%s apresenta um próximo passo sem expor erro interno", (code, texto) => {
    expect(mensagemDaIdentidade(code as string)).toMatch(texto as RegExp);
    expect(mensagemDaIdentidade(code as string)).not.toContain(code);
  });

  it("retorna a linha histórica e reaplica opções e grupos antes de liberar", async () => {
    const db = banco(
      [
        linha({
          id: ANTIGA,
          metadata: {
            guardar_historico: true,
            identidade_config_pendente: true,
            ai_gate_mode: "live",
          },
        }),
      ],
      ANTIGA,
    );
    const waha = transporte();
    const r = await confirmarIdentidadeDaSessao(db.admin, {
      organizationId: ORG,
      sessionId: NOVA,
      numero: "5511999999999",
      transporte: waha,
    });
    expect(r.sessao.id).toBe(ANTIGA);
    expect(r.restaurou).toBe(true);
    expect(waha.convergirConfigDaSessao).toHaveBeenCalledWith("transporte_novo", {
      guardarHistorico: true,
    });
    expect(sincronizarGrupos).toHaveBeenCalledWith(
      db.admin,
      expect.any(Function),
      expect.objectContaining({ channelSessionId: ANTIGA }),
    );
    expect(db.escritas).toEqual([{ metadata: { guardar_historico: true, ai_gate_mode: "live" } }]);
    expect(audit).toHaveBeenCalledWith(
      expect.objectContaining({ action: "channel.reactivated", resourceId: ANTIGA }),
    );
  });

  it("erro da RPC impede consolidar uma identidade concorrente", async () => {
    const db = banco([], NOVA, { code: "57014", message: "timeout" });
    await expect(
      confirmarIdentidadeDaSessao(db.admin, {
        organizationId: ORG,
        sessionId: NOVA,
        numero: "5511999999999",
      }),
    ).rejects.toMatchObject({ code: "connection_identity_pending", status: 503 });
    expect(db.escritas).toHaveLength(0);
  });

  it.each(["channel_number_changed", "channel_history_conflict", "channel_session_archived"])(
    "erro %s tem resposta nomeada e não vaza erro SQL",
    async (code) => {
      const db = banco([], NOVA, { code: "P0001", message: `${code}: private details` });
      await expect(
        confirmarIdentidadeDaSessao(db.admin, { organizationId: ORG, sessionId: NOVA }),
      ).rejects.toMatchObject({ code, status: 409, message: code });
    },
  );

  it("configuração remota não confirmada mantém restauração pendente", async () => {
    const db = banco(
      [linha({ id: ANTIGA, metadata: { identidade_config_pendente: true } })],
      ANTIGA,
    );
    const waha = transporte();
    waha.convergirConfigDaSessao.mockResolvedValue(false);
    await expect(
      confirmarIdentidadeDaSessao(db.admin, {
        organizationId: ORG,
        sessionId: NOVA,
        transporte: waha,
      }),
    ).rejects.toBeInstanceOf(ErroDeIdentidadeDoCanal);
    expect(db.escritas).toHaveLength(0);
  });

  it("evento de geração técnica antiga não entra na sessão restaurada", async () => {
    const db = banco([linha({ id: ANTIGA, waha_session_name: "outra_geracao" })], ANTIGA);
    await expect(
      prepararSessaoDoEvento(
        db.admin,
        { id: NOVA, organization_id: ORG, waha_session_name: "transporte_novo" },
        { event: "message.any" },
        transporte(),
      ),
    ).rejects.toMatchObject({ code: "channel_session_replaced" });
  });

  it("mensagem antes do polling confirma o aparelho e adota antes de despachar", async () => {
    const db = banco([linha({ phone_number: null }), linha({ id: ANTIGA })]);
    db.rpc
      .mockResolvedValueOnce({ data: NOVA, error: null })
      .mockResolvedValueOnce({ data: ANTIGA, error: null });
    const waha = transporte();
    const r = await prepararSessaoDoEvento(
      db.admin,
      { id: NOVA, organization_id: ORG, waha_session_name: "transporte_novo" },
      { event: "message.any" },
      waha,
    );
    expect(waha.getVerifiedSession).toHaveBeenCalledWith("transporte_novo");
    expect(db.rpc).toHaveBeenLastCalledWith(
      "fn_confirmar_identidade_canal",
      expect.objectContaining({ p_numero: "5511999999999" }),
    );
    expect(r.id).toBe(ANTIGA);
  });

  it("WORKING confirma o número mesmo se já havia outro gravado", async () => {
    const db = banco([linha()]);
    const waha = transporte();
    await prepararSessaoDoEvento(
      db.admin,
      { id: NOVA, organization_id: ORG, waha_session_name: "transporte_novo" },
      { event: "session.status", payload: { status: "WORKING" } },
      waha,
    );
    expect(waha.getVerifiedSession).toHaveBeenCalledOnce();
    expect(db.rpc).toHaveBeenCalledTimes(2);
  });

  it("replay com nome antigo no envelope não muda o canal recuperado", async () => {
    const db = banco([linha()]);
    await expect(
      prepararSessaoDoEvento(
        db.admin,
        { id: NOVA, organization_id: ORG, waha_session_name: "transporte_novo" },
        { session: "transporte_antigo", event: "session.status", payload: { status: "STOPPED" } },
        transporte(),
      ),
    ).rejects.toMatchObject({ code: "channel_session_replaced" });
  });

  it("replay da lápide usa o transporte do envelope e recupera a mensagem pendente", async () => {
    const db = banco([linha({ id: ANTIGA })], ANTIGA);
    const waha = transporte();
    const r = await prepararSessaoDoEvento(
      db.admin,
      { id: NOVA, organization_id: ORG, waha_session_name: "adotada_nome_descartavel" },
      { session: "transporte_novo", event: "message.any" },
      waha,
    );
    expect(r.id).toBe(ANTIGA);
    expect(waha.getVerifiedSession).toHaveBeenCalledWith("transporte_novo");
  });

  it("nome do cache antigo continua recusado quando a linha não é alias", async () => {
    const db = banco([linha()]);
    await expect(
      prepararSessaoDoEvento(
        db.admin,
        { id: NOVA, organization_id: ORG, waha_session_name: "transporte_antigo" },
        { session: "transporte_novo", event: "message.any" },
        transporte(),
      ),
    ).rejects.toMatchObject({ code: "channel_session_replaced" });
  });

  it("mensagem de outro aparelho antes de WORKING é conferida antes de entrar", async () => {
    const db = banco([linha({ status: "SCAN_QR_CODE" })]);
    const waha = transporte();
    waha.getVerifiedSession.mockResolvedValue({
      name: "transporte_novo",
      status: "WORKING",
      me: { id: "5511888888888@c.us" },
    });
    db.rpc.mockResolvedValueOnce({ data: NOVA, error: null }).mockResolvedValueOnce({
      data: null,
      error: { code: "P0001", message: "channel_number_changed" },
    } as never);
    await expect(
      prepararSessaoDoEvento(
        db.admin,
        { id: NOVA, organization_id: ORG, waha_session_name: "transporte_novo" },
        { event: "message.any" },
        waha,
      ),
    ).rejects.toMatchObject({ code: "channel_number_changed" });
  });

  it("evento de geração anterior com mesmo nome técnico não é reaplicado", async () => {
    const db = banco([linha({ metadata: { transporte_geracao_em: "2026-12-04T20:00:00Z" } })]);
    await expect(
      prepararSessaoDoEvento(
        db.admin,
        { id: NOVA, organization_id: ORG, waha_session_name: "transporte_novo" },
        {
          session: "transporte_novo",
          timestamp: Date.parse("2026-12-03T19:00:00Z"),
          event: "session.status",
          payload: { status: "STOPPED" },
        },
        transporte(),
      ),
    ).rejects.toMatchObject({ code: "channel_session_replaced" });
  });
});
