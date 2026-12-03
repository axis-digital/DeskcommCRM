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
  tetoPorDiaDoAmbiente,
  type CanalDeMidia,
  type ModoDaMidia,
} from "@/lib/channels/historico/midia";

type Linha = Record<string, unknown>;
type Tabela = "messages" | "organizations" | "channel_sessions" | "contacts";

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
    ...Object.fromEntries(
      Object.entries(seed).map(([k, v]) => [k, v!.map((l) => structuredClone(l))]),
    ),
  };
  const rpcs: Array<{ fn: string; args: Record<string, unknown> }> = [];
  const respostasDeRpc: Record<string, unknown> = {};
  let relogio = Date.parse("2026-12-03T12:00:00Z");

  const emPendente = (m: Linha) =>
    meta(m).media_status === "pendente" && meta(m).historico_importado === "true";

  /** O contrato de `fn_historico_reservar_midias` (9910). */
  function reservar(lote: number, segundos: number) {
    const sessoes = tabelas.channel_sessions!.filter(
      (s) =>
        s.status === "WORKING" &&
        tabelas.organizations!.some((o) => o.id === s.organization_id && o.status === "active"),
    );
    const porSessao = sessoes.map((s) =>
      tabelas
        .messages!.filter(
          (m) =>
            m.channel_session_id === s.id &&
            m.organization_id === s.organization_id &&
            emPendente(m) &&
            !(
              typeof meta(m).reservada_ate === "string" &&
              Date.parse(meta(m).reservada_ate as string) >= relogio
            ),
        )
        .sort((a, b) => String(b.sent_at).localeCompare(String(a.sent_at)))
        .slice(0, lote)
        .map((m, rn) => ({ m, rn, s })),
    );
    const escolhidas = porSessao
      .flat()
      .sort((a, b) => a.rn - b.rn || String(b.m.sent_at).localeCompare(String(a.m.sent_at)))
      .slice(0, lote);
    for (const { m } of escolhidas) {
      meta(m).reservada_ate = new Date(relogio + segundos * 1000).toISOString();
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
      if (fn === "fn_historico_midias_do_dia") {
        return Promise.resolve({ data: respostasDeRpc[fn] ?? 0, error: null });
      }
      return Promise.resolve({ data: respostasDeRpc[fn] ?? null, error: null });
    },
    from(tabela: string) {
      return {
        select(_colunas: string, opcoes?: { count?: string; head?: boolean }) {
          const filtros: Array<(l: Linha) => boolean> = [];
          const q = {
            eq: (c: string, v: unknown) => (filtros.push((l) => valorDe(l, c) === v), q),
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
    for (const m of ["waha_media_404", "waha_media_410", "waha_media_500", "waha_media_422"]) {
      expect(classificarFalhaDoCanal(new Error(m)), m).toBe("mensagem");
    }
    for (const m of [
      "waha_media_408",
      "waha_media_429",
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
      for (const falha of ["rede", "http503"] as const) {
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

    it("o rollback do emit só desfaz o que ainda é `solicitada`, e preserva o resto do metadata", async () => {
      const banco = cenario();
      const { canal } = canalQue({ [idNoCanal("m1")]: { url: "http://waha/m1", erro: false } });
      const original = (banco.admin as unknown as { rpc: (fn: string, a?: Linha) => unknown }).rpc;
      (banco.admin as unknown as { rpc: unknown }).rpc = (fn: string, args?: Linha) =>
        fn === "emit_event"
          ? Promise.resolve({ data: null, error: { message: "event_log fora do ar" } })
          : original.call(banco.admin, fn, args);

      await expect(resolverUmaMidia(banco.admin, canal, pedido("m1", "rodada"))).rejects.toThrow(
        /emit_event/,
      );
      expect(linha(banco).media_url).toBeNull();
      expect(meta(linha(banco))).toMatchObject({
        media_status: "pendente",
        historico_importado: "true",
        importada_do_historico: true,
      });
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

  describe("M5: teto diário de volume", () => {
    it("com o teto atingido não reserva nem chama o canal", async () => {
      const banco = bancoFalso({ ...baseDeCenario(), messages: [pendente("m1")] });
      banco.respostasDeRpc.fn_historico_midias_do_dia = 5000;
      const { canal, pedidos } = canalQue({});

      const r = await drenarMidiasPendentes(banco.admin, { canal, lote: 10, limiteDia: 5000 });

      expect(r).toMatchObject({ parou: "teto_diario", pedidos_nas_24h: 5000, examinadas: 0 });
      expect(pedidos).toHaveLength(0);
      expect(banco.rpcs.some((x) => x.fn === "fn_historico_reservar_midias")).toBe(false);
    });

    it("perto do teto, o lote encolhe para o que resta no dia", async () => {
      const banco = bancoFalso({
        ...baseDeCenario(),
        messages: Array.from({ length: 6 }, (_, i) =>
          pendente(`m${i}`, { sent_at: `2026-11-0${i + 1}T00:00:00Z` }),
        ),
      });
      banco.respostasDeRpc.fn_historico_midias_do_dia = 4998;
      const { canal, pedidos } = canalQue({});

      await drenarMidiasPendentes(banco.admin, { canal, lote: 10, limiteDia: 5000 });

      expect(pedidos).toHaveLength(2);
      expect(banco.rpcs.find((x) => x.fn === "fn_historico_reservar_midias")?.args.p_lote).toBe(2);
    });

    it("limiteDia 0 tira o teto (nem consulta o volume)", async () => {
      const banco = bancoFalso({ ...baseDeCenario(), messages: [pendente("m1")] });
      const { canal, pedidos } = canalQue({});
      await drenarMidiasPendentes(banco.admin, { canal, lote: 10, limiteDia: 0 });
      expect(pedidos).toHaveLength(1);
      expect(banco.rpcs.some((x) => x.fn === "fn_historico_midias_do_dia")).toBe(false);
    });

    it("sem `limiteDia` nas opções vale o do ambiente (5000 por padrão)", async () => {
      const banco = bancoFalso({ ...baseDeCenario(), messages: [pendente("m1")] });
      banco.respostasDeRpc.fn_historico_midias_do_dia = 5000;
      const r = await drenarMidiasPendentes(banco.admin, { canal: canalQue({}).canal, lote: 10 });
      expect(r.parou).toBe("teto_diario");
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

    expect(r).toEqual({ organizacoes: 1, marcadas: 37 });
    const chamadas = banco.rpcs.filter((x) => x.fn === "fn_historico_marcar_midias_pendentes");
    expect(chamadas).toHaveLength(1);
    expect(chamadas[0]!.args).toEqual({
      p_org: ORG,
      p_desde: "2026-11-19T12:00:00.000Z",
      p_limite: 200,
    });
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
