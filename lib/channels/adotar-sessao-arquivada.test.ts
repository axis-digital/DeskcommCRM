import { describe, expect, it, vi } from "vitest";
import type { SupabaseClient } from "@supabase/supabase-js";

import { adotarSessaoArquivada, idDaAdotante } from "./adotar-sessao-arquivada";

const org = "30000000-0000-4000-8000-000000000001";
const nova = "30000000-0000-4000-8000-0000000000b1";
const velha = "30000000-0000-4000-8000-0000000000a1";

function admin(rpc: ReturnType<typeof vi.fn>): SupabaseClient {
  return { rpc } as unknown as SupabaseClient;
}

describe("adotarSessaoArquivada", () => {
  it("devolve o id da sessão arquivada que voltou a viver", async () => {
    const rpc = vi.fn().mockResolvedValue({ data: velha, error: null });

    const id = await adotarSessaoArquivada(admin(rpc), {
      organizationId: org,
      novaId: nova,
      numero: "5511900000001",
    });

    expect(id).toBe(velha);
    expect(rpc).toHaveBeenCalledWith("fn_confirmar_identidade_canal", {
      p_org: org,
      p_sessao: nova,
      p_numero: "5511900000001",
    });
  });

  it("devolve null quando não há o que adotar", async () => {
    const rpc = vi.fn().mockResolvedValue({ data: nova, error: null });
    expect(
      await adotarSessaoArquivada(admin(rpc), { organizationId: org, novaId: nova, numero: "1" }),
    ).toBeNull();
  });

  it("falha não é confundida com ausência de histórico a recuperar", async () => {
    const rpc = vi
      .fn()
      .mockResolvedValue({ data: null, error: { message: "boom", code: "XX000" } });
    await expect(
      adotarSessaoArquivada(admin(rpc), { organizationId: org, novaId: nova, numero: "1" }),
    ).rejects.toMatchObject({ code: "connection_identity_pending" });

    const rpcQueLanca = vi.fn().mockRejectedValue(new Error("rede"));
    await expect(
      adotarSessaoArquivada(admin(rpcQueLanca), {
        organizationId: org,
        novaId: nova,
        numero: "1",
      }),
    ).rejects.toMatchObject({ code: "connection_identity_pending" });
  });

  it("não chama o banco sem número", async () => {
    const rpc = vi.fn();
    expect(
      await adotarSessaoArquivada(admin(rpc), { organizationId: org, novaId: nova, numero: "  " }),
    ).toBeNull();
    expect(rpc).not.toHaveBeenCalled();
  });

  it("resposta inválida é falha recuperável, não ausência de histórico", async () => {
    const rpc = vi.fn().mockResolvedValue({ data: "qualquer-coisa", error: null });
    await expect(
      adotarSessaoArquivada(admin(rpc), { organizationId: org, novaId: nova, numero: "1" }),
    ).rejects.toMatchObject({ code: "connection_identity_pending" });
  });
});

describe("idDaAdotante", () => {
  it("lê a lápide deixada pela adoção", () => {
    expect(idDaAdotante({ adotada_por: velha })).toBe(velha);
  });

  it.each([null, undefined, "x", [], {}, { adotada_por: 1 }, { adotada_por: "nao-uuid" }])(
    "ignora metadata sem lápide válida (%j)",
    (metadata) => {
      expect(idDaAdotante(metadata)).toBeNull();
    },
  );
});
