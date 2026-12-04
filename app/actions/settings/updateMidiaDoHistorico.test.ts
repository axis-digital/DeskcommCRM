/**
 * O interruptor da mídia do histórico (decisão do dono do produto sobre o disco): quem administra a
 * INSTALAÇÃO liga e desliga, e cada troca vira uma linha em `api_audit_log` com o valor anterior.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const deps = vi.hoisted(() => ({
  audit: vi.fn(),
  escrita: vi.fn(),
  revalidar: vi.fn(),
  semear: vi.fn(),
  leitura: vi.fn(),
  update: vi.fn(),
  eq: vi.fn(),
}));

vi.mock("@/lib/auth/requirePlatformAdmin", () => ({
  requirePlatformAdminEscrita: () => deps.escrita(),
}));
vi.mock("next/headers", () => ({ headers: async () => new Headers({ "user-agent": "teste" }) }));
vi.mock("next/cache", () => ({ revalidatePath: deps.revalidar }));
vi.mock("@/lib/audit", () => ({ audit: deps.audit }));
vi.mock("@/lib/logger", () => ({ logger: { warn: vi.fn(), error: vi.fn(), info: vi.fn() } }));
vi.mock("@/lib/auth/politica-de-cadastro", () => ({
  semearLinhaDaInstalacao: () => deps.semear(),
}));
vi.mock("@/lib/supabase/admin", () => ({
  createAdminClient: () => ({
    from: (tabela: string) => {
      if (tabela !== "platform_settings") throw new Error(`tabela inesperada: ${tabela}`);
      return {
        // leitura do estado anterior: select().eq().maybeSingle()
        select: () => ({ eq: () => ({ maybeSingle: () => deps.leitura() }) }),
        update: (valores: unknown) => {
          deps.update(valores);
          return { eq: (c: string, v: unknown) => deps.eq(c, v) };
        },
      };
    },
  }),
}));

import { EscritaDePlatformAdminNegada } from "@/lib/auth/recusa-de-escrita-de-admin";
import { updateMidiaDoHistorico } from "./updateMidiaDoHistorico";

beforeEach(() => {
  vi.clearAllMocks();
  deps.escrita.mockResolvedValue({ user: { id: "adm-1" } });
  deps.semear.mockResolvedValue(true);
  deps.leitura.mockResolvedValue({ data: { historico_midia_ligada: null }, error: null });
  deps.eq.mockResolvedValue({ error: null });
});

describe("updateMidiaDoHistorico", () => {
  it("DESLIGA: grava a chave na linha da instalação, com o autor, e audita de -> para", async () => {
    expect(await updateMidiaDoHistorico({ ligada: false })).toEqual({ ok: true });

    expect(deps.update).toHaveBeenCalledWith({
      historico_midia_ligada: false,
      updated_by: "adm-1",
    });
    expect(deps.eq).toHaveBeenCalledWith("id", 1);
    expect(deps.audit).toHaveBeenCalledTimes(1);
    expect(deps.audit.mock.calls[0]![0]).toMatchObject({
      action: "platform.historico_midia_updated",
      actorUserId: "adm-1",
      resourceType: "platform_settings",
      metadata: { de: true, para: false },
    });
    expect(deps.revalidar).toHaveBeenCalledWith("/admin/sistema");
  });

  it("o valor ANTERIOR entra na trilha: religar depois de desligado audita de false para true", async () => {
    deps.leitura.mockResolvedValue({ data: { historico_midia_ligada: false }, error: null });
    await updateMidiaDoHistorico({ ligada: true });
    expect(deps.audit.mock.calls[0]![0].metadata).toEqual({ de: false, para: true });
  });

  it("semeia a linha da instalação ANTES de gravar (não reabre o cadastro de quem declarou so_convite)", async () => {
    deps.semear.mockResolvedValue(false);
    expect(await updateMidiaDoHistorico({ ligada: false })).toEqual({
      ok: false,
      error: "write_failed",
    });
    expect(deps.update).not.toHaveBeenCalled();
    expect(deps.audit).not.toHaveBeenCalled();
  });

  it("banco recusou: devolve write_failed e NÃO audita uma mudança que não aconteceu", async () => {
    deps.eq.mockResolvedValue({ error: { code: "42501", message: "negado" } });
    expect(await updateMidiaDoHistorico({ ligada: false })).toEqual({
      ok: false,
      error: "write_failed",
    });
    expect(deps.audit).not.toHaveBeenCalled();
  });

  it("quem não é administrador da instalação (ou está só em leitura) é recusado sem gravar nem auditar", async () => {
    deps.escrita.mockRejectedValue(new EscritaDePlatformAdminNegada("forbidden_scope"));
    const r = await updateMidiaDoHistorico({ ligada: false });
    expect(r.ok).toBe(false);
    expect(deps.update).not.toHaveBeenCalled();
    expect(deps.audit).not.toHaveBeenCalled();
  });

  it("entrada inválida não grava", async () => {
    expect(await updateMidiaDoHistorico({ ligada: "talvez" } as never)).toEqual({
      ok: false,
      error: "invalid_input",
    });
    expect(deps.update).not.toHaveBeenCalled();
  });
});
