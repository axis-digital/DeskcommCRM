import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { apiClient } from "@/lib/api/client";
import type { Lead } from "@/lib/types/leads";

import { QuadroDeAtendimentos } from "./QuadroDeAtendimentos";

const contexto = vi.hoisted(() => ({ role: "manager", readonly: false, replace: vi.fn() }));
vi.mock("next/navigation", () => ({ useRouter: () => ({ replace: contexto.replace }) }));
vi.mock("@/hooks/i18n/useT", () => ({ useT: () => (texto: string) => texto }));
vi.mock("@/hooks/i18n/useLocaleDeData", () => ({ useTagDeIdioma: () => "pt-BR" }));
vi.mock("@/hooks/auth/AuthProvider", () => ({
  useActiveOrg: () => ({ orgId: "org-1", role: contexto.role }),
  useUser: () => ({ id: "user-1", is_platform_admin: false, support: contexto.readonly ? { access_mode: "support_readonly" } : null }),
  usePermission: () => contexto.role === "manager",
}));
vi.mock("@/hooks/realtime/useRealtimeChannel", () => ({
  useRealtimeChannel: () => ({ status: "subscribed", ultimaEntrega: { current: null } }),
}));
vi.mock("@/hooks/leads/useLeadTimeline", () => ({
  useLeadTimeline: () => ({ itens: [], chegouAoVivo: new Set(), isLoading: false, isError: false }),
}));
vi.mock("@/components/kanban/LeadTimeline", () => ({
  LeadTimeline: () => <div>Histórico original preservado</div>,
}));
vi.mock("@/components/kanban/ResponsavelDoNegocio", () => ({
  ResponsavelDoNegocio: ({ owner }: { owner: { name: string | null } }) => <span>{owner.name ?? "Sem responsável"}</span>,
}));
vi.mock("@/lib/api/client", () => ({
  apiClient: { get: vi.fn(), patch: vi.fn(), post: vi.fn(), delete: vi.fn() },
}));

function atendimento(id: string, estado: string, revisao = 3) {
  return {
    lead: {
      id, title: `Atendimento ${id}`, organization_id: "org-1", pipeline_id: "pipeline-1",
      contact_id: "contact-1", owner_user_id: "user-1", owner_user_name: "Pessoa responsável",
      owner_kind: "user", owner_agent_id: null, status: "open", source: "whatsapp",
      nao_comercial_em: "2026-12-01T10:00:00.000Z", nao_comercial_tipo: "suporte",
      nao_comercial_motivo: "Acesso ao aplicativo", stage_id: "stage-comercial",
    } as unknown as Lead,
    demanda: {
      id: `demanda-${id}`, lead_id: id, estado, revision: revisao,
      proximo_passo: "Conferir acesso", proximo_passo_em: "2099-12-01T10:00:00.000Z",
      prazo_em: "2099-12-02T10:00:00.000Z", aberta_em: "2026-12-01T10:00:00.000Z",
      fechada_em: estado === "resolvida" || estado === "encerrada" ? "2026-12-01T12:00:00.000Z" : null,
      desfecho: estado === "encerrada" ? "encerrada_pelo_contato" : null,
      dono_kind: "humano", dono_user_id: "user-1",
    },
  };
}

const novos = () => [atendimento("novo", "aberta"), atendimento("andamento", "em_atendimento"), atendimento("aguardando", "aguardando_cliente"), atendimento("resolvido", "resolvida"), atendimento("encerrado", "encerrada")];

function montar(leadPedido: string | null = null) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
  return render(<QueryClientProvider client={qc}><QuadroDeAtendimentos leadPedido={leadPedido} /></QueryClientProvider>);
}

beforeEach(() => {
  contexto.role = "manager";
  contexto.readonly = false;
  contexto.replace.mockReset();
  vi.mocked(apiClient.get).mockReset().mockResolvedValue({ data: { atendimentos: novos(), truncado: false } });
  vi.mocked(apiClient.patch).mockReset().mockResolvedValue({ data: {} });
  vi.mocked(apiClient.delete).mockReset();
});

describe("CRM → Atendimentos", () => {
  it("agrupa pelas etapas de atendimento e não confunde encerramento com resolução", async () => {
    montar();
    const novo = await screen.findByTestId("atendimento-card-novo");
    expect(within(screen.getByRole("region", { name: "Novo", exact: true })).getByTestId("atendimento-card-novo")).toBe(novo);
    expect(within(screen.getByRole("region", { name: "Em atendimento", exact: true })).getByTestId("atendimento-card-andamento")).toBeVisible();
    expect(within(screen.getByRole("region", { name: "Aguardando retorno", exact: true })).getByTestId("atendimento-card-aguardando")).toBeVisible();
    const finais = screen.getByRole("region", { name: "Resolvido", exact: true });
    expect(within(finais).getByTestId("atendimento-card-resolvido")).toBeVisible();
    expect(within(finais).getByTestId("atendimento-card-encerrado")).toHaveTextContent("Encerrado");
    expect(apiClient.get).toHaveBeenCalledWith("/api/v1/crm/atendimentos");
    expect(screen.queryByText("Receita prevista")).toBeNull();
  });

  it("abre o mesmo atendimento pelo deep link, com responsável e histórico", async () => {
    montar("novo");
    const ficha = await screen.findByRole("dialog", { name: "Atendimento novo" });
    expect(within(ficha).getByText("Histórico original preservado")).toBeVisible();
    expect(within(ficha).getByText("Pessoa responsável")).toBeVisible();
    expect(within(ficha).queryByRole("button", { name: /ganhar|perder/i })).toBeNull();
    expect(within(ficha).getByRole("link", { name: "Abrir contato" })).toHaveAttribute("href", "/app/contacts/contact-1");
  });

  it("salva etapa e próximo passo com a revisão lida, sem mover etapa comercial", async () => {
    const user = userEvent.setup();
    montar("novo");
    await screen.findByRole("dialog", { name: "Atendimento novo" });
    await user.selectOptions(screen.getByRole("combobox", { name: "Etapa do atendimento" }), "aguardando_cliente");
    await user.clear(screen.getByRole("textbox", { name: "Próximo passo" }));
    await user.type(screen.getByRole("textbox", { name: "Próximo passo" }), "Receber confirmação do acesso");
    await user.click(screen.getByRole("button", { name: "Salvar atendimento" }));
    await waitFor(() => expect(apiClient.patch).toHaveBeenCalledWith("/api/v1/crm/atendimentos/novo", {
      expected_revision: 3, estado: "aguardando_cliente", proximo_passo: "Receber confirmação do acesso",
      proximo_passo_em: expect.any(String), prazo_em: expect.any(String),
    }));
    expect(JSON.stringify(vi.mocked(apiClient.patch).mock.calls)).not.toContain("stage_id");
    expect(screen.getByRole("status")).toHaveTextContent("Atendimento atualizado.");
  });

  it("informa falha ao salvar e mantém o próximo passo digitado", async () => {
    const user = userEvent.setup();
    vi.mocked(apiClient.patch).mockRejectedValue(new Error("falha"));
    montar("novo");
    await screen.findByRole("dialog", { name: "Atendimento novo" });
    const passo = screen.getByRole("textbox", { name: "Próximo passo" });
    await user.clear(passo);
    await user.type(passo, "Revisar amanhã");
    await user.click(screen.getByRole("button", { name: "Salvar atendimento" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("Não foi possível salvar o atendimento.");
    expect(passo).toHaveValue("Revisar amanhã");
  });

  it("mostra legado sem contato em Novo sem fingir demanda e não oferece escrita", async () => {
    const legado = atendimento("legado", "aberta");
    legado.lead.contact_id = null;
    legado.lead.nao_comercial_motivo = "Motivo antigo escrito pela equipe";
    vi.mocked(apiClient.get).mockResolvedValue({ data: { atendimentos: [{ ...legado, demanda: null }], truncado: false } });
    montar("legado");
    const ficha = await screen.findByRole("dialog", { name: "Atendimento legado" });
    expect(screen.getByTestId("atendimento-card-legado")).toHaveTextContent("Sem contato vinculado");
    expect(within(ficha).getByText("Motivo antigo escrito pela equipe")).toBeVisible();
    expect(within(ficha).queryByRole("button", { name: "Salvar atendimento" })).toBeNull();
    expect(within(ficha).getByText(/Vincule um contato/)).toBeVisible();
  });

  it.each(["viewer", "support_readonly"])("%s consulta sem ações de escrita", async (papel) => {
    contexto.role = papel === "viewer" ? "viewer" : "manager";
    contexto.readonly = papel === "support_readonly";
    montar("novo");
    const ficha = await screen.findByRole("dialog", { name: "Atendimento novo" });
    expect(within(ficha).queryByRole("button", { name: "Salvar atendimento" })).toBeNull();
    expect(within(ficha).queryByRole("button", { name: "Restaurar como comercial" })).toBeNull();
  });

  it("distingue leitura truncada, falha e lista vazia", async () => {
    vi.mocked(apiClient.get).mockResolvedValue({ data: { atendimentos: novos(), truncado: true } });
    montar();
    expect(await screen.findByRole("alert")).toHaveTextContent("Há mais atendimentos do que os exibidos.");
  });

  it("falha de leitura não se apresenta como uma fila vazia", async () => {
    vi.mocked(apiClient.get).mockRejectedValue(new Error("indisponível"));
    montar();
    expect(await screen.findByRole("alert")).toHaveTextContent("Não foi possível carregar os atendimentos.");
    expect(screen.queryByText("Nenhum atendimento não comercial.")).toBeNull();
    expect(screen.getByRole("button", { name: "Tentar novamente" })).toBeVisible();
  });
});
