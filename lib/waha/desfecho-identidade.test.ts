import { beforeEach, expect, it, vi } from "vitest";
import type { SupabaseClient } from "@supabase/supabase-js";
const { preparar, despachar } = vi.hoisted(() => ({ preparar: vi.fn(), despachar: vi.fn() }));
vi.mock("@/lib/waha/identidade-da-sessao", async (original) => ({
  ...(await original<Record<string, unknown>>()),
  prepararSessaoDoEvento: preparar,
}));
vi.mock("@/lib/waha/ingest", () => ({ dispatchWahaEvent: despachar }));
import { processarEventoWaha } from "./desfecho-do-webhook";
import { ErroDeIdentidadeDoCanal } from "./identidade-da-sessao";
const sessao = {
  id: "nova",
  organization_id: "org",
  is_warmup_complete: null,
  warmup_started_at: null,
};
const updates: unknown[] = [];
const admin = {
  from: () => ({
    update: (patch: unknown) => {
      updates.push(patch);
      return { eq: async () => ({ error: null }) };
    },
  }),
} as unknown as SupabaseClient;
beforeEach(() => {
  vi.clearAllMocks();
  updates.length = 0;
});
it("entrega a primeira mensagem ao canal histórico antes de qualquer handler", async () => {
  preparar.mockResolvedValue({ ...sessao, id: "original" });
  expect(await processarEventoWaha(admin, sessao, { event: "message.any" }, "request", "log")).toBe(
    "processado",
  );
  expect(despachar).toHaveBeenCalledWith(
    admin,
    expect.objectContaining({ id: "original" }),
    expect.anything(),
    "request",
  );
});
it("falha de identidade fica durável e pede reentrega sem despachar mensagem", async () => {
  preparar.mockRejectedValue(new ErroDeIdentidadeDoCanal("connection_identity_pending"));
  expect(await processarEventoWaha(admin, sessao, { event: "message.any" }, "request", "log")).toBe(
    "tentar_de_novo",
  );
  expect(despachar).not.toHaveBeenCalled();
  expect(updates).toContainEqual({
    status: "error",
    error_message: "transitoria: connection_identity_pending",
  });
});
it("evento de sessão removida sem sucessora não volta a criar atendimento", async () => {
  preparar.mockRejectedValue(new ErroDeIdentidadeDoCanal("channel_session_archived", 409));
  expect(await processarEventoWaha(admin, sessao, { event: "message.any" }, "request", "log")).toBe(
    "desistiu",
  );
  expect(despachar).not.toHaveBeenCalled();
});
