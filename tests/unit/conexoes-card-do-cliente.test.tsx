/**
 * O cartão do número por QR mostra ao CLIENTE só o que ele precisa para operar:
 * criar a conexão, ver os números (ativos e excluídos), renomear, reconectar,
 * pausar e excluir. Sincronia de histórico e configurações são ajustes da
 * INSTALAÇÃO: só o administrador dela abre, em "Ajustes avançados".
 *
 * Decisão do dono do fork em 09/12/2026 — o cartão tinha tantas opções e tanto
 * texto que quem usa o CRM não sabia o que decidir.
 *
 * Os painéis filhos são dublados: o que se mede é SE o cartão os monta, não o
 * que cada um desenha (cada um tem o próprio teste).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { ReactNode } from "react";

import type * as CanaisModule from "@/hooks/channels/useChannelSessions";
import type { ChannelSession } from "@/hooks/channels/useChannelSessions";

vi.mock("@/lib/api/client", () => ({
  apiClient: {
    get: vi.fn(async () => ({ data: [] })),
    post: vi.fn(),
    patch: vi.fn(),
    delete: vi.fn(),
  },
}));
vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn() } }));
vi.mock("@/hooks/channels/usePacingKnobs", () => ({
  usePacingKnobs: () => ({ data: { items: [] } }),
  useUpdatePacingKnobs: () => ({ mutateAsync: vi.fn(), isPending: false }),
}));

const listagem: {
  data: ChannelSession[] | undefined;
  isLoading: boolean;
  isError: boolean;
  schemaOutdated: boolean;
} = { data: [], isLoading: false, isError: false, schemaOutdated: false };

vi.mock("@/hooks/channels/useChannelSessions", async (original) => {
  const real = await original<typeof CanaisModule>();
  return { ...real, useChannelSessions: () => listagem };
});

vi.mock("@/components/connections/ChannelAiAccess", () => ({
  ChannelAiAccess: () => <div data-testid="ajuste-acesso-ia" />,
}));
vi.mock("@/components/connections/ChannelAparelhoIgnorado", () => ({
  ChannelAparelhoIgnorado: () => <div data-testid="ajuste-mensagens-ignoradas" />,
}));
vi.mock("@/components/connections/NegocioDaConversa", () => ({
  NegocioDaConversa: () => <div data-testid="ajuste-negocio-no-funil" />,
}));
vi.mock("@/components/connections/FunilDeEntradaDoNumero", () => ({
  FunilDeEntradaDoCartao: () => <div data-testid="ajuste-funil-de-entrada" />,
}));
vi.mock("@/components/connections/ChannelAcervo", () => ({
  ChannelAcervo: () => <div data-testid="ajuste-guardar-historico" />,
}));
vi.mock("@/components/connections/ProxyDoNumero", () => ({
  ProxyDoNumero: () => <div data-testid="ajuste-proxy-do-numero" />,
}));
vi.mock("@/components/connections/ChannelHistorico", () => ({
  ChannelHistorico: () => <div data-testid="ajuste-importar-conversas" />,
}));
vi.mock("@/components/connections/ProxyPadraoDaEmpresa", () => ({
  ProxyPadraoDaEmpresa: () => <div data-testid="ajuste-proxy-da-empresa" />,
}));
vi.mock("@/components/connections/AgendaDePausa", () => ({
  AgendaDePausa: () => <div data-testid="ajuste-agenda-de-pausa" />,
}));
vi.mock("@/components/connections/ParaIntegrar", () => ({
  ParaIntegrar: () => <div data-testid="ajuste-para-integrar" />,
}));

import { ConnectionsClient } from "@/components/connections/ConnectionsClient";

const AJUSTES_DO_CARTAO = [
  "ajuste-acesso-ia",
  "ajuste-mensagens-ignoradas",
  "ajuste-negocio-no-funil",
  "ajuste-funil-de-entrada",
  "ajuste-guardar-historico",
  "ajuste-proxy-do-numero",
  "ajuste-importar-conversas",
];
const AJUSTES_DA_TELA = [
  "ajuste-proxy-da-empresa",
  "ajuste-agenda-de-pausa",
  "ajuste-para-integrar",
];

const canal: ChannelSession = {
  id: "canal-1",
  waha_session_name: "org_1111_aaa",
  display_name: "Vendas",
  phone_number: "5511999999999",
  status: "WORKING",
  status_reason: null,
  last_health_check_at: null,
  last_status_change_at: null,
  daily_message_limit: 250,
  is_warmup_complete: null,
  created_at: "2026-08-01T00:00:00Z",
};

function wrap(ui: ReactNode) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return <QueryClientProvider client={qc}>{ui}</QueryClientProvider>;
}

function esperarSemAjustes() {
  for (const id of [...AJUSTES_DO_CARTAO, ...AJUSTES_DA_TELA]) {
    expect(screen.queryByTestId(id), id).toBeNull();
  }
  expect(
    screen.queryByRole("checkbox", { name: "Guardar histórico anterior ao conectar" }),
  ).toBeNull();
  expect(screen.queryByRole("button", { name: "Proteção de envio" })).toBeNull();
  expect(screen.queryByRole("button", { name: "Grupos" })).toBeNull();
  expect(screen.queryByRole("link", { name: "Configurar responsáveis por número" })).toBeNull();
  expect(screen.queryByText(/Novos canais começam em modo de teste/)).toBeNull();
  expect(screen.queryByText(/conversas ficarão na fila|Consulte os responsáveis/)).toBeNull();
}

beforeEach(() => {
  listagem.data = [canal];
});
afterEach(cleanup);

describe("cartão do número por QR para o cliente", () => {
  it("não mostra sincronia nem configurações, e não oferece como abri-las", () => {
    render(wrap(<ConnectionsClient wahaConfigured />));

    esperarSemAjustes();
    expect(screen.queryByRole("button", { name: "Ajustes avançados" })).toBeNull();
  });

  it("mantém conectar, ver números anteriores, renomear, reconectar, pausar e excluir", () => {
    render(wrap(<ConnectionsClient wahaConfigured />));

    expect(screen.getByRole("button", { name: "Conectar novo WhatsApp" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Reconectar número anterior" })).toBeTruthy();
    expect(screen.getByRole("button", { name: /Renomear/ })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Reconectar" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Pausar Vendas" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Excluir Vendas" })).toBeTruthy();
  });
});

describe("administrador da instalação", () => {
  it("vê o cartão limpo até pedir os ajustes avançados", () => {
    render(wrap(<ConnectionsClient wahaConfigured podeAjustar />));

    esperarSemAjustes();
    expect(
      screen.getByRole("button", { name: "Ajustes avançados" }).getAttribute("aria-expanded"),
    ).toBe("false");
  });

  it("abre todos os ajustes com um clique e fecha com outro", () => {
    render(wrap(<ConnectionsClient wahaConfigured podeAjustar />));
    const botao = screen.getByRole("button", { name: "Ajustes avançados" });

    fireEvent.click(botao);

    for (const id of [...AJUSTES_DO_CARTAO, ...AJUSTES_DA_TELA]) {
      expect(screen.getByTestId(id), id).toBeTruthy();
    }
    expect(
      screen.getByRole("checkbox", { name: "Guardar histórico anterior ao conectar" }),
    ).toBeTruthy();
    expect(screen.getByRole("button", { name: "Proteção de envio" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Grupos" })).toBeTruthy();
    expect(screen.getByRole("link", { name: "Configurar responsáveis por número" })).toBeTruthy();

    fireEvent.click(botao);

    esperarSemAjustes();
  });
});
