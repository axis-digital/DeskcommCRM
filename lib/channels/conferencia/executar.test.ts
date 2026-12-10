import { createClient } from "@supabase/supabase-js";
import { beforeEach, describe, expect, it, vi } from "vitest";

import type * as Conferencia from "./conferir";

const mocks = vi.hoisted(() => ({
  conferir: vi.fn(),
}));
vi.mock("@/lib/waha/client", () => ({ getWahaClient: () => ({}) }));
vi.mock("@/lib/waha/desfecho-do-webhook", () => ({ processarEventoWaha: vi.fn() }));
vi.mock("./conferir", async (importOriginal) => ({
  ...(await importOriginal<typeof Conferencia>()),
  conferirSessao: mocks.conferir,
}));

import { conferirTodasAsSessoes } from "./executar";

type Admin = Parameters<typeof conferirTodasAsSessoes>[0];

/** A mesma ambiguidade de relações que o PostgREST devolve no schema real. */
function banco(comErro = false): Admin {
  return createClient("https://db.invalid", "test-service-key", {
    global: {
      fetch: async (input) => {
        const url = new URL(String(input));
        if (comErro) {
          return Response.json({ message: "banco indisponível", code: "XX000" }, { status: 500 });
        }
        if (url.searchParams.get("select")?.includes("organizations(status)")) {
          return Response.json(
            {
              code: "PGRST201",
              message:
                "Could not embed because more than one relationship was found for 'channel_sessions' and 'organizations'",
            },
            { status: 300 },
          );
        }
        return Response.json([
          {
            id: "canal-ativo",
            organization_id: "org-ativa",
            waha_session_name: "sessao-ativa",
            organizations: { status: "active" },
          },
          {
            id: "canal-suspenso",
            organization_id: "org-suspensa",
            waha_session_name: "sessao-suspensa",
            organizations: { status: "suspended" },
          },
        ]);
      },
    },
  }) as unknown as Admin;
}

beforeEach(() => {
  mocks.conferir.mockReset();
  mocks.conferir.mockResolvedValue({ lidas: 2, recuperadas: 1, falhas: 0 });
});

describe("rodada de conferência com relações ambíguas no schema", () => {
  it("confere a conexão da organização ativa e mantém suspensas fora da rodada", async () => {
    await expect(
      conferirTodasAsSessoes(banco(), { janelaMs: 15 * 60_000, prazoMs: 90_000 }),
    ).resolves.toMatchObject({
      conexoes: 1,
      conexoesComErro: 0,
      lidas: 2,
      recuperadas: [{ organizationId: "org-ativa", channelSessionId: "canal-ativo", quantas: 1 }],
    });
    expect(mocks.conferir).toHaveBeenCalledOnce();
  });

  it("propaga erro de leitura sem declarar que conferiu as conexões", async () => {
    await expect(
      conferirTodasAsSessoes(banco(true), { janelaMs: 15 * 60_000, prazoMs: 90_000 }),
    ).rejects.toThrow("channel_sessions: banco indisponível");
    expect(mocks.conferir).not.toHaveBeenCalled();
  });
});
