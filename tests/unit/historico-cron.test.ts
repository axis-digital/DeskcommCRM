import { readFileSync } from "node:fs";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type * as ClienteWaha from "@/lib/waha/client";

/**
 * O cron da importação do histórico (#999): uma rodada por importação
 * `rodando` a cada chamada, com o teto padrão, e nunca duas execuções da mesma
 * importação ao mesmo tempo (a rodada diz que serializar é de quem dispara).
 * A trava é `cursor.trava_ate`, gravada por update condicional no
 * `updated_at` lido; a rodada a apaga ao gravar o cursor dela.
 */
type Linha = Record<string, unknown>;
const h = vi.hoisted(() => ({
  tabela: [] as Linha[],
  updates: [] as Array<{ payload: Linha; filtros: Record<string, unknown> }>,
  selects: [] as Array<Record<string, unknown>>,
  rodadas: [] as Array<{ id: string; teto: unknown; opcoes?: { prazo?: number } }>,
  autoriza: true,
  rodadaLanca: null as string | null,
  aposSelect: null as null | (() => void),
  /** Quanto o relógio anda a cada rodada dublada (ms). */
  avancoPorRodada: 0,
  /** Status que a rodada dublada devolve, por id de importação (padrão: rodando). */
  statusDaRodada: {} as Record<string, string>,
  /** A rodada dublada anda o cursor na tabela (como a real), apagando a trava. */
  avancaCursor: false,
  gravacoes: 0,
}));

vi.mock("@/lib/auth/cron-auth", () => ({ autorizaCron: () => h.autoriza }));
vi.mock("@/lib/logger", () => ({ logger: { warn: vi.fn(), error: vi.fn(), info: vi.fn() } }));
const auditEspiao = vi.hoisted(() => vi.fn());
vi.mock("@/lib/audit", () => ({ audit: auditEspiao }));
vi.mock("@/lib/channels/historico/rodada", () => ({
  TETO_PADRAO: { conversas: 3, mensagens: 300, chamadas: 20 },
  rodarUmaRodada: vi.fn(
    async (_admin: unknown, id: string, teto: unknown, opcoes?: { prazo?: number }) => {
      h.rodadas.push({ id, teto, opcoes });
      if (h.avancoPorRodada) vi.setSystemTime(Date.now() + h.avancoPorRodada);
      if (h.avancaCursor) {
        const l = h.tabela.find((x) => x.id === id)!;
        const c = l.cursor as { indiceConversa: number; offsetMensagens: number; desde?: number };
        l.cursor = { indiceConversa: c.indiceConversa + 3, offsetMensagens: 0, desde: c.desde };
        l.updated_at = `2026-10-20T11:00:${String(++h.gravacoes).padStart(2, "0")}.000Z`;
        const fim = h.statusDaRodada[id];
        if (fim && fim !== "rodando") l.status = fim;
      }
      if (h.rodadaLanca) throw new Error(h.rodadaLanca);
      return { status: h.statusDaRodada[id] ?? "rodando", gravadas: 1, existentes: 0 };
    },
  ),
}));
// Os passos da queda (Spec 32) têm o próprio teste: aqui só importa que o cron os chame
// e que a falha de um deles não tire as rodadas.
const quedasEspiao = vi.hoisted(() => ({
  abrir: vi.fn(async () => ({ criadas: 0 })),
  preparar: vi.fn(async () => ({ promovidas: 0, canceladas: 0 })),
  operantes: vi.fn(async () => [] as string[]),
}));
vi.mock("@/lib/channels/historico/quedas", () => ({
  abrirRecuperacoesDasQuedas: quedasEspiao.abrir,
  prepararRecuperacoesAguardando: quedasEspiao.preparar,
  organizacoesOperantes: quedasEspiao.operantes,
}));
// A mídia do histórico (#87) tem o próprio teste (historico-midia-drenagem): aqui só
// importa que o cron a chame DEPOIS das rodadas, com o prazo, e que falha dela não tire a resposta.
const midiaEspiao = vi.hoisted(() => ({
  backfill: vi.fn(async (_admin: unknown) => ({
    organizacoes: 0,
    marcadas: 0,
    erros: [] as unknown[],
  })),
  drenar: vi.fn(async (_admin: unknown, _opcoes: { prazo?: number }) => ({ baixadas: 0 })),
  ordem: [] as string[],
}));
vi.mock("@/lib/channels/historico/midia", () => ({
  prepararBackfillDeMidia: midiaEspiao.backfill,
  drenarMidiasPendentes: midiaEspiao.drenar,
}));
// O pareamento (Spec 32 / #87): só a passagem finalizada importa aqui. Dublê fiel ao real: só
// `concluida`/`erro` passam pelo RPC; qualquer outro status volta como veio.
const pareamentoEspiao = vi.hoisted(() => ({
  finalizar: vi.fn(async (_admin: unknown, _org: string, _id: string, status: string) => status),
  preparar: vi.fn(async (_admin: unknown, _org: string) => 0),
}));
vi.mock("@/lib/channels/historico/pareamento", () => ({
  finalizarPassagemDoPareamento: pareamentoEspiao.finalizar,
  prepararPareamentosAguardando: pareamentoEspiao.preparar,
}));
vi.mock("@/lib/channels/historico/avisos-da-queda", () => ({
  fecharAvisosDeClienteRespondido: vi.fn(async () => 0),
}));
vi.mock("@/lib/supabase/admin", () => ({
  createAdminClient: () => ({
    from: (t: string) => {
      if (t !== "importacoes_de_historico") throw new Error(`tabela inesperada: ${t}`);
      const consulta = (op: "select" | "update", payload?: Linha, colunas?: string) => {
        const filtros: Record<string, unknown> = {};
        const rodar = async () => {
          const alvo = h.tabela.filter((l) =>
            Object.entries(filtros).every(([k, v]) =>
              k === "organizations.status" ? true : l[k] === v,
            ),
          );
          if (op === "update") {
            h.updates.push({ payload: payload!, filtros: { ...filtros } });
            alvo.forEach((l) => Object.assign(l, payload));
            return { data: alvo.map((l) => ({ id: l.id })), error: null };
          }
          h.selects.push({ ...filtros });
          // Projeta como o PostgREST: só volta o que o `.select()` pediu (o embed `a:b!inner(..)` é `a`).
          const pedidas = colunas?.split(",").map((c) => c.trim().split(":")[0] ?? "");
          const copia = alvo.map((l) =>
            pedidas
              ? Object.fromEntries(pedidas.filter((c) => c in l).map((c) => [c, l[c]]))
              : { ...l },
          );
          h.aposSelect?.();
          return { data: copia, error: null };
        };
        const q: Record<string, unknown> = {
          select: () => q,
          eq: (k: string, v: unknown) => {
            filtros[k] = v;
            return q;
          },
          order: () => q,
          limit: () => q,
          then: (res: (v: unknown) => unknown, rej: (e: unknown) => unknown) =>
            rodar().then(res, rej),
        };
        return q;
      };
      return {
        select: (c?: string) => consulta("select", undefined, c),
        update: (p: Linha) => consulta("update", p),
      };
    },
  }),
}));

const { GET } = await import("@/app/api/v1/cron/historico-import/route");
const { MARGEM_PARA_CHAMADA_MS, PASSADAS_POR_CHAMADA, PRAZO_DA_CHAMADA_MS, RESERVA_DA_MIDIA_MS } =
  await import("@/lib/channels/historico/prazo");
const chamar = () => GET(new Request("http://localhost/api/v1/cron/historico-import") as never);
const linha = (id: string, extra: Linha = {}): Linha => ({
  id,
  organization_id: "org",
  channel_session_id: `s-${id}`,
  status: "rodando",
  cursor: { indiceConversa: 2, offsetMensagens: 0, desde: 1 },
  updated_at: "2026-10-20T10:00:00.000Z",
  organizations: { status: "active" },
  ...extra,
});

beforeEach(() => {
  h.tabela = [];
  h.updates.length = 0;
  h.selects.length = 0;
  h.rodadas.length = 0;
  h.autoriza = true;
  h.rodadaLanca = null;
  h.aposSelect = null;
  h.avancoPorRodada = 0;
  h.statusDaRodada = {};
  h.avancaCursor = false;
  h.gravacoes = 0;
  midiaEspiao.backfill.mockClear();
  midiaEspiao.drenar.mockClear();
  midiaEspiao.ordem.length = 0;
  auditEspiao.mockReset();
  pareamentoEspiao.finalizar.mockClear();
  vi.useRealTimers();
});

describe("cron da importação do histórico (#999)", () => {
  it("um passo da queda que falha não para as rodadas", async () => {
    quedasEspiao.abrir.mockRejectedValueOnce(new Error("event_log fora do ar"));
    h.tabela = [linha("a")];
    const r = await chamar();
    expect(r.status).toBe(200);
    expect(quedasEspiao.abrir).toHaveBeenCalledTimes(1);
    expect(h.rodadas.map((x) => x.id)).toEqual(["a"]);
  });

  it("sem segredo é 403 e não varre nada", async () => {
    h.autoriza = false;
    expect((await chamar()).status).toBe(403);
    expect(h.selects).toEqual([]);
    expect(h.rodadas).toEqual([]);
  });

  it("roda UMA rodada de cada importação rodando, com o teto padrão", async () => {
    h.tabela = [
      linha("a"),
      linha("b"),
      linha("c", { status: "previa" }),
      linha("d", { status: "concluida" }),
    ];
    const r = await chamar();
    expect(r.status).toBe(200);
    expect(h.rodadas.map((x) => x.id)).toEqual(["a", "b"]);
    expect(h.rodadas[0]!.teto).toEqual({ conversas: 3, mensagens: 300, chamadas: 20 });
    expect(h.selects[0]).toMatchObject({ status: "rodando" });
    expect((await r.json()).data).toMatchObject({ rodadas: 2 });
  });

  it("a rodada recebe o prazo da chamada, e o curl do agendador espera mais que ele, com folga", async () => {
    h.tabela = [linha("a")];
    const inicio = Date.now();
    await chamar();
    const prazo = h.rodadas[0]!.opcoes?.prazo;
    expect(typeof prazo).toBe("number");
    expect(prazo!).toBeGreaterThan(inicio);
    expect(prazo!).toBeLessThanOrEqual(Date.now() + PRAZO_DA_CHAMADA_MS);

    const entrypoint = readFileSync("docker/scheduler/entrypoint.sh", "utf8");
    const job = entrypoint.match(/^[^#\n]*\|(\d+)\|api\/v1\/cron\/historico-import$/m);
    expect(job).not.toBeNull();
    // folga para as gravações no banco depois da última chamada ao canal
    expect(Number(job![1]) * 1000).toBeGreaterThanOrEqual(PRAZO_DA_CHAMADA_MS + 15_000);
  });

  it("sem tempo para uma chamada ao canal, não começa outra rodada nem trava a importação", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    h.tabela = [linha("a"), linha("b")];
    // a primeira rodada deixa menos de uma chamada de tempo pela frente
    h.avancoPorRodada = PRAZO_DA_CHAMADA_MS - MARGEM_PARA_CHAMADA_MS + 1;
    await chamar();
    expect(h.rodadas.map((x) => x.id)).toEqual(["a"]);
    expect(h.updates.map((u) => u.filtros.id)).toEqual(["a"]);
  });

  it("a margem para uma chamada é o teto padrão do cliente do WAHA, e cabe o download", async () => {
    const { TETO_PADRAO_MS } = await vi.importActual<typeof ClienteWaha>("@/lib/waha/client");
    const { TETO_DO_DOWNLOAD_MS } = await import("@/lib/channels/historico/prazo");
    expect(MARGEM_PARA_CHAMADA_MS).toBe(TETO_PADRAO_MS);
    expect(TETO_DO_DOWNLOAD_MS).toBeLessThanOrEqual(MARGEM_PARA_CHAMADA_MS);
  });

  it("trava antes de rodar: update condicional no updated_at lido, com trava_ate no cursor", async () => {
    h.tabela = [linha("a")];
    await chamar();
    const trava = h.updates[0]!;
    expect(trava.filtros).toMatchObject({
      id: "a",
      organization_id: "org",
      status: "rodando",
      updated_at: "2026-10-20T10:00:00.000Z",
    });
    expect(trava.payload.cursor).toMatchObject({ indiceConversa: 2, offsetMensagens: 0, desde: 1 });
    expect(Date.parse((trava.payload.cursor as { trava_ate: string }).trava_ate)).toBeGreaterThan(
      Date.now(),
    );
  });

  it("importação com trava vigente fica de fora; trava vencida é retomada", async () => {
    const futuro = new Date(Date.now() + 60_000).toISOString();
    const passado = new Date(Date.now() - 60_000).toISOString();
    h.tabela = [
      linha("presa", { cursor: { indiceConversa: 0, offsetMensagens: 0, trava_ate: futuro } }),
      linha("vencida", { cursor: { indiceConversa: 0, offsetMensagens: 0, trava_ate: passado } }),
    ];
    await chamar();
    expect(h.rodadas.map((x) => x.id)).toEqual(["vencida"]);
  });

  it("quem perde a trava (outra execução gravou antes) não roda", async () => {
    h.tabela = [linha("a")];
    // Outra execução travou a linha entre a leitura e a trava: o updated_at não bate.
    h.aposSelect = () => {
      h.tabela[0]!.updated_at = "2026-10-20T10:00:05.000Z";
    };
    await chamar();
    expect(h.rodadas).toEqual([]);
  });

  it("o FIM da importação audita (concluída ou erro); rodada que só anda o cursor não", async () => {
    h.tabela = [linha("a"), linha("b"), linha("c")];
    h.statusDaRodada = { a: "concluida", b: "erro" };
    await chamar();
    expect(
      auditEspiao.mock.calls.map(([e]) => [e.action, e.resourceId, e.metadata?.importacao_id]),
    ).toEqual([
      ["channel.historico_import_completed", "s-a", "a"],
      ["channel.historico_import_failed", "s-b", "b"],
    ]);
    expect(auditEspiao.mock.calls.every(([e]) => e.organizationId === "org")).toBe(true);
  });

  it("depois das rodadas, marca o backfill e drena a mídia do histórico com o prazo da chamada (#87)", async () => {
    h.tabela = [linha("a")];
    midiaEspiao.backfill.mockImplementation(
      async () => (
        midiaEspiao.ordem.push("backfill"),
        { organizacoes: 1, marcadas: 4, erros: [] as unknown[] }
      ),
    );
    midiaEspiao.drenar.mockImplementation(
      async () => (midiaEspiao.ordem.push("drenar"), { baixadas: 3 }),
    );
    // só a leitura do lote: depois de cada rodada a linha é relida (vazão)
    h.aposSelect = () => {
      if (!midiaEspiao.ordem.includes("rodadas-lidas")) midiaEspiao.ordem.push("rodadas-lidas");
    };

    const r = await chamar();

    expect(midiaEspiao.ordem).toEqual(["rodadas-lidas", "backfill", "drenar"]);
    expect(h.rodadas.map((x) => x.id)).toEqual(["a"]);
    const opcoes = midiaEspiao.drenar.mock.calls[0]![1];
    expect(opcoes.prazo).toBe(h.rodadas[0]!.opcoes!.prazo); // o MESMO prazo da chamada
    expect((await r.json()).data.midia).toEqual({
      marcadas: 4,
      erros_do_backfill: 0,
      drenagem: { baixadas: 3 },
    });
  });

  it("sem rodada rodando a drenagem ainda anda (a importação ao parear não tem rodada)", async () => {
    h.tabela = [];
    await chamar();
    expect(midiaEspiao.drenar).toHaveBeenCalledTimes(1);
  });

  it("backfill e drenagem são passos INDEPENDENTES: o backfill que lança não impede a drenagem (revisão do PR #88)", async () => {
    h.tabela = [linha("a")];
    midiaEspiao.backfill.mockRejectedValueOnce(new Error("organizations fora do ar"));

    const r = await chamar();

    expect(r.status).toBe(200);
    expect(midiaEspiao.drenar).toHaveBeenCalledTimes(1);
    expect(h.rodadas.map((x) => x.id)).toEqual(["a"]);
  });

  it("erro do backfill em UMA empresa aparece na resposta e a drenagem segue", async () => {
    midiaEspiao.backfill.mockResolvedValueOnce({
      organizacoes: 2,
      marcadas: 7,
      erros: [{ organizationId: "org-x", erro: "boom" }],
    });
    const r = await chamar();
    expect((await r.json()).data.midia).toMatchObject({ marcadas: 7, erros_do_backfill: 1 });
    expect(midiaEspiao.drenar).toHaveBeenCalledTimes(1);
  });

  it("a mídia que falha não derruba a resposta nem as rodadas", async () => {
    h.tabela = [linha("a")];
    midiaEspiao.drenar.mockRejectedValueOnce(new Error("messages fora do ar"));
    const r = await chamar();
    expect(r.status).toBe(200);
    expect(h.rodadas.map((x) => x.id)).toEqual(["a"]);
  });

  it("rodada que lança não derruba o lote", async () => {
    h.tabela = [linha("a"), linha("b")];
    h.rodadaLanca = "importacao_leitura: caiu";
    const r = await chamar();
    expect(r.status).toBe(200);
    expect(h.rodadas.map((x) => x.id)).toEqual(["a", "b"]);
    expect((await r.json()).data).toMatchObject({ falhas: 2 });
  });
  describe("vazão: rodadas encadeadas enquanto sobra tempo (Locktec, 04/12: 3 conversas por minuto)", () => {
    it("com tempo sobrando, roda a mesma importação de novo, alternando entre elas", async () => {
      vi.useFakeTimers({ toFake: ["Date"] });
      h.tabela = [linha("a"), linha("b")];
      h.avancaCursor = true;
      h.avancoPorRodada = 2_000;
      const inicio = Date.now();

      const r = await chamar();

      // Passadas extras só começam com prazo - reserva da mídia - agora >= margem.
      expect(h.rodadas.map((x) => x.id)).toEqual(["a", "b", "a", "b", "a", "b"]);
      const prazo = inicio + PRAZO_DA_CHAMADA_MS;
      expect(h.rodadas.slice(0, 2).map((x) => x.opcoes?.prazo)).toEqual([prazo, prazo]);
      expect(new Set(h.rodadas.slice(2).map((x) => x.opcoes?.prazo))).toEqual(
        new Set([prazo - RESERVA_DA_MIDIA_MS]),
      );
      expect((await r.json()).data).toMatchObject({ rodadas: 6 });
    });

    it("toda rodada extra trava de novo, pelo updated_at que a rodada anterior gravou", async () => {
      vi.useFakeTimers({ toFake: ["Date"] });
      h.tabela = [linha("a")];
      h.avancaCursor = true;
      h.avancoPorRodada = 2_000;

      await chamar();

      const travas = h.updates.filter(
        (u) => (u.payload.cursor as { trava_ate?: string } | undefined)?.trava_ate,
      );
      expect(travas.length).toBe(h.rodadas.length);
      expect(travas[1]!.filtros).toMatchObject({
        id: "a",
        status: "rodando",
        updated_at: "2026-10-20T11:00:01.000Z",
      });
    });

    it("a drenagem da mídia fica com a reserva: as extras não comem o tempo dela", async () => {
      vi.useFakeTimers({ toFake: ["Date"] });
      h.tabela = [linha("a")];
      h.avancaCursor = true;
      h.avancoPorRodada = 4_000;
      let folgaNaDrenagem = 0;
      midiaEspiao.drenar.mockImplementationOnce(async (_admin, opcoes) => {
        folgaNaDrenagem = opcoes.prazo! - Date.now();
        return { baixadas: 0 };
      });

      await chamar();

      expect(h.rodadas.length).toBeGreaterThan(1);
      expect(folgaNaDrenagem).toBeGreaterThanOrEqual(RESERVA_DA_MIDIA_MS - h.avancoPorRodada);
      expect(RESERVA_DA_MIDIA_MS).toBeGreaterThan(MARGEM_PARA_CHAMADA_MS);
    });

    it("rodada que não anda o cursor não se repete na mesma chamada", async () => {
      vi.useFakeTimers({ toFake: ["Date"] });
      h.tabela = [linha("a")];
      h.avancoPorRodada = 1_000; // a dublada não anda o cursor
      await chamar();
      expect(h.rodadas.map((x) => x.id)).toEqual(["a"]);
    });

    it("importação que terminou (ou foi cancelada) na rodada não roda de novo", async () => {
      vi.useFakeTimers({ toFake: ["Date"] });
      h.tabela = [linha("a"), linha("b")];
      h.avancaCursor = true;
      h.avancoPorRodada = 1_000;
      h.statusDaRodada = { a: "concluida" };
      await chamar();
      expect(h.rodadas.filter((x) => x.id === "a")).toHaveLength(1);
      expect(h.rodadas.filter((x) => x.id === "b").length).toBeGreaterThan(1);
    });

    it("rodadas instantâneas param no teto de passadas, não num laço sem fim", async () => {
      h.tabela = [linha("a")];
      h.avancaCursor = true;
      await chamar();
      expect(h.rodadas).toHaveLength(PASSADAS_POR_CHAMADA);
    });

    it("importação do pareamento: TODA rodada, as extras também, passa pela finalização da passagem", async () => {
      vi.useFakeTimers({ toFake: ["Date"] });
      h.tabela = [linha("p", { origem: "pareamento" })];
      h.avancaCursor = true;
      h.avancoPorRodada = 2_000;
      await chamar();
      // A releitura entre as rodadas precisa devolver `origem`; sem ela a rodada extra
      // pularia a finalização e a passagem concluída nunca seria reagendada.
      expect(h.rodadas.length).toBeGreaterThan(1);
      expect(pareamentoEspiao.finalizar).toHaveBeenCalledTimes(h.rodadas.length);
    });

    it("importação comum não passa pela finalização do pareamento", async () => {
      vi.useFakeTimers({ toFake: ["Date"] });
      h.tabela = [linha("a")];
      h.avancaCursor = true;
      h.avancoPorRodada = 2_000;
      await chamar();
      expect(h.rodadas.length).toBeGreaterThan(1);
      expect(pareamentoEspiao.finalizar).not.toHaveBeenCalled();
    });

    it("pareamento que a finalização reagenda (volta a rodando) segue andando e não audita o fim", async () => {
      vi.useFakeTimers({ toFake: ["Date"] });
      h.tabela = [linha("p", { origem: "pareamento" })];
      h.avancaCursor = true;
      h.avancoPorRodada = 2_000;
      h.statusDaRodada = { p: "concluida" };
      // O RPC real devolve a importação a `rodando` na tabela e responde o novo estado.
      pareamentoEspiao.finalizar.mockImplementation(async (_a, _o, id) => {
        h.tabela.find((x) => x.id === id)!.status = "rodando";
        return "rodando";
      });
      await chamar();
      // A passagem concluída foi reagendada: a importação continua `rodando` e anda de novo.
      expect(h.rodadas.length).toBeGreaterThan(1);
      expect(auditEspiao).not.toHaveBeenCalled();
      pareamentoEspiao.finalizar.mockImplementation(async (_a, _o, _i, status) => status);
    });
  });
});
