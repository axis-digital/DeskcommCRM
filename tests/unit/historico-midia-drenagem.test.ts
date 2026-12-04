/**
 * Mídia do histórico importado (#87): a regra de resolver uma pendente, a
 * drenagem em lote do cron e o backfill opt-in.
 *
 * Banco e canal são de mentira, e o banco falso reproduz o CONTRATO das funções SQL
 * da 9910 (reservar, aplicar por patch guardado, contar tentativa, volume do dia):
 * o SQL de verdade é medido por `tests/invariants/historico-midia-pendente.test.ts`.
 * O que se mede aqui é o que o produto promete: cada pendente termina `solicitada`
 * (com UM `media.persist_requested` de origem `historico_importado`) ou
 * `indisponivel`; a drenagem não fica refém de canal parado nem de mídia ruim; linha
 * que a LGPD apagou durante o download não é regravada; e NADA além do pedido de
 * persistência é emitido (zero `message.received`, zero `media.derive_requested`).
 */
import { describe, expect, it, vi } from "vitest";

vi.mock("@/lib/logger", () => ({ logger: { warn: vi.fn(), error: vi.fn(), info: vi.fn() } }));
const waha = vi.hoisted(() => ({ canal: null as unknown }));
vi.mock("@/lib/waha/client", () => ({ getWahaClient: () => waha.canal }));

import {
  classificarFalhaDoCanal,
  configDoBackfill,
  drenarMidiasPendentes,
  idsNoCanalDaLinha,
  loteDeMidiasDoAmbiente,
  maximoDoBackfillDoAmbiente,
  prepararBackfillDeMidia,
  resolverUmaMidia,
  semFreioDeDisco,
  tetoPorDiaDoAmbiente,
  type CanalDeMidia,
  type ModoDaMidia,
} from "@/lib/channels/historico/midia";

import { lerMetricaDoDia, midiaDoHistoricoLigada } from "@/lib/channels/historico/interruptor";

type Linha = Record<string, unknown>;
type Tabela =
  | "messages"
  | "organizations"
  | "channel_sessions"
  | "contacts"
  | "platform_settings"
  | "historico_midia_orcamento";

function valorDe(linha: Linha, coluna: string): unknown {
  let atual: unknown = linha;
  for (const parte of coluna.split(/->>|->/)) {
    if (atual === null || typeof atual !== "object") return undefined;
    atual = (atual as Linha)[parte];
  }
  // `->>` do PostgREST devolve TEXTO (o booleano `true` vira "true").
  return coluna.includes("->>") &&
    atual !== undefined &&
    atual !== null &&
    typeof atual !== "string"
    ? String(atual)
    : atual;
}

const meta = (l: Linha) => l.metadata as Linha;

function bancoFalso(seed: Partial<Record<Tabela, Linha[]>>) {
  const tabelas: Record<string, Linha[]> = {
    messages: [],
    organizations: [],
    channel_sessions: [],
    contacts: [],
    // A linha da instalação: `historico_midia_ligada` nula = a instalação não opinou = ligada.
    platform_settings: [{ id: 1, historico_midia_ligada: null }],
    historico_midia_orcamento: [],
    ...Object.fromEntries(
      Object.entries(seed).map(([k, v]) => [k, v!.map((l) => structuredClone(l))]),
    ),
  };
  const rpcs: Array<{ fn: string; args: Record<string, unknown> }> = [];
  const respostasDeRpc: Record<string, unknown> = {};
  /** `fn` ou `fn:<org>` -> erro que a RPC devolve (o banco "caiu" naquele passo). */
  const falhasDeRpc: Record<string, string> = {};
  /** tabela -> erro que a leitura devolve (o banco "caiu"). */
  const falhasDeLeitura: Record<string, string> = {};
  let relogio = Date.parse("2026-12-03T12:00:00Z");

  const emPendente = (m: Linha) =>
    meta(m).media_status === "pendente" && meta(m).historico_importado === "true";

  /** Último atendimento por canal (`historico_midia_canal.atendida_em`): o cursor do rodízio. */
  const atendidas = new Map<string, number>();
  let ordemDeAtendimento = 0;
  const orcamento = { gasto: 0, tetos: [] as number[] };

  /** O contrato de `fn_historico_reservar_midias` (9911): rodízio por quem esperou mais. */
  function reservar(lote: number, segundos: number) {
    const livres = (sessaoId: string, org: unknown) =>
      tabelas
        .messages!.filter(
          (m) =>
            m.channel_session_id === sessaoId &&
            m.organization_id === org &&
            emPendente(m) &&
            !(
              typeof meta(m).reservada_ate === "string" &&
              Date.parse(meta(m).reservada_ate as string) >= relogio
            ),
        )
        .sort((a, b) => String(b.sent_at).localeCompare(String(a.sent_at)));
    const elegiveis = tabelas
      .channel_sessions!.filter(
        (s) =>
          s.status === "WORKING" &&
          tabelas.organizations!.some((o) => o.id === s.organization_id && o.status === "active") &&
          livres(s.id as string, s.organization_id).length > 0,
      )
      .sort(
        (a, b) =>
          (atendidas.get(a.id as string) ?? -1) - (atendidas.get(b.id as string) ?? -1) ||
          String(a.id).localeCompare(String(b.id)),
      )
      .slice(0, lote);
    const porSessao = elegiveis.map((s) =>
      livres(s.id as string, s.organization_id)
        .slice(0, lote * 4)
        .map((m, rn) => ({ m, rn, s })),
    );
    const escolhidas = porSessao
      .flat()
      .sort(
        (a, b) =>
          a.rn - b.rn ||
          (atendidas.get(a.s.id as string) ?? -1) - (atendidas.get(b.s.id as string) ?? -1) ||
          String(b.m.sent_at).localeCompare(String(a.m.sent_at)),
      )
      .slice(0, lote);
    for (const { m } of escolhidas) {
      meta(m).reservada_ate = new Date(relogio + segundos * 1000).toISOString();
    }
    for (const sid of new Set(escolhidas.map((e) => e.s.id as string))) {
      atendidas.set(sid, ++ordemDeAtendimento);
    }
    return escolhidas.map(({ m, s }) => {
      // O join com `contacts` é por organização (M6).
      const c = tabelas.contacts!.find(
        (x) => x.id === m.contact_id && x.organization_id === m.organization_id,
      );
      return {
        id: m.id,
        organization_id: m.organization_id,
        conversation_id: m.conversation_id,
        channel_session_id: m.channel_session_id,
        contact_id: m.contact_id,
        external_id: m.external_id,
        direction: m.direction,
        metadata: structuredClone(m.metadata),
        waha_session_name: s.waha_session_name,
        phone_number: c?.phone_number ?? null,
        source_metadata: c?.source_metadata ?? null,
      };
    });
  }

  const solta = (m: Linha): Linha => {
    const { reservada_ate: _reserva, ...resto } = meta(m);
    void _reserva;
    return resto;
  };

  const admin = {
    rpc(fn: string, args: Record<string, unknown> = {}) {
      rpcs.push({ fn, args: structuredClone(args) });
      const falha = falhasDeRpc[`${fn}:${String(args.p_org)}`] ?? falhasDeRpc[fn];
      if (falha) return Promise.resolve({ data: null, error: { message: falha } });
      if (fn === "fn_historico_orcamento_reservar") {
        const teto = args.p_teto as number;
        orcamento.tetos.push(teto);
        const dado =
          teto > 0
            ? Math.min(args.p_quantos as number, Math.max(teto - orcamento.gasto, 0))
            : (args.p_quantos as number);
        orcamento.gasto += dado;
        return Promise.resolve({ data: dado, error: null });
      }
      if (fn === "fn_historico_orcamento_devolver") {
        orcamento.gasto = Math.max(orcamento.gasto - (args.p_quantos as number), 0);
        return Promise.resolve({ data: null, error: null });
      }
      // UMA função no banco (9911): `solicitada` + URL + evento na mesma transação, só se `pendente`.
      if (fn === "fn_historico_solicitar_midia") {
        const m = tabelas.messages!.find(
          (x) => x.id === args.p_id && x.organization_id === args.p_org,
        );
        if (!m || !emPendente(m)) return Promise.resolve({ data: false, error: null });
        m.metadata = { ...solta(m), media_status: "solicitada" };
        m.media_url = args.p_url;
        rpcs.push({
          fn: "emit_event",
          args: {
            p_event_type: "media.persist_requested",
            p_entity_id: m.id,
            p_metadata: { source: "historico_importado" },
            p_organization_id: m.organization_id,
          },
        });
        return Promise.resolve({ data: true, error: null });
      }
      if (fn === "fn_historico_reservar_midias") {
        return Promise.resolve({
          data: reservar(args.p_lote as number, args.p_reserva_segundos as number),
          error: null,
        });
      }
      if (fn === "fn_historico_aplicar_midia") {
        const m = tabelas.messages!.find(
          (x) => x.id === args.p_id && x.organization_id === args.p_org,
        );
        if (!m || meta(m).media_status !== args.p_de || meta(m).historico_importado !== "true") {
          return Promise.resolve({ data: false, error: null });
        }
        m.metadata = { ...solta(m), ...(args.p_patch as Linha) };
        if (args.p_limpar_url) m.media_url = null;
        else if (args.p_media_url) m.media_url = args.p_media_url;
        return Promise.resolve({ data: true, error: null });
      }
      if (fn === "fn_historico_contar_tentativa") {
        const m = tabelas.messages!.find(
          (x) => x.id === args.p_id && x.organization_id === args.p_org,
        );
        if (!m || !emPendente(m)) return Promise.resolve({ data: null, error: null });
        const chave = args.p_chave as string;
        const n = ((meta(m)[chave] as number | undefined) ?? 0) + 1;
        m.metadata = {
          ...solta(m),
          [chave]: n,
          ...(n >= (args.p_limite as number) ? { media_status: "indisponivel" } : {}),
        };
        return Promise.resolve({ data: meta(m).media_status, error: null });
      }
      return Promise.resolve({ data: respostasDeRpc[fn] ?? null, error: null });
    },
    from(tabela: string) {
      return {
        select(_colunas: string, opcoes?: { count?: string; head?: boolean }) {
          const filtros: Array<(l: Linha) => boolean> = [];
          const q = {
            eq: (c: string, v: unknown) => (filtros.push((l) => valorDe(l, c) === v), q),
            maybeSingle: async () => {
              if (falhasDeLeitura[tabela])
                return { data: null, error: { message: falhasDeLeitura[tabela] } };
              const achada = tabelas[tabela]!.find((l) => filtros.every((f) => f(l)));
              return { data: achada ? structuredClone(achada) : null, error: null };
            },
            then: (ok: (v: unknown) => unknown) => {
              const achadas = tabelas[tabela]!.filter((l) => filtros.every((f) => f(l)));
              if (opcoes?.head) {
                return Promise.resolve(ok({ data: null, count: achadas.length, error: null }));
              }
              return Promise.resolve(
                ok({ data: achadas.map((l) => structuredClone(l)), error: null }),
              );
            },
          };
          return q;
        },
      };
    },
  };
  return {
    admin: admin as never,
    tabelas,
    rpcs,
    respostasDeRpc,
    falhasDeRpc,
    falhasDeLeitura,
    orcamento,
    atendidas,
    avancar: (ms: number) => {
      relogio += ms;
    },
    agora: () => new Date(relogio).toISOString(),
  };
}

type RespostaDoCanal =
  { url: string | null; erro: boolean } | "rede" | "tempo" | "http500" | "http404" | "http503";

function canalQue(respostas: Record<string, RespostaDoCanal>, aoBaixar?: (id: string) => void) {
  const pedidos: Array<[string, string, string]> = [];
  const canal: CanalDeMidia = {
    async baixarMidiaDaMensagem(sessao, chat, id) {
      pedidos.push([sessao, chat, id]);
      aoBaixar?.(id);
      const r = respostas[id];
      if (r === "rede") throw new Error("fetch failed");
      if (r === "tempo") throw new Error("waha_timeout: o WAHA não terminou de responder");
      if (r === "http500") throw new Error("waha_media_500");
      if (r === "http404") throw new Error("waha_media_404");
      if (r === "http503") throw new Error("waha_media_503");
      return r ?? { url: null, erro: false };
    },
  };
  return { canal, pedidos };
}

const ORG = "org-1";
const SESSAO = "sess-1";
const idNoCanal = (id: string) => `false_5511900000001@c.us_${id}`;

function pendente(id: string, extra: Linha = {}): Linha {
  return {
    id,
    organization_id: ORG,
    conversation_id: "cv-1",
    channel_session_id: SESSAO,
    contact_id: "ct-1",
    external_id: idNoCanal(id),
    direction: "inbound",
    sent_at: "2026-11-01T12:00:00Z",
    media_url: null,
    metadata: {
      importada_do_historico: true,
      historico_importado: "true",
      media_status: "pendente",
    },
    ...extra,
  };
}

describe("idsNoCanalDaLinha", () => {
  it("entrada: usa o id composto e o chat que ele carrega", () => {
    expect(
      idsNoCanalDaLinha({
        external_id: "false_5511900000001@c.us_3A01",
        direction: "inbound",
        metadata: {},
      }),
    ).toEqual({ chatId: "5511900000001@c.us", messageId: "false_5511900000001@c.us_3A01" });
  });

  it("saída bare: reconstrói `true_<chat>_<id>` com o chat guardado na linha", () => {
    expect(
      idsNoCanalDaLinha({
        external_id: "3A02",
        direction: "outbound",
        metadata: { waha_chat_id: "5511900000002@c.us" },
      }),
    ).toEqual({ chatId: "5511900000002@c.us", messageId: "true_5511900000002@c.us_3A02" });
  });

  it("linha importada antes da 9909 (sem chat guardado): o chat vem do contato", () => {
    expect(
      idsNoCanalDaLinha(
        { external_id: "3A03", direction: "outbound", metadata: {} },
        { phone_number: "+5511900000003" },
      ),
    ).toEqual({ chatId: "5511900000003@c.us", messageId: "true_5511900000003@c.us_3A03" });
    expect(
      idsNoCanalDaLinha(
        { external_id: "3A04", direction: "outbound", metadata: {} },
        { phone_number: null, source_metadata: { waha_lid: "250302204792918" } },
      ),
    ).toEqual({ chatId: "250302204792918@lid", messageId: "true_250302204792918@lid_3A04" });
  });

  it("sem chat em lugar nenhum: null (não há como pedir o arquivo)", () => {
    expect(
      idsNoCanalDaLinha({ external_id: "3A05", direction: "outbound", metadata: {} }),
    ).toBeNull();
  });
});

describe("classificarFalhaDoCanal", () => {
  it("separa o que é da mensagem, do tempo e do canal", () => {
    expect(classificarFalhaDoCanal(new Error("waha_timeout: x"))).toBe("tempo");
    for (const m of ["waha_media_404", "waha_media_410", "waha_media_422"]) {
      expect(classificarFalhaDoCanal(new Error(m)), m).toBe("mensagem");
    }
    // Item 7 da 2ª revisão: o 500 do WAHA é genérico, então é falha TRANSITÓRIA do canal, não da mídia.
    for (const m of [
      "waha_media_408",
      "waha_media_429",
      "waha_media_500",
      "waha_media_501",
      "waha_media_502",
      "waha_media_503",
      "waha_media_504",
      "fetch failed",
    ]) {
      expect(classificarFalhaDoCanal(new Error(m)), m).toBe("canal");
    }
    expect(classificarFalhaDoCanal("estranho")).toBe("canal");
  });
});

describe("resolverUmaMidia", () => {
  const pedido = (id = "m1", modo?: ModoDaMidia) => ({
    organizationId: ORG,
    conversationId: "cv-1",
    mensagem: { id },
    nomeNoCanal: "nome-no-canal",
    chatId: "5511900000001@c.us",
    messageIdNoCanal: idNoCanal(id),
    modo,
  });
  const cenario = () => bancoFalso({ messages: [pendente("m1")] });
  const linha = (b: ReturnType<typeof bancoFalso>) => b.tabelas.messages![0]!;
  const emitidos = (b: ReturnType<typeof bancoFalso>) =>
    b.rpcs.filter((x) => x.fn === "emit_event");

  it("com URL: grava media_url, marca solicitada, mantém as duas marcas e emite UM pedido de persistência", async () => {
    const banco = cenario();
    const { canal } = canalQue({ [idNoCanal("m1")]: { url: "http://waha/m1.ogg", erro: false } });

    const v = await resolverUmaMidia(banco.admin, canal, pedido());

    expect(v).toBe("baixada");
    expect(linha(banco).media_url).toBe("http://waha/m1.ogg");
    expect(meta(linha(banco))).toMatchObject({
      media_status: "solicitada",
      historico_importado: "true",
      importada_do_historico: true,
    });
    expect(emitidos(banco)).toHaveLength(1);
    expect(emitidos(banco)[0]).toMatchObject({
      args: {
        p_event_type: "media.persist_requested",
        p_metadata: { source: "historico_importado" },
        p_organization_id: ORG,
      },
    });
  });

  it("`erro: true` do canal: indisponivel de uma vez, sem URL e sem evento", async () => {
    const banco = cenario();
    const { canal } = canalQue({ [idNoCanal("m1")]: { url: null, erro: true } });

    expect(await resolverUmaMidia(banco.admin, canal, pedido())).toBe("indisponivel");
    expect(meta(linha(banco))).toMatchObject({ media_status: "indisponivel" });
    expect(linha(banco).media_url).toBeNull();
    expect(emitidos(banco)).toHaveLength(0);
  });

  it("sem URL e sem erro: conta tentativa (1, 2) e vira indisponivel na 3ª", async () => {
    const banco = cenario();
    const { canal } = canalQue({});

    expect(await resolverUmaMidia(banco.admin, canal, pedido())).toBe("pendente");
    expect(meta(linha(banco))).toMatchObject({ media_status: "pendente", tentativas_midia: 1 });
    expect(await resolverUmaMidia(banco.admin, canal, pedido())).toBe("pendente");
    expect(meta(linha(banco))).toMatchObject({ tentativas_midia: 2 });
    expect(await resolverUmaMidia(banco.admin, canal, pedido())).toBe("indisponivel");
    expect(meta(linha(banco))).toMatchObject({
      media_status: "indisponivel",
      tentativas_midia: 3,
    });
    expect(emitidos(banco)).toHaveLength(0);
  });

  it("no cron a regra da 3ª sem URL e sem erro continua valendo", async () => {
    const banco = cenario();
    const { canal } = canalQue({});
    for (let i = 0; i < 2; i++) {
      expect(await resolverUmaMidia(banco.admin, canal, pedido("m1", "cron"))).toBe("pendente");
    }
    expect(await resolverUmaMidia(banco.admin, canal, pedido("m1", "cron"))).toBe("indisponivel");
  });

  describe("tempo esgotado", () => {
    it("na rodada conta as tentativas e deixa pendente", async () => {
      const banco = cenario();
      const { canal } = canalQue({ [idNoCanal("m1")]: "tempo" });
      expect(await resolverUmaMidia(banco.admin, canal, pedido("m1", "rodada"))).toBe("pendente");
      expect(meta(linha(banco))).toMatchObject({ tentativas_midia: 1 });
    });

    it("M3: no cron NÃO gasta as 3 tentativas — três tempos esgotados seguem pendentes", async () => {
      const banco = cenario();
      const { canal } = canalQue({ [idNoCanal("m1")]: "tempo" });
      for (let i = 0; i < 3; i++) {
        expect(await resolverUmaMidia(banco.admin, canal, pedido("m1", "cron"))).toBe("pendente");
      }
      expect(meta(linha(banco))).toMatchObject({ media_status: "pendente", timeouts_midia: 3 });
      expect(meta(linha(banco))).not.toHaveProperty("tentativas_midia");
    });

    it("M3: no cron o limite próprio (20) existe, para não girar para sempre", async () => {
      const banco = cenario();
      const { canal } = canalQue({ [idNoCanal("m1")]: "tempo" });
      let v: string = "pendente";
      for (let i = 0; i < 20; i++) {
        v = await resolverUmaMidia(banco.admin, canal, pedido("m1", "cron"));
      }
      expect(v).toBe("indisponivel");
      expect(meta(linha(banco))).toMatchObject({
        media_status: "indisponivel",
        timeouts_midia: 20,
      });
    });
  });

  describe("falha do canal", () => {
    it("na rodada: HTTP de erro da mensagem conta a tentativa e sobe", async () => {
      const banco = cenario();
      await expect(
        resolverUmaMidia(
          banco.admin,
          canalQue({ [idNoCanal("m1")]: "http500" }).canal,
          pedido("m1", "rodada"),
        ),
      ).rejects.toThrow("waha_media_500");
      expect(meta(linha(banco))).toMatchObject({ tentativas_midia: 1 });
    });

    it("na rodada: canal fora do ar também conta e sobe (comportamento histórico)", async () => {
      const banco = cenario();
      await expect(
        resolverUmaMidia(
          banco.admin,
          canalQue({ [idNoCanal("m1")]: "rede" }).canal,
          pedido("m1", "rodada"),
        ),
      ).rejects.toThrow("fetch failed");
      expect(meta(linha(banco))).toMatchObject({ tentativas_midia: 1 });
    });

    it("M2: no cron a recusa da MENSAGEM conta a tentativa dela e NÃO sobe", async () => {
      const banco = cenario();
      const { canal } = canalQue({ [idNoCanal("m1")]: "http404" });
      expect(await resolverUmaMidia(banco.admin, canal, pedido("m1", "cron"))).toBe("pendente");
      expect(meta(linha(banco))).toMatchObject({ tentativas_midia: 1 });
      expect(await resolverUmaMidia(banco.admin, canal, pedido("m1", "cron"))).toBe("pendente");
      expect(await resolverUmaMidia(banco.admin, canal, pedido("m1", "cron"))).toBe("indisponivel");
    });

    it("no cron o canal fora do ar sobe SEM gastar a tentativa de ninguém", async () => {
      for (const falha of ["rede", "http503", "http500"] as const) {
        const banco = cenario();
        await expect(
          resolverUmaMidia(
            banco.admin,
            canalQue({ [idNoCanal("m1")]: falha }).canal,
            pedido("m1", "cron"),
          ),
        ).rejects.toThrow();
        expect(meta(linha(banco)), falha).not.toHaveProperty("tentativas_midia");
        expect(meta(linha(banco)), falha).not.toHaveProperty("timeouts_midia");
      }
    });
  });

  describe("M1: a escrita é patch guardado, nunca read-modify-write", () => {
    /** A linha muda DURANTE o download de 15 s: a LGPD zera o metadata. */
    const anonimizar = (banco: ReturnType<typeof bancoFalso>) => () => {
      const m = banco.tabelas.messages![0]!;
      m.metadata = {};
      m.external_id = "anonimizado";
    };

    it("linha anonimizada durante o download não é regravada (caminho feliz)", async () => {
      const banco = cenario();
      const { canal } = canalQue(
        { [idNoCanal("m1")]: { url: "http://waha/m1", erro: false } },
        anonimizar(banco),
      );

      expect(await resolverUmaMidia(banco.admin, canal, pedido("m1", "cron"))).toBe("ja_resolvida");

      expect(linha(banco).metadata).toEqual({});
      expect(linha(banco).media_url).toBeNull();
      expect(emitidos(banco)).toHaveLength(0);
    });

    it("linha anonimizada durante o download não é regravada (contagem de tentativa)", async () => {
      const banco = cenario();
      const { canal } = canalQue({}, anonimizar(banco));

      expect(await resolverUmaMidia(banco.admin, canal, pedido("m1", "cron"))).toBe("ja_resolvida");
      expect(linha(banco).metadata).toEqual({});
    });

    it("linha anonimizada durante o download não é regravada (tempo esgotado e `erro: true`)", async () => {
      const a = cenario();
      expect(
        await resolverUmaMidia(
          a.admin,
          canalQue({ [idNoCanal("m1")]: "tempo" }, anonimizar(a)).canal,
          pedido("m1", "cron"),
        ),
      ).toBe("ja_resolvida");
      expect(linha(a).metadata).toEqual({});

      const b = cenario();
      expect(
        await resolverUmaMidia(
          b.admin,
          canalQue({ [idNoCanal("m1")]: { url: null, erro: true } }, anonimizar(b)).canal,
          pedido("m1", "rodada"),
        ),
      ).toBe("ja_resolvida");
      expect(linha(b).metadata).toEqual({});
    });

    it("quem chega depois não sobrescreve nem emite de novo uma mídia que outro já pediu", async () => {
      const banco = cenario();
      const { canal } = canalQue(
        { [idNoCanal("m1")]: { url: "http://waha/m1", erro: false } },
        () => {
          // Outro caminho (a rodada, o cron anterior) resolveu a linha durante o download.
          const m = banco.tabelas.messages![0]!;
          m.metadata = { ...meta(m), media_status: "stored" };
          m.media_url = "http://waha/de-outro";
        },
      );

      expect(await resolverUmaMidia(banco.admin, canal, pedido("m1", "rodada"))).toBe(
        "ja_resolvida",
      );
      expect(linha(banco).media_url).toBe("http://waha/de-outro");
      expect(meta(linha(banco)).media_status).toBe("stored");
      expect(emitidos(banco)).toHaveLength(0);
    });

    it("pedido atômico: se a função do banco cai, a linha NÃO fica `solicitada` sem evento (não há mais dois passos)", async () => {
      const banco = cenario();
      banco.falhasDeRpc.fn_historico_solicitar_midia = "event_log fora do ar";
      const { canal } = canalQue({ [idNoCanal("m1")]: { url: "http://waha/m1", erro: false } });

      await expect(resolverUmaMidia(banco.admin, canal, pedido("m1", "rodada"))).rejects.toThrow(
        /historico_midia_solicitar/,
      );

      expect(meta(linha(banco)).media_status).toBe("pendente");
      expect(linha(banco).media_url).toBeNull();
      expect(emitidos(banco)).toHaveLength(0);
      // O TS não marca `solicitada` por conta própria: só a função transacional faz isso.
      expect(
        banco.rpcs.filter(
          (x) =>
            x.fn === "fn_historico_aplicar_midia" &&
            (x.args.p_patch as Linha).media_status === "solicitada",
        ),
      ).toHaveLength(0);
    });

    it("resposta ambígua: repetir o pedido (a resposta se perdeu) não emite de novo", async () => {
      const banco = cenario();
      const { canal } = canalQue({ [idNoCanal("m1")]: { url: "http://waha/m1", erro: false } });

      expect(await resolverUmaMidia(banco.admin, canal, pedido("m1", "cron"))).toBe("baixada");
      expect(await resolverUmaMidia(banco.admin, canal, pedido("m1", "cron"))).toBe("ja_resolvida");

      expect(emitidos(banco)).toHaveLength(1);
      expect(meta(linha(banco)).media_status).toBe("solicitada");
    });
  });
});

describe("drenarMidiasPendentes", () => {
  const baseDeCenario = () => ({
    organizations: [ORG_OPERANTE, { id: "org-susp", status: "suspended" }],
    channel_sessions: [
      SESSAO_WORKING,
      { id: "sess-parada", organization_id: ORG, waha_session_name: "parada", status: "STOPPED" },
      {
        id: "sess-susp",
        organization_id: "org-susp",
        waha_session_name: "susp",
        status: "WORKING",
      },
    ],
    contacts: [
      { id: "ct-1", organization_id: ORG, phone_number: "+5511900000001", source_metadata: {} },
    ],
  });
  const ORG_OPERANTE = { id: ORG, status: "active" };
  const SESSAO_WORKING = {
    id: SESSAO,
    organization_id: ORG,
    waha_session_name: "nome-no-canal",
    status: "WORKING",
  };
  const estados = (b: ReturnType<typeof bancoFalso>) =>
    Object.fromEntries(b.tabelas.messages!.map((m) => [m.id, meta(m).media_status]));

  it("baixa até o lote, as mais novas primeiro, e soma as métricas no canal", async () => {
    const banco = bancoFalso({
      ...baseDeCenario(),
      messages: [
        pendente("m1", { sent_at: "2026-11-01T00:00:00Z" }),
        pendente("m2", { sent_at: "2026-11-02T00:00:00Z" }),
        pendente("m3", { sent_at: "2026-11-03T00:00:00Z" }),
      ],
    });
    const { canal, pedidos } = canalQue({
      [idNoCanal("m3")]: { url: "http://waha/m3", erro: false },
      [idNoCanal("m2")]: { url: null, erro: true },
    });

    const r = await drenarMidiasPendentes(banco.admin, { canal, lote: 2, limiteDia: 0 });

    expect(pedidos.map((p) => p[2])).toEqual([idNoCanal("m3"), idNoCanal("m2")]);
    expect(pedidos[0]![0]).toBe("nome-no-canal");
    expect(r).toMatchObject({
      examinadas: 2,
      baixadas: 1,
      indisponiveis: 1,
      chamadas: 2,
      parou: "lote",
    });
    expect(estados(banco)).toEqual({ m1: "pendente", m2: "indisponivel", m3: "solicitada" });
    expect(banco.rpcs.find((x) => x.fn === "fn_historico_somar_midias")?.args).toEqual({
      p_org: ORG,
      p_session: SESSAO,
      p_baixadas: 1,
      p_indisponiveis: 1,
    });
  });

  it("A1: 60 pendentes de canal parado NÃO travam as 3 de um canal saudável", async () => {
    const paradas = Array.from({ length: 60 }, (_, i) =>
      pendente(`p${i}`, {
        channel_session_id: "sess-parada",
        // Mais NOVAS que as saudáveis: são as primeiras de qualquer leitura global.
        sent_at: `2026-11-20T10:${String(i).padStart(2, "0")}:00Z`,
      }),
    );
    const saudaveis = ["s1", "s2", "s3"].map((id) =>
      pendente(id, { sent_at: "2026-11-01T00:00:00Z" }),
    );
    const banco = bancoFalso({ ...baseDeCenario(), messages: [...paradas, ...saudaveis] });
    const { canal, pedidos } = canalQue(
      Object.fromEntries(
        saudaveis.map((s) => [
          s.external_id as string,
          { url: `http://waha/${s.id}`, erro: false },
        ]),
      ),
    );

    const r = await drenarMidiasPendentes(banco.admin, { canal, lote: 10, limiteDia: 0 });

    expect(r.baixadas).toBe(3);
    expect(pedidos.map((p) => p[2]).sort()).toEqual(
      saudaveis.map((s) => s.external_id as string).sort(),
    );
    expect(estados(banco)).toMatchObject({ s1: "solicitada", s2: "solicitada", s3: "solicitada" });
    // As do canal parado ficam como estavam: nem tocadas, nem reservadas.
    expect(
      banco.tabelas
        .messages!.filter((m) => m.channel_session_id === "sess-parada")
        .every((m) => meta(m).media_status === "pendente" && !("reservada_ate" in meta(m))),
    ).toBe(true);
  });

  it("A1: uma empresa com fila enorme não monopoliza o lote (um por canal, em rodízio)", async () => {
    const grande = Array.from({ length: 30 }, (_, i) =>
      pendente(`g${i}`, { sent_at: `2026-11-20T10:${String(i).padStart(2, "0")}:00Z` }),
    );
    const outra = pendente("o1", {
      organization_id: "org-2",
      channel_session_id: "sess-2",
      sent_at: "2026-10-01T00:00:00Z",
      contact_id: "ct-2",
    });
    const base = baseDeCenario();
    const banco = bancoFalso({
      ...base,
      organizations: [...base.organizations, { id: "org-2", status: "active" }],
      channel_sessions: [
        ...base.channel_sessions,
        { id: "sess-2", organization_id: "org-2", waha_session_name: "dois", status: "WORKING" },
      ],
      contacts: [
        ...base.contacts,
        {
          id: "ct-2",
          organization_id: "org-2",
          phone_number: "+5511900000002",
          source_metadata: {},
        },
      ],
      messages: [...grande, outra],
    });
    const { canal, pedidos } = canalQue({});

    await drenarMidiasPendentes(banco.admin, { canal, lote: 4, limiteDia: 0 });

    expect(pedidos.map((p) => p[0])).toContain("dois");
    expect(pedidos.map((p) => p[0]).filter((n) => n === "nome-no-canal")).toHaveLength(3);
  });

  it("M4: duas execuções SIMULTÂNEAS não baixam a mesma mídia (a reserva é gravada antes do download)", async () => {
    const banco = bancoFalso({
      ...baseDeCenario(),
      messages: [pendente("m1"), pendente("m2"), pendente("m3"), pendente("m4")],
    });
    const a = canalQue({});
    const b = canalQue({});

    const [primeira, segunda] = await Promise.all([
      drenarMidiasPendentes(banco.admin, { canal: a.canal, lote: 2, limiteDia: 0 }),
      drenarMidiasPendentes(banco.admin, { canal: b.canal, lote: 2, limiteDia: 0 }),
    ]);

    const baixadasPelaA = new Set(a.pedidos.map((p) => p[2]));
    const baixadasPelaB = b.pedidos.map((p) => p[2]);
    expect(primeira.examinadas).toBe(2);
    expect(segunda.examinadas).toBe(2);
    // Sem a reserva as duas pegariam as mesmas 2; com ela, cada uma fica com as suas.
    expect(baixadasPelaB.filter((id) => baixadasPelaA.has(id))).toEqual([]);
    expect(new Set([...baixadasPelaA, ...baixadasPelaB]).size).toBe(4);
  });

  it("M4: a reserva vence e a mídia volta à fila (processo que morreu no meio não a prende)", async () => {
    const banco = bancoFalso({ ...baseDeCenario(), messages: [pendente("m1")] });
    const m = banco.tabelas.messages![0]!;
    m.metadata = {
      ...meta(m),
      reservada_ate: new Date(Date.parse(banco.agora()) + 300_000).toISOString(),
    };
    const { canal, pedidos } = canalQue({});

    await drenarMidiasPendentes(banco.admin, { canal, lote: 5, limiteDia: 0 });
    expect(pedidos).toHaveLength(0);

    banco.avancar(301_000);
    await drenarMidiasPendentes(banco.admin, { canal, lote: 5, limiteDia: 0 });
    expect(pedidos).toHaveLength(1);
  });

  it("M2: uma mídia que o WAHA recusa (404) na frente da fila NÃO congela as seguintes", async () => {
    const banco = bancoFalso({
      ...baseDeCenario(),
      messages: [
        pendente("ruim", { sent_at: "2026-11-03T00:00:00Z" }),
        pendente("boa1", { sent_at: "2026-11-02T00:00:00Z" }),
        pendente("boa2", { sent_at: "2026-11-01T00:00:00Z" }),
      ],
    });
    const { canal } = canalQue({
      [idNoCanal("ruim")]: "http404",
      [idNoCanal("boa1")]: { url: "http://waha/boa1", erro: false },
      [idNoCanal("boa2")]: { url: "http://waha/boa2", erro: false },
    });

    const r = await drenarMidiasPendentes(banco.admin, { canal, lote: 10, limiteDia: 0 });

    expect(r).toMatchObject({ baixadas: 2, pendentes: 1 });
    expect(r.parou).not.toBe("erro_do_canal");
    expect(estados(banco)).toEqual({ ruim: "pendente", boa1: "solicitada", boa2: "solicitada" });
    expect(meta(banco.tabelas.messages!.find((m) => m.id === "ruim")!)).toMatchObject({
      tentativas_midia: 1,
    });
  });

  it("canal fora do ar (503/rede) para a drenagem SEM gastar a tentativa de ninguém", async () => {
    const banco = bancoFalso({ ...baseDeCenario(), messages: [pendente("m1"), pendente("m2")] });
    const { canal, pedidos } = canalQue({
      [idNoCanal("m1")]: "http503",
      [idNoCanal("m2")]: "http503",
    });

    const r = await drenarMidiasPendentes(banco.admin, { canal, lote: 10, limiteDia: 0 });

    expect(r.parou).toBe("erro_do_canal");
    expect(pedidos).toHaveLength(1);
    for (const m of banco.tabelas.messages!) {
      expect(meta(m)).not.toHaveProperty("tentativas_midia");
      expect(meta(m)).not.toHaveProperty("timeouts_midia");
    }
  });

  it("INVARIANTE: o único evento emitido é `media.persist_requested`, e um por mídia baixada", async () => {
    const banco = bancoFalso({
      ...baseDeCenario(),
      messages: [pendente("m1"), pendente("m2"), pendente("m3")],
    });
    const { canal } = canalQue(
      Object.fromEntries(
        ["m1", "m2", "m3"].map((id) => [idNoCanal(id), { url: `http://waha/${id}`, erro: false }]),
      ),
    );

    const r = await drenarMidiasPendentes(banco.admin, { canal, lote: 10, limiteDia: 0 });

    const emitidos = banco.rpcs
      .filter((x) => x.fn === "emit_event")
      .map((x) => x.args.p_event_type);
    expect(r.baixadas).toBe(3);
    expect(emitidos).toEqual([
      "media.persist_requested",
      "media.persist_requested",
      "media.persist_requested",
    ]);
    for (const m of banco.tabelas.messages!) {
      expect(meta(m)).toMatchObject({ historico_importado: "true" });
    }
  });

  describe("M5: orçamento diário de CHAMADAS de download, reservado antes de baixar", () => {
    it("reserva o lote no orçamento ANTES de ler as linhas, e devolve o que não usou", async () => {
      const banco = bancoFalso({ ...baseDeCenario(), messages: [pendente("m1"), pendente("m2")] });
      const { canal, pedidos } = canalQue({});

      const r = await drenarMidiasPendentes(banco.admin, { canal, lote: 10, limiteDia: 5000 });

      const ordem = banco.rpcs.map((x) => x.fn);
      expect(ordem.indexOf("fn_historico_orcamento_reservar")).toBeLessThan(
        ordem.indexOf("fn_historico_reservar_midias"),
      );
      expect(banco.rpcs.find((x) => x.fn === "fn_historico_orcamento_reservar")?.args).toEqual({
        p_quantos: 10,
        p_teto: 5000,
      });
      expect(pedidos).toHaveLength(2);
      // 10 reservados, 2 usados: os 8 que sobraram voltam, e o gasto do dia fecha em 2 CHAMADAS.
      expect(banco.rpcs.find((x) => x.fn === "fn_historico_orcamento_devolver")?.args).toEqual({
        p_quantos: 8,
      });
      expect(banco.orcamento.gasto).toBe(2);
      expect(r.orcamento_concedido).toBe(10);
    });

    it("com o orçamento esgotado não lê linha nem chama o canal", async () => {
      const banco = bancoFalso({ ...baseDeCenario(), messages: [pendente("m1")] });
      banco.orcamento.gasto = 5000;
      const { canal, pedidos } = canalQue({});

      const r = await drenarMidiasPendentes(banco.admin, { canal, lote: 10, limiteDia: 5000 });

      expect(r).toMatchObject({ parou: "teto_diario", orcamento_concedido: 0, examinadas: 0 });
      expect(pedidos).toHaveLength(0);
      expect(banco.rpcs.some((x) => x.fn === "fn_historico_reservar_midias")).toBe(false);
    });

    it("perto do teto, o lote encolhe para o saldo", async () => {
      const banco = bancoFalso({
        ...baseDeCenario(),
        messages: Array.from({ length: 6 }, (_, i) =>
          pendente(`m${i}`, { sent_at: `2026-11-0${i + 1}T00:00:00Z` }),
        ),
      });
      banco.orcamento.gasto = 4998;
      const { canal, pedidos } = canalQue({});

      await drenarMidiasPendentes(banco.admin, { canal, lote: 10, limiteDia: 5000 });

      expect(pedidos).toHaveLength(2);
      expect(banco.rpcs.find((x) => x.fn === "fn_historico_reservar_midias")?.args.p_lote).toBe(2);
    });

    it("duas execuções simultâneas NÃO passam do teto (o saldo é de quem reservou primeiro)", async () => {
      const banco = bancoFalso({
        ...baseDeCenario(),
        messages: Array.from({ length: 12 }, (_, i) =>
          pendente(`m${String(i).padStart(2, "0")}`, {
            sent_at: `2026-11-${String(i + 1).padStart(2, "0")}T00:00:00Z`,
          }),
        ),
      });
      const a = canalQue({});
      const b = canalQue({});

      await Promise.all([
        drenarMidiasPendentes(banco.admin, { canal: a.canal, lote: 8, limiteDia: 10 }),
        drenarMidiasPendentes(banco.admin, { canal: b.canal, lote: 8, limiteDia: 10 }),
      ]);

      expect(a.pedidos.length + b.pedidos.length).toBeLessThanOrEqual(10);
      expect(a.pedidos.length + b.pedidos.length).toBe(10);
    });

    it("limiteDia 0 passa teto 0 ao banco (sem teto, mas a conta segue)", async () => {
      const banco = bancoFalso({ ...baseDeCenario(), messages: [pendente("m1")] });
      const { canal, pedidos } = canalQue({});
      await drenarMidiasPendentes(banco.admin, { canal, lote: 10, limiteDia: 0 });
      expect(pedidos).toHaveLength(1);
      expect(banco.orcamento.tetos).toEqual([0]);
    });

    it("sem `limiteDia` nas opções vale o do ambiente (5000 por padrão)", async () => {
      const banco = bancoFalso({ ...baseDeCenario(), messages: [pendente("m1")] });
      banco.orcamento.gasto = 5000;
      const r = await drenarMidiasPendentes(banco.admin, { canal: canalQue({}).canal, lote: 10 });
      expect(r.parou).toBe("teto_diario");
      expect(banco.orcamento.tetos).toEqual([5000]);
    });

    it("PONTO DE EXTENSÃO do disco: um freio que diz `livre: false` para a drenagem antes de gastar chamada", async () => {
      const banco = bancoFalso({ ...baseDeCenario(), messages: [pendente("m1")] });
      const { canal, pedidos } = canalQue({});
      const freio = vi.fn(async () => ({ livre: false, motivo: "disco com 3% livre" }));

      const r = await drenarMidiasPendentes(banco.admin, {
        canal,
        lote: 10,
        limiteDia: 5000,
        freioDeDisco: freio,
      });

      expect(freio).toHaveBeenCalledTimes(1);
      expect(r.parou).toBe("disco");
      expect(pedidos).toHaveLength(0);
      expect(banco.rpcs).toHaveLength(0); // nem orçamento nem linha: nada foi tocado
    });

    it("hoje nada mede o disco: o freio padrão deixa passar", async () => {
      const banco = bancoFalso({ ...baseDeCenario(), messages: [pendente("m1")] });
      expect(await semFreioDeDisco()).toEqual({ livre: true });
      const { canal, pedidos } = canalQue({});
      await drenarMidiasPendentes(banco.admin, { canal, lote: 10, limiteDia: 5000 });
      expect(pedidos).toHaveLength(1);
    });
  });

  describe("rodízio entre canais (revisão do PR #88)", () => {
    /** `n` canais saudáveis da mesma empresa, cada um com `porCanal` pendentes. */
    function cenarioComCanais(n: number, porCanal: number) {
      const canais = Array.from({ length: n }, (_, i) => ({
        id: `c${String(i).padStart(2, "0")}`,
        organization_id: ORG,
        waha_session_name: `nome-c${String(i).padStart(2, "0")}`,
        status: "WORKING",
      }));
      const mensagens = canais.flatMap((c, i) =>
        Array.from({ length: porCanal }, (_, j) =>
          pendente(`${c.id}-${j}`, {
            channel_session_id: c.id,
            // Os canais de índice menor têm as pendentes mais NOVAS: numa ordem por data, o último
            // canal nunca entraria no lote.
            sent_at: `2026-11-${String(28 - i).padStart(2, "0")}T10:0${j}:00Z`,
          }),
        ),
      );
      return { canais, mensagens };
    }

    it("com mais canais elegíveis (11) que o lote (10), o que ficou de fora é o PRIMEIRO da vez seguinte", async () => {
      const { canais, mensagens } = cenarioComCanais(11, 3);
      const banco = bancoFalso({
        organizations: [{ id: ORG, status: "active" }],
        channel_sessions: canais,
        contacts: [
          { id: "ct-1", organization_id: ORG, phone_number: "+5511900000001", source_metadata: {} },
        ],
        messages: mensagens,
      });
      const { canal, pedidos } = canalQue({});

      await drenarMidiasPendentes(banco.admin, { canal, lote: 10, limiteDia: 0 });
      const primeira = new Set(pedidos.map((p) => p[0]));
      expect(primeira.size).toBe(10);
      expect(primeira.has("nome-c10"), "o canal 11 ficou fora da 1ª vez").toBe(false);

      pedidos.length = 0;
      banco.avancar(301_000); // as reservas da 1ª vez vencem
      await drenarMidiasPendentes(banco.admin, { canal, lote: 10, limiteDia: 0 });
      expect(pedidos.map((p) => p[0])).toContain("nome-c10");
    });

    it("com reposição CONTÍNUA de pendentes mais novas nos outros canais, nenhum canal passa mais de 2 vezes sem ser atendido", async () => {
      const { canais, mensagens } = cenarioComCanais(11, 2);
      const banco = bancoFalso({
        organizations: [{ id: ORG, status: "active" }],
        channel_sessions: canais,
        contacts: [
          { id: "ct-1", organization_id: ORG, phone_number: "+5511900000001", source_metadata: {} },
        ],
        messages: mensagens,
      });
      const { canal, pedidos } = canalQue({});
      const ultimaVez = new Map<string, number>();
      let maiorEspera = 0;

      for (let ciclo = 1; ciclo <= 30; ciclo++) {
        // Chegam pendentes NOVAS em todos os canais, a cada ciclo.
        for (const c of canais) {
          banco.tabelas.messages!.push(
            structuredClone(
              pendente(`rep${ciclo}-${c.id}`, {
                channel_session_id: c.id,
                sent_at: `2026-12-${String(ciclo).padStart(2, "0")}T10:00:00Z`,
              }),
            ),
          );
        }
        pedidos.length = 0;
        banco.avancar(301_000);
        await drenarMidiasPendentes(banco.admin, { canal, lote: 10, limiteDia: 0 });
        for (const nome of new Set(pedidos.map((p) => p[0]))) ultimaVez.set(nome, ciclo);
        for (const c of canais) {
          maiorEspera = Math.max(maiorEspera, ciclo - (ultimaVez.get(`nome-${c.id}`) ?? 0));
        }
      }

      expect(ultimaVez.size).toBe(11);
      expect(maiorEspera).toBeLessThanOrEqual(2);
    });
  });

  it("M6: o contato de OUTRA organização nunca decide o chat da mídia", async () => {
    const base = baseDeCenario();
    const banco = bancoFalso({
      ...base,
      // O contato `ct-x` existe, mas é de outra organização: o join por organização o descarta.
      contacts: [
        {
          id: "ct-x",
          organization_id: "org-2",
          phone_number: "+5599999999999",
          source_metadata: {},
        },
      ],
      messages: [
        pendente("m1", { external_id: "3A99", direction: "outbound", contact_id: "ct-x" }),
      ],
    });
    const { canal, pedidos } = canalQue({});

    const r = await drenarMidiasPendentes(banco.admin, { canal, lote: 10, limiteDia: 0 });

    expect(pedidos).toHaveLength(0); // sem chat: não pede o arquivo de ninguém
    expect(r.indisponiveis).toBe(1);
    expect(meta(banco.tabelas.messages![0]!)).toMatchObject({ media_status: "indisponivel" });
  });

  it("sem tempo no prazo: não começa chamada ao canal", async () => {
    const banco = bancoFalso({ ...baseDeCenario(), messages: [pendente("m1")] });
    const { canal, pedidos } = canalQue({});

    const r = await drenarMidiasPendentes(banco.admin, {
      canal,
      lote: 10,
      limiteDia: 0,
      prazo: 1_000,
      relogio: () => 999,
    });

    expect(r.parou).toBe("prazo");
    expect(pedidos).toHaveLength(0);
  });

  it("lote 0 desliga a drenagem: nem lê o banco", async () => {
    const banco = bancoFalso({ ...baseDeCenario(), messages: [pendente("m1")] });
    const r = await drenarMidiasPendentes(banco.admin, { canal: canalQue({}).canal, lote: 0 });
    expect(r.parou).toBe("desligada");
    expect(banco.rpcs).toHaveLength(0);
  });

  it("sem canal configurado a drenagem espera, sem tocar no banco e sem erro", async () => {
    const banco = bancoFalso({ ...baseDeCenario(), messages: [pendente("m1")] });
    waha.canal = null;
    expect((await drenarMidiasPendentes(banco.admin, { lote: 10 })).parou).toBe("sem_canal");
    expect(banco.rpcs).toHaveLength(0);
  });

  it("sem `canal` nas opções usa o da instalação", async () => {
    const banco = bancoFalso({ ...baseDeCenario(), messages: [pendente("m1")] });
    const { canal, pedidos } = canalQue({
      [idNoCanal("m1")]: { url: "http://waha/m1", erro: false },
    });
    waha.canal = canal;
    const r = await drenarMidiasPendentes(banco.admin, { lote: 10, limiteDia: 0 });
    expect(pedidos).toHaveLength(1);
    expect(r.baixadas).toBe(1);
  });
});

describe("interruptor da instalação (decisão do dono: freio manual de disco)", () => {
  const instalacao = (ligada: boolean | null) => ({
    platform_settings: [{ id: 1, historico_midia_ligada: ligada }],
  });
  const comTrabalho = () => ({
    organizations: [
      { id: ORG, status: "active", settings: { historico_midia: { backfill: true } } },
    ],
    channel_sessions: [
      { id: SESSAO, organization_id: ORG, waha_session_name: "nome-no-canal", status: "WORKING" },
    ],
    contacts: [
      { id: "ct-1", organization_id: ORG, phone_number: "+5511900000001", source_metadata: {} },
    ],
    messages: [pendente("m1")],
  });

  it("DESLIGADO: a drenagem não toca o canal, o orçamento nem as linhas", async () => {
    const banco = bancoFalso({ ...comTrabalho(), ...instalacao(false) });
    const { canal, pedidos } = canalQue({});

    const r = await drenarMidiasPendentes(banco.admin, { canal, lote: 10, limiteDia: 5000 });

    expect(r.parou).toBe("desligada_pela_instalacao");
    expect(pedidos).toHaveLength(0);
    expect(banco.rpcs).toHaveLength(0);
  });

  it("DESLIGADO: o backfill não lê organização nem marca linha", async () => {
    const banco = bancoFalso({ ...comTrabalho(), ...instalacao(false) });
    banco.respostasDeRpc.fn_historico_marcar_midias_pendentes = 50;

    const r = await prepararBackfillDeMidia(banco.admin, {
      agora: new Date("2026-12-03T12:00:00Z"),
    });

    expect(r).toEqual({ desligada: true, organizacoes: 0, marcadas: 0, erros: [] });
    expect(banco.rpcs).toHaveLength(0);
  });

  it("LIGADO (ou a instalação nunca opinou): tudo anda como antes", async () => {
    for (const valor of [true, null]) {
      const banco = bancoFalso({ ...comTrabalho(), ...instalacao(valor) });
      banco.respostasDeRpc.fn_historico_marcar_midias_pendentes = 3;
      const { canal, pedidos } = canalQue({});
      expect(
        (await prepararBackfillDeMidia(banco.admin, { agora: new Date("2026-12-03T12:00:00Z") }))
          .marcadas,
      ).toBe(3);
      await drenarMidiasPendentes(banco.admin, { canal, lote: 10, limiteDia: 0 });
      expect(pedidos, String(valor)).toHaveLength(1);
    }
  });

  it("instalação sem a linha em platform_settings = ligada (o padrão de quem nunca abriu a tela)", async () => {
    const banco = bancoFalso({ ...comTrabalho(), platform_settings: [] });
    expect(await midiaDoHistoricoLigada(banco.admin)).toBe(true);
  });

  it("lê o banco A CADA execução: desligar no meio vale já na seguinte (sem memo)", async () => {
    const banco = bancoFalso({ ...comTrabalho(), ...instalacao(null) });
    const { canal, pedidos } = canalQue({});

    await drenarMidiasPendentes(banco.admin, { canal, lote: 10, limiteDia: 0 });
    expect(pedidos).toHaveLength(1);

    banco.tabelas.platform_settings![0]!.historico_midia_ligada = false; // o administrador clicou
    banco.avancar(301_000);
    const r = await drenarMidiasPendentes(banco.admin, { canal, lote: 10, limiteDia: 0 });
    expect(r.parou).toBe("desligada_pela_instalacao");
    expect(pedidos).toHaveLength(1); // nenhum download novo
  });

  it("não conseguir LER a chave é falha fechada: esta execução não baixa nem marca", async () => {
    const banco = bancoFalso({ ...comTrabalho(), ...instalacao(null) });
    banco.falhasDeLeitura.platform_settings = "connection reset";
    const { canal, pedidos } = canalQue({});

    expect(await midiaDoHistoricoLigada(banco.admin)).toBe(false);
    const r = await drenarMidiasPendentes(banco.admin, { canal, lote: 10, limiteDia: 0 });
    expect(r.parou).toBe("desligada_pela_instalacao");
    expect(pedidos).toHaveLength(0);
    expect((await prepararBackfillDeMidia(banco.admin)).desligada).toBe(true);
  });

  it("a métrica do dia (baixadas hoje / teto) vem do orçamento do dia", async () => {
    const hoje = new Date().toISOString().slice(0, 10);
    const banco = bancoFalso({
      historico_midia_orcamento: [{ dia: hoje, chamadas: 1234 }],
    } as never);
    expect(await lerMetricaDoDia(banco.admin, 5000)).toEqual({ baixadasHoje: 1234, teto: 5000 });
    const vazio = bancoFalso({});
    expect(await lerMetricaDoDia(vazio.admin, 5000)).toEqual({ baixadasHoje: 0, teto: 5000 });
  });
});

describe("backfill opt-in", () => {
  it("configDoBackfill: desligado por padrão, janela 30 e nunca acima do teto da instalação", () => {
    expect(configDoBackfill({})).toEqual({ ligado: false, janelaDias: 30 });
    expect(configDoBackfill(null)).toEqual({ ligado: false, janelaDias: 30 });
    expect(configDoBackfill({ historico_midia: { backfill: true } }, 90)).toEqual({
      ligado: true,
      janelaDias: 30,
    });
    expect(
      configDoBackfill({ historico_midia: { backfill: true, janela_dias: 365 } }, 90).janelaDias,
    ).toBe(90);
    expect(
      configDoBackfill({ historico_midia: { backfill: true, janela_dias: 0 } }, 90).janelaDias,
    ).toBe(1);
    expect(configDoBackfill({ historico_midia: { backfill: "true" } }).ligado).toBe(false);
  });

  it("marca um lote por organização que ligou, dentro da janela", async () => {
    const banco = bancoFalso({
      organizations: [
        {
          id: ORG,
          status: "active",
          settings: { historico_midia: { backfill: true, janela_dias: 14 } },
        },
        { id: "org-sem", status: "active", settings: {} },
        { id: "org-susp", status: "suspended", settings: { historico_midia: { backfill: true } } },
      ],
    });
    banco.respostasDeRpc.fn_historico_marcar_midias_pendentes = 37;
    const agora = new Date("2026-12-03T12:00:00Z");

    const r = await prepararBackfillDeMidia(banco.admin, { agora, teto: 200, maximoDias: 90 });

    expect(r).toEqual({ organizacoes: 1, marcadas: 37, erros: [] });
    const chamadas = banco.rpcs.filter((x) => x.fn === "fn_historico_marcar_midias_pendentes");
    expect(chamadas).toHaveLength(1);
    expect(chamadas[0]!.args).toEqual({
      p_org: ORG,
      p_desde: "2026-11-19T12:00:00.000Z",
      p_limite: 200,
    });
  });

  it("erro no backfill de UMA organização não impede o das outras (erro isolado, registrado em `erros`)", async () => {
    const banco = bancoFalso({
      organizations: [
        { id: "org-a", status: "active", settings: { historico_midia: { backfill: true } } },
        { id: "org-b", status: "active", settings: { historico_midia: { backfill: true } } },
      ],
    });
    banco.respostasDeRpc.fn_historico_marcar_midias_pendentes = 12;
    banco.falhasDeRpc["fn_historico_marcar_midias_pendentes:org-a"] = "deadlock detectado";

    const r = await prepararBackfillDeMidia(banco.admin, {
      agora: new Date("2026-12-03T12:00:00Z"),
    });

    expect(r.organizacoes).toBe(2);
    expect(r.marcadas).toBe(12); // a org-b marcou
    expect(r.erros).toEqual([
      { organizationId: "org-a", erro: expect.stringContaining("deadlock detectado") },
    ]);
    const chamadas = banco.rpcs.filter((x) => x.fn === "fn_historico_marcar_midias_pendentes");
    expect(chamadas.map((x) => x.args.p_org)).toEqual(["org-a", "org-b"]);
  });

  it("o backfill que falha numa empresa NÃO impede a drenagem da mídia de OUTRA empresa", async () => {
    const banco = bancoFalso({
      organizations: [
        { id: "org-a", status: "active", settings: { historico_midia: { backfill: true } } },
        { id: "org-b", status: "active", settings: {} },
      ],
      channel_sessions: [
        { id: "sess-b", organization_id: "org-b", waha_session_name: "nome-b", status: "WORKING" },
      ],
      contacts: [
        {
          id: "ct-b",
          organization_id: "org-b",
          phone_number: "+5511900000009",
          source_metadata: {},
        },
      ],
      messages: [
        pendente("mb", {
          organization_id: "org-b",
          channel_session_id: "sess-b",
          contact_id: "ct-b",
          external_id: "false_5511900000009@c.us_mb",
        }),
      ],
    });
    banco.falhasDeRpc["fn_historico_marcar_midias_pendentes:org-a"] = "boom";
    const { canal, pedidos } = canalQue({
      "false_5511900000009@c.us_mb": { url: "http://waha/mb", erro: false },
    });

    const backfill = await prepararBackfillDeMidia(banco.admin, {
      agora: new Date("2026-12-03T12:00:00Z"),
    });
    const drenagem = await drenarMidiasPendentes(banco.admin, { canal, lote: 10, limiteDia: 0 });

    expect(backfill.erros).toHaveLength(1);
    expect(pedidos).toHaveLength(1);
    expect(drenagem.baixadas).toBe(1);
  });

  it("não marca mais enquanto a fila da organização está cheia", async () => {
    const fila = Array.from({ length: 200 }, (_, i) => pendente(`f${i}`));
    const banco = bancoFalso({
      organizations: [
        { id: ORG, status: "active", settings: { historico_midia: { backfill: true } } },
      ],
      messages: fila,
    });

    const r = await prepararBackfillDeMidia(banco.admin, {
      agora: new Date("2026-12-03T12:00:00Z"),
    });

    expect(r.marcadas).toBe(0);
    expect(banco.rpcs).toHaveLength(0);
  });
});

describe("env", () => {
  it("HISTORICO_MIDIA_LOTE: vazio = 10, 0 desliga, inválido = padrão, teto 50", () => {
    expect(loteDeMidiasDoAmbiente(undefined)).toBe(10);
    expect(loteDeMidiasDoAmbiente("")).toBe(10);
    expect(loteDeMidiasDoAmbiente("0")).toBe(0);
    expect(loteDeMidiasDoAmbiente("25")).toBe(25);
    expect(loteDeMidiasDoAmbiente("-3")).toBe(10);
    expect(loteDeMidiasDoAmbiente("abc")).toBe(10);
    expect(loteDeMidiasDoAmbiente("500")).toBe(50);
  });

  it("HISTORICO_MIDIA_BACKFILL_MAX_DIAS: vazio/inválido = 90", () => {
    expect(maximoDoBackfillDoAmbiente(undefined)).toBe(90);
    expect(maximoDoBackfillDoAmbiente("")).toBe(90);
    expect(maximoDoBackfillDoAmbiente("0")).toBe(90);
    expect(maximoDoBackfillDoAmbiente("180")).toBe(180);
  });

  it("HISTORICO_MIDIA_MAX_POR_DIA: vazio/inválido = 5000, 0 tira o teto", () => {
    expect(tetoPorDiaDoAmbiente(undefined)).toBe(5000);
    expect(tetoPorDiaDoAmbiente("")).toBe(5000);
    expect(tetoPorDiaDoAmbiente("abc")).toBe(5000);
    expect(tetoPorDiaDoAmbiente("-1")).toBe(5000);
    expect(tetoPorDiaDoAmbiente("0")).toBe(0);
    expect(tetoPorDiaDoAmbiente("2000")).toBe(2000);
  });
});
