import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import { GET, POST } from "@/app/api/v1/channel-sessions/route";
import { requireRole } from "@/lib/auth/require-role";
import { createClient } from "@/lib/supabase/server";
import { connectWahaChannel } from "@/lib/channels/connect-waha";
import { getWahaClient } from "@/lib/waha/client";
import { fail } from "@/lib/api/wrappers";

vi.mock("@/lib/auth/server", () => ({
  loadAuthUser: vi.fn(),
  mfaEmDivida: vi.fn(async () => false),
}));
vi.mock("@/lib/auth/require-role", () => ({ requireRole: vi.fn(), orgAtivaDaApi: vi.fn() }));
vi.mock("@/lib/supabase/server", () => ({ createClient: vi.fn() }));
vi.mock("@/lib/supabase/admin", () => ({ createAdminClient: vi.fn(() => ({})) }));
vi.mock("@/lib/channels/connect-waha", async (original) => ({
  ...(await original<object>()),
  connectWahaChannel: vi.fn(),
}));
vi.mock("@/lib/waha/client", () => ({ getWahaClient: vi.fn() }));
vi.mock("@/lib/waha/proxy-na-rota", () => ({ barreiraDeProxyDaRota: vi.fn(() => ({ ok: true })) }));

const org = "11111111-1111-4111-8111-111111111111";
const id = "22222222-2222-4222-8222-222222222222";
const row = {
  id,
  display_name: "Vendas",
  phone_number: "5511999999999",
  archived_at: "2026-12-01T10:00:00Z",
  metadata: { ai_test_phone_numbers: ["private"] },
};
const filtros: Array<[string, unknown]> = [];
const select = vi.fn();

beforeEach(() => {
  vi.clearAllMocks();
  filtros.length = 0;
  vi.mocked(requireRole).mockResolvedValue({
    ok: true,
    user: { id: org, idioma: "pt-BR" },
    org: { orgId: org, role: "admin" },
  } as never);
  const q = {
    select: (cols: unknown) => {
      select(cols);
      return q;
    },
    eq: (col: string, value: unknown) => {
      filtros.push([col, value]);
      return q;
    },
    not: (col: string, _op: unknown, value: unknown) => {
      filtros.push([`not:${col}`, value]);
      return q;
    },
    order: async () => ({ data: [row], error: null }),
  };
  vi.mocked(createClient).mockResolvedValue({ from: () => q } as never);
  vi.mocked(getWahaClient).mockReturnValue({} as never);
  vi.mocked(connectWahaChannel).mockResolvedValue({
    channel: { id, organization_id: org, waha_session_name: "test", status: "SCAN_QR_CODE" },
    replay: false,
  });
});

describe("números anteriores", () => {
  it("exige administrador e devolve apenas dados para escolher o número", async () => {
    const res = await GET(new NextRequest("http://localhost/api/v1/channel-sessions?archived=1"));
    expect(res.status).toBe(200);
    expect(requireRole).toHaveBeenCalledWith("admin", expect.any(Object));
    expect(filtros).toContainEqual(["organization_id", org]);
    expect(filtros).toContainEqual(["not:archived_at", null]);
    expect(select).toHaveBeenCalledWith("id, display_name, phone_number, archived_at");
    expect((await res.json()).data).toEqual([
      {
        id,
        display_name: row.display_name,
        phone_number: row.phone_number,
        archived_at: row.archived_at,
      },
    ]);
  });

  it("membro sem poder de administrador não lê arquivados", async () => {
    vi.mocked(requireRole).mockResolvedValue({
      ok: false,
      response: fail("forbidden", "Sem permissão.", 403),
    });
    const res = await GET(new NextRequest("http://localhost/api/v1/channel-sessions?archived=1"));
    expect(res.status).toBe(403);
    expect(createClient).not.toHaveBeenCalled();
  });

  it("rejeita opção de filtro inválida", async () => {
    const res = await GET(new NextRequest("http://localhost/api/v1/channel-sessions?archived=all"));
    expect(res.status).toBe(422);
    expect(createClient).not.toHaveBeenCalled();
  });
});

describe("política anterior ao QR", () => {
  it("envia a escolha validada ao conector", async () => {
    const res = await POST(
      new NextRequest("http://localhost/api/v1/channel-sessions", {
        method: "POST",
        body: JSON.stringify({ guardar_historico: true }),
      }),
    );
    expect(res.status).toBe(201);
    expect(connectWahaChannel).toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
      expect.anything(),
      expect.objectContaining({ organizationId: org, guardarHistorico: true }),
    );
  });

  it("não aceita string no lugar da política", async () => {
    const res = await POST(
      new NextRequest("http://localhost/api/v1/channel-sessions", {
        method: "POST",
        body: JSON.stringify({ guardar_historico: "true" }),
      }),
    );
    expect(res.status).toBe(422);
    expect(connectWahaChannel).not.toHaveBeenCalled();
  });
});
