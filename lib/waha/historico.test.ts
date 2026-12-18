/**
 * Importação do histórico (fork Axis) — o que se prende aqui:
 *   - a mensagem do GOWS (formato medido em produção, 2026-10-02) vira a MESMA
 *     identidade e o MESMO `external_id` que o webhook gravaria;
 *   - a rodada respeita a janela de dias, pula grupo e não morre por um chat;
 *   - as rodadas param quando o celular termina de entregar;
 *   - só o pareamento (QR → WORKING) dispara, e só com a feature ligada.
 * O lado do banco (gatilhos silenciados) é `tests/invariants/importacao-de-historico-wa-nao-dispara-efeitos.test.ts`.
 */
import type { SupabaseClient } from "@supabase/supabase-js";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/audit", () => ({ audit: vi.fn(async () => {}) }));

import type { WahaPayload } from "./envelope";
import {
  FATOR_DA_PAUSA,
  PAUSA_MAXIMA_ENTRE_LOTES_MS,
  PAUSA_MINIMA_ENTRE_LOTES_MS,
  diasDeHistoricoDoAmbiente,
  importarEmRodadas,
  importarHistoricoDaSessao,
  paraLinhaDeHistorico,
  registrarStatusParaHistorico,
  type LinhaDeHistorico,
} from "./historico";

const LID = "107563345567837";
const CHAT_DA_LISTA = "558587813683@c.us";
const AGORA = new Date("2026-10-02T16:00:00Z");
const TS = Math.floor(Date.parse("2026-10-01T12:00:00Z") / 1000);

function gowsInbound(over: Partial<WahaPayload> = {}): WahaPayload {
  return {
    id: `false_${LID}@lid_3A110EB7F31A739DA715`,
    timestamp: TS,
    from: `${LID}@lid`,
    fromMe: false,
    body: "Chegando",
    to: null,
    hasMedia: false,
    media: null,
    ack: 2,
    _data: { Info: { PushName: "Esposa" }, Message: { conversation: "Chegando" } },
    ...over,
  } as WahaPayload;
}

function gowsOutbound(over: Partial<WahaPayload> = {}): WahaPayload {
  return gowsInbound({
    id: `true_${LID}@lid_3A1DB91B7554F20CC3FD`,
    fromMe: true,
    body: "Tô no polo da parangaba",
    _data: {
      Info: { PushName: "Davi Guerreiro" },
      Message: { extendedTextMessage: { text: "x" } },
    },
    ...over,
  } as Partial<WahaPayload>);
}

describe("paraLinhaDeHistorico — mesma identidade do webhook", () => {
  it("inbound GOWS: lid da mensagem + telefone da lista, id completo, nome do PushName", () => {
    expect(paraLinhaDeHistorico(gowsInbound(), CHAT_DA_LISTA)).toMatchObject({
      chat_id: `${LID}@lid`,
      kind: "lid",
      lid: LID,
      phone: "+5585987813683",
      notify: "Esposa",
      external_id: `false_${LID}@lid_3A110EB7F31A739DA715`,
      direction: "inbound",
      type: "text",
      body: "Chegando",
      sent_at: "2026-10-01T12:00:00.000Z",
      preview: "Chegando",
    });
  });

  it("outbound (fromMe): chat pelo id, external_id BARE e nunca o nome do operador", () => {
    const linha = paraLinhaDeHistorico(gowsOutbound(), CHAT_DA_LISTA) as LinhaDeHistorico;
    expect(linha.direction).toBe("outbound");
    expect(linha.external_id).toBe("3A1DB91B7554F20CC3FD");
    expect(linha.chat_id).toBe(`${LID}@lid`);
    expect(linha.notify).toBeNull();
  });

  it("foto sem legenda do GOWS vira image com preview, não texto vazio", () => {
    const linha = paraLinhaDeHistorico(
      gowsInbound({
        body: null,
        hasMedia: true,
        _data: { Message: { imageMessage: {} } },
      } as Partial<WahaPayload>),
      CHAT_DA_LISTA,
    );
    expect(linha).toMatchObject({ type: "image", body: null, preview: "[image]" });
  });

  it("descarta grupo, evento vazio e mensagem sem id ou sem data", () => {
    expect(
      paraLinhaDeHistorico(
        gowsInbound({ from: "120363000000000000@g.us" }),
        "120363000000000000@g.us",
      ),
    ).toBeNull();
    expect(
      paraLinhaDeHistorico(
        gowsInbound({ body: null, _data: {} } as Partial<WahaPayload>),
        CHAT_DA_LISTA,
      ),
    ).toBeNull();
    expect(
      paraLinhaDeHistorico(gowsInbound({ id: null } as Partial<WahaPayload>), CHAT_DA_LISTA),
    ).toBeNull();
    expect(
      paraLinhaDeHistorico(gowsInbound({ timestamp: null } as Partial<WahaPayload>), CHAT_DA_LISTA),
    ).toBeNull();
  });

  it("chat por telefone: o número vem do próprio chatId", () => {
    const linha = paraLinhaDeHistorico(
      gowsInbound({ from: "558599990000@c.us", id: "false_558599990000@c.us_ABC" }),
      "558599990000@c.us",
    );
    expect(linha).toMatchObject({ kind: "phone", phone: "+5585999990000", lid: null });
  });
});

function adminFalso(
  resposta: (linhas: LinhaDeHistorico[]) => unknown = (l) => ({
    inseridas: l.length,
    duplicadas: 0,
    ignoradas: 0,
  }),
) {
  const lotes: LinhaDeHistorico[][] = [];
  const admin = {
    rpc: vi.fn(async (nome: string, args: { p_mensagens: LinhaDeHistorico[] }) => {
      expect(nome).toBe("fn_importar_historico_wa");
      lotes.push(args.p_mensagens);
      return { data: resposta(args.p_mensagens), error: null };
    }),
  } as unknown as SupabaseClient;
  return { admin, lotes };
}

const sessao = { id: "s-1", organization_id: "o-1", waha_session_name: "org_x" };
const DIA = 86_400;
const agoraS = Math.floor(AGORA.getTime() / 1000);

describe("importarHistoricoDaSessao — uma rodada", () => {
  it("percorre só a janela, pula grupo, conta o chat que falhou e grava em lote", async () => {
    const chats = [
      { chatId: CHAT_DA_LISTA, ultimaEm: agoraS - DIA },
      { chatId: "120363000000000000@g.us", ultimaEm: agoraS - 2 * DIA },
      { chatId: "558511112222@c.us", ultimaEm: agoraS - 3 * DIA },
      { chatId: "558533334444@c.us", ultimaEm: agoraS - 40 * DIA },
    ];
    const client = {
      listarChats: vi.fn(async (_s: string, p: { offset: number }) =>
        p.offset === 0 ? chats : [],
      ),
      listarMensagensDoChat: vi.fn(async (_s: string, chatId: string, p: { desde: number }) => {
        expect(p.desde).toBe(agoraS - 30 * DIA);
        if (chatId === "558511112222@c.us") throw new Error("waha_chat_messages_500");
        return [gowsInbound(), gowsOutbound(), { id: 123 }];
      }),
    };
    const { admin, lotes } = adminFalso();

    const r = await importarHistoricoDaSessao({ admin, client }, sessao, {
      dias: 30,
      agora: AGORA,
    });

    expect(client.listarMensagensDoChat.mock.calls.map((c) => c[1])).toEqual([
      CHAT_DA_LISTA,
      "558511112222@c.us",
    ]);
    expect(r).toEqual({
      chats: 2,
      mensagensLidas: 3,
      inseridas: 2,
      duplicadas: 0,
      ignoradas: 0,
      falhas: 1,
    });
    expect(lotes).toHaveLength(1);
    expect(lotes[0]!.map((l) => l.direction)).toEqual(["inbound", "outbound"]);
  });

  it("erro do BANCO aborta a rodada (é sistêmico, não de um chat)", async () => {
    const client = {
      listarChats: vi.fn(async () => [{ chatId: CHAT_DA_LISTA, ultimaEm: agoraS }]),
      listarMensagensDoChat: vi.fn(async () => [gowsInbound()]),
    };
    const admin = {
      rpc: vi.fn(async () => ({ data: null, error: { message: "historico_sessao_fora_da_org" } })),
    } as unknown as SupabaseClient;
    await expect(
      importarHistoricoDaSessao({ admin, client }, sessao, { dias: 30, agora: AGORA }),
    ).rejects.toThrow(/historico_lote/);
  });
});

describe("importarHistoricoDaSessao — freio por lote", () => {
  /** N mensagens distintas num só chat, dentro da janela. */
  function clienteComMensagens(n: number) {
    const mensagens = Array.from({ length: n }, (_, i) =>
      gowsInbound({ id: `false_${LID}@lid_ID${String(i).padStart(6, "0")}` }),
    );
    return {
      listarChats: vi.fn(async (_s: string, p: { offset: number }) =>
        p.offset === 0 ? [{ chatId: CHAT_DA_LISTA, ultimaEm: agoraS }] : [],
      ),
      listarMensagensDoChat: vi.fn(async (_s: string, _c: string, p: { offset: number }) =>
        mensagens.slice(p.offset, p.offset + 200),
      ),
    };
  }

  /** Relógio falso: o banco "demora" `ms` por lote, e `esperar` soma a pausa pedida. */
  function relogioFalso(msDoBancoPorLote: number, soDuplicadas = false) {
    let t = 0;
    const pausas: number[] = [];
    const lotes: LinhaDeHistorico[][] = [];
    const admin = {
      rpc: vi.fn(async (_nome: string, args: { p_mensagens: LinhaDeHistorico[] }) => {
        t += msDoBancoPorLote;
        lotes.push(args.p_mensagens);
        const n = args.p_mensagens.length;
        return {
          data: soDuplicadas
            ? { inseridas: 0, duplicadas: n, ignoradas: 0 }
            : { inseridas: n, duplicadas: 0, ignoradas: 0 },
          error: null,
        };
      }),
    } as unknown as SupabaseClient;
    return {
      admin,
      lotes,
      pausas,
      relogio: () => t,
      esperar: async (ms: number) => {
        pausas.push(ms);
        t += ms;
      },
    };
  }

  async function rodar(n: number, msDoBanco: number, soDuplicadas = false) {
    const f = relogioFalso(msDoBanco, soDuplicadas);
    await importarHistoricoDaSessao(
      { admin: f.admin, client: clienteComMensagens(n), esperar: f.esperar, relogio: f.relogio },
      sessao,
      { dias: 30, agora: AGORA },
    );
    return f;
  }

  it("grava em lotes de no máximo 100 linhas", async () => {
    const f = await rodar(250, 10);
    expect(f.lotes.map((l) => l.length)).toEqual([100, 100, 50]);
  });

  it("espera entre um lote e o próximo, e não depois do último", async () => {
    const f = await rodar(250, 10);
    expect(f.lotes).toHaveLength(3);
    expect(f.pausas).toHaveLength(2);
  });

  it("banco rápido: a pausa é o piso", async () => {
    const f = await rodar(250, 10);
    expect(f.pausas).toEqual([PAUSA_MINIMA_ENTRE_LOTES_MS, PAUSA_MINIMA_ENTRE_LOTES_MS]);
  });

  it("banco lento: a pausa cresce com o tempo do lote (a importação desacelera sozinha)", async () => {
    const f = await rodar(250, 1_000);
    expect(f.pausas).toEqual([1_000 * FATOR_DA_PAUSA, 1_000 * FATOR_DA_PAUSA]);
  });

  it("a pausa nunca passa do teto, mesmo com o banco travado", async () => {
    const f = await rodar(250, 60_000);
    expect(f.pausas).toEqual([PAUSA_MAXIMA_ENTRE_LOTES_MS, PAUSA_MAXIMA_ENTRE_LOTES_MS]);
  });

  it("lote completo que é o último da rodada não espera (fronteira de 100 e de 200)", async () => {
    expect((await rodar(100, 10)).pausas).toEqual([]);
    expect((await rodar(200, 10)).pausas).toHaveLength(1);
  });

  it("lote só de duplicadas também pausa: a função ainda consulta e atualiza contato por linha", async () => {
    const f = await rodar(250, 10, true);
    expect(f.lotes).toHaveLength(3);
    expect(f.pausas).toEqual([PAUSA_MINIMA_ENTRE_LOTES_MS, PAUSA_MINIMA_ENTRE_LOTES_MS]);
  });

  it("a pausa vem ENTRE os lotes: lote, pausa, lote, pausa, lote", async () => {
    const eventos: string[] = [];
    const f = relogioFalso(10);
    const rpc = (f.admin as unknown as { rpc: (...a: unknown[]) => Promise<unknown> }).rpc;
    (f.admin as unknown as { rpc: unknown }).rpc = vi.fn(async (...a: unknown[]) => {
      eventos.push("lote");
      return rpc(...a);
    });
    await importarHistoricoDaSessao(
      {
        admin: f.admin,
        client: clienteComMensagens(250),
        esperar: async (ms: number) => {
          eventos.push("pausa");
          await f.esperar(ms);
        },
        relogio: f.relogio,
      },
      sessao,
      { dias: 30, agora: AGORA },
    );
    expect(eventos).toEqual(["lote", "pausa", "lote", "pausa", "lote"]);
  });

  it("não tem pausa quando cabe num lote só", async () => {
    const f = await rodar(40, 10);
    expect(f.pausas).toEqual([]);
  });
});

describe("importarEmRodadas", () => {
  it("para depois de duas rodadas seguidas sem nada novo", async () => {
    let chamada = 0;
    const client = {
      listarChats: vi.fn(async (_s: string, p: { offset: number }) =>
        p.offset === 0 ? [{ chatId: CHAT_DA_LISTA, ultimaEm: null }] : [],
      ),
      listarMensagensDoChat: vi.fn(async () => [gowsInbound()]),
    };
    const inseridasPorRodada = [1, 3, 0, 0, 5];
    const { admin } = adminFalso(() => ({
      inseridas: inseridasPorRodada[chamada++] ?? 0,
      duplicadas: 0,
      ignoradas: 0,
    }));
    const esperas: number[] = [];

    const r = await importarEmRodadas(
      { admin, client, esperar: async (ms) => void esperas.push(ms) },
      sessao,
      365,
      { primeiraEsperaMs: 10, intervaloMs: 20, maxRodadas: 12, rodadasQuietasParaParar: 2 },
    );

    expect(r).toEqual({ rodadas: 4, inseridas: 4 });
    expect(esperas).toEqual([10, 20, 20, 20]);
  });
});

describe("disparo e configuração", () => {
  afterEach(() => vi.unstubAllEnvs());

  it("a confirmação WORKING procura o QR persistido em vez de depender deste processo", async () => {
    vi.stubEnv("WAHA_HISTORY_IMPORT_DAYS", "365");
    const rpc = vi.fn().mockResolvedValue({ data: true, error: null });
    const admin = { rpc } as unknown as SupabaseClient;
    expect(await registrarStatusParaHistorico(admin, sessao, "WORKING")).toBe(true);
    expect(rpc).toHaveBeenCalledWith("fn_agendar_historico_do_pareamento", {
      p_org: sessao.organization_id,
      p_sessao: sessao.id,
      p_status: "WORKING",
      p_dias: 365,
    });
  });

  it("WAHA_HISTORY_IMPORT_DAYS: só inteiro positivo liga, com teto", () => {
    expect(diasDeHistoricoDoAmbiente("365")).toBe(365);
    expect(diasDeHistoricoDoAmbiente("")).toBe(0);
    expect(diasDeHistoricoDoAmbiente("0")).toBe(0);
    expect(diasDeHistoricoDoAmbiente("-5")).toBe(0);
    expect(diasDeHistoricoDoAmbiente("abc")).toBe(0);
    expect(diasDeHistoricoDoAmbiente("1.5")).toBe(0);
    expect(diasDeHistoricoDoAmbiente("99999")).toBe(3650);
  });

  it("WORKING sem QR persistido (restart) não dispara", async () => {
    vi.stubEnv("WAHA_HISTORY_IMPORT_DAYS", "365");
    const rpc = vi.fn().mockResolvedValue({ data: false, error: null });
    const admin = { rpc } as unknown as SupabaseClient;
    await expect(
      registrarStatusParaHistorico(admin, { ...sessao, id: "restart" }, "WORKING"),
    ).resolves.toBe(false);
    expect(rpc).toHaveBeenCalledOnce();
  });

  it("QR → WORKING com a feature desligada não dispara", async () => {
    vi.stubEnv("WAHA_HISTORY_IMPORT_DAYS", "0");
    const { admin } = adminFalso();
    await registrarStatusParaHistorico(
      admin,
      { ...sessao, id: "desligada" },
      "SCAN_QR_CODE",
      1_000,
    );
    await expect(
      registrarStatusParaHistorico(admin, { ...sessao, id: "desligada" }, "WORKING", 2_000),
    ).resolves.toBe(false);
    expect(admin.rpc).not.toHaveBeenCalled();
  });

  it("QR vencido é recusado pela autoridade temporal do banco", async () => {
    vi.stubEnv("WAHA_HISTORY_IMPORT_DAYS", "365");
    vi.stubEnv("WAHA_API_BASE_URL", "http://wa-ha:3000");
    vi.stubEnv("WAHA_API_KEY", "k");
    const rpc = vi.fn().mockResolvedValue({ data: false, error: null });
    const admin = { rpc } as unknown as SupabaseClient;
    await expect(
      registrarStatusParaHistorico(admin, { ...sessao, id: "velho" }, "WORKING"),
    ).resolves.toBe(false);
    expect(rpc.mock.calls[0]?.[1]).toMatchObject({ p_status: "WORKING" });
  });
});
