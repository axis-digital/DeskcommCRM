/**
 * O CRON com o interruptor da instalação (decisão do dono do produto sobre o disco): desligado em
 * `platform_settings.historico_midia_ligada`, o `historico-import` NÃO chama o WAHA e NÃO marca
 * backfill, na execução seguinte e sem redeploy. Aqui o módulo de mídia é o REAL (nos outros testes
 * do cron ele é dublado): o que se prova é a rota inteira com o interruptor lido do banco.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

type Linha = Record<string, unknown>;
const h = vi.hoisted(() => ({
  ligada: null as boolean | null,
  /** Toda tabela lida e toda RPC chamada, na ordem. */
  leituras: [] as string[],
  rpcs: [] as string[],
  baixadas: [] as string[],
}));

vi.mock("@/lib/auth/cron-auth", () => ({ autorizaCron: () => true }));
vi.mock("@/lib/logger", () => ({ logger: { warn: vi.fn(), error: vi.fn(), info: vi.fn() } }));
vi.mock("@/lib/audit", () => ({ audit: vi.fn() }));
vi.mock("@/lib/cron/piso-ocioso", () => ({ recursoOcioso: async () => false }));
vi.mock("@/lib/channels/historico/rodada", () => ({
  TETO_PADRAO: { conversas: 3, mensagens: 300, chamadas: 20 },
  rodarUmaRodada: vi.fn(),
}));
vi.mock("@/lib/channels/historico/quedas", () => ({
  abrirRecuperacoesDasQuedas: async () => ({ criadas: 0 }),
  prepararRecuperacoesAguardando: async () => ({ promovidas: 0, canceladas: 0 }),
  organizacoesOperantes: async () => [] as string[],
}));
vi.mock("@/lib/channels/historico/avisos-da-queda", () => ({
  fecharAvisosDeClienteRespondido: async () => 0,
}));
vi.mock("@/lib/waha/client", () => ({
  getWahaClient: () => ({
    async baixarMidiaDaMensagem(_s: string, _c: string, id: string) {
      h.baixadas.push(id);
      return { url: "http://waha/x", erro: false };
    },
  }),
}));

const organizacoesComBackfill: Linha[] = [
  { id: "org-1", status: "active", settings: { historico_midia: { backfill: true } } },
];
vi.mock("@/lib/supabase/admin", () => ({
  createAdminClient: () => ({
    rpc: async (fn: string) => {
      h.rpcs.push(fn);
      return {
        data:
          fn === "fn_historico_reservar_midias"
            ? []
            : fn === "fn_historico_orcamento_reservar"
              ? 10
              : 0,
        error: null,
      };
    },
    from: (tabela: string) => {
      h.leituras.push(tabela);
      const q: Record<string, unknown> = {
        select: () => q,
        eq: () => q,
        order: () => q,
        limit: () => q,
        maybeSingle: async () => ({
          data: tabela === "platform_settings" ? { historico_midia_ligada: h.ligada } : null,
          error: null,
        }),
        then: (ok: (v: unknown) => unknown) =>
          Promise.resolve(
            ok({
              data: tabela === "organizations" ? organizacoesComBackfill : [],
              count: 0,
              error: null,
            }),
          ),
      };
      return q;
    },
  }),
}));

const { GET } = await import("@/app/api/v1/cron/historico-import/route");
const chamar = () => GET(new Request("http://localhost/api/v1/cron/historico-import") as never);

beforeEach(() => {
  h.ligada = null;
  h.leituras.length = 0;
  h.rpcs.length = 0;
  h.baixadas.length = 0;
});

describe("cron historico-import com o interruptor da instalação", () => {
  it("DESLIGADO: não marca backfill, não reserva orçamento nem linha, não chama o WAHA", async () => {
    h.ligada = false;

    const r = await chamar();

    expect(r.status).toBe(200);
    const midia = (await r.json()).data.midia;
    expect(midia.marcadas).toBe(0);
    expect(midia.drenagem.parou).toBe("desligada_pela_instalacao");
    expect(h.baixadas).toEqual([]);
    expect(h.rpcs).toEqual([]); // nem fn_historico_marcar_midias_pendentes, nem orçamento, nem reserva
    expect(h.leituras).not.toContain("organizations"); // o backfill nem leu as empresas
    expect(h.leituras).not.toContain("messages");
    expect(h.leituras).toContain("platform_settings"); // a chave é lida do banco A CADA execução
  });

  it("LIGADO (padrão de quem nunca abriu a tela): o backfill marca e a drenagem reserva o orçamento", async () => {
    h.ligada = null;

    const r = await chamar();

    expect(r.status).toBe(200);
    expect(h.rpcs).toContain("fn_historico_marcar_midias_pendentes");
    expect(h.rpcs).toContain("fn_historico_orcamento_reservar");
    expect(h.rpcs).toContain("fn_historico_reservar_midias");
  });

  it("a chave é relida a cada execução: desligar entre duas chamadas vale na seguinte", async () => {
    h.ligada = true;
    await chamar();
    expect(h.rpcs).toContain("fn_historico_reservar_midias");

    h.rpcs.length = 0;
    h.ligada = false; // o administrador clicou em /admin/sistema
    await chamar();
    expect(h.rpcs).toEqual([]);
  });
});
