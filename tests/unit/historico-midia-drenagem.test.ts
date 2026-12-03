/**
 * Mídia do histórico importado (#87): a regra de resolver uma pendente, a
 * drenagem em lote do cron e o backfill opt-in.
 *
 * Banco e canal são de mentira, mas o que se mede é o que o produto promete:
 * cada pendente termina `solicitada` (com UM `media.persist_requested` de origem
 * `historico_importado`) ou `indisponivel`, a drenagem respeita lote, canal
 * `WORKING` e empresa operante, e NADA além do pedido de persistência é emitido
 * (zero `message.received`, zero `media.derive_requested`).
 */
import { describe, expect, it, vi } from "vitest";

vi.mock("@/lib/logger", () => ({ logger: { warn: vi.fn(), error: vi.fn(), info: vi.fn() } }));
const waha = vi.hoisted(() => ({ canal: null as unknown }));
vi.mock("@/lib/waha/client", () => ({ getWahaClient: () => waha.canal }));

import {
  configDoBackfill,
  drenarMidiasPendentes,
  idsNoCanalDaLinha,
  loteDeMidiasDoAmbiente,
  maximoDoBackfillDoAmbiente,
  prepararBackfillDeMidia,
  resolverUmaMidia,
  type CanalDeMidia,
} from "@/lib/channels/historico/midia";

type Linha = Record<string, unknown>;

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

function bancoFalso(
  seed: Partial<Record<"messages" | "organizations" | "channel_sessions" | "contacts", Linha[]>>,
) {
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
  let leituras = 0;

  const admin = {
    rpc(fn: string, args: Record<string, unknown>) {
      rpcs.push({ fn, args });
      return Promise.resolve({ data: respostasDeRpc[fn] ?? null, error: null });
    },
    from(tabela: string) {
      return {
        select(_colunas: string, opcoes?: { count?: string; head?: boolean }) {
          leituras += 1;
          const filtros: Array<(l: Linha) => boolean> = [];
          let ordem: string | null = null;
          let limite = Infinity;
          const q = {
            eq: (c: string, v: unknown) => (filtros.push((l) => valorDe(l, c) === v), q),
            in: (c: string, vs: unknown[]) => (filtros.push((l) => vs.includes(valorDe(l, c))), q),
            order: (c: string) => ((ordem = c), q),
            limit: (n: number) => ((limite = n), q),
            then: (ok: (v: unknown) => unknown) => {
              let achadas = tabelas[tabela]!.filter((l) => filtros.every((f) => f(l)));
              if (ordem)
                achadas = [...achadas].sort((a, b) =>
                  String(b[ordem!]).localeCompare(String(a[ordem!])),
                );
              if (opcoes?.head)
                return Promise.resolve(ok({ data: null, count: achadas.length, error: null }));
              return Promise.resolve(
                ok({ data: achadas.slice(0, limite).map((l) => structuredClone(l)), error: null }),
              );
            },
          };
          return q;
        },
        update(patch: Linha) {
          const filtros: Array<(l: Linha) => boolean> = [];
          const aplicar = () => {
            const alvos = tabelas[tabela]!.filter((l) => filtros.every((f) => f(l)));
            for (const a of alvos) Object.assign(a, structuredClone(patch));
            return alvos;
          };
          const q = {
            eq: (c: string, v: unknown) => (filtros.push((l) => valorDe(l, c) === v), q),
            select: async () => ({ data: aplicar().map((l) => ({ id: l.id })), error: null }),
            then: (ok: (v: unknown) => unknown) => {
              aplicar();
              return Promise.resolve(ok({ error: null }));
            },
          };
          return q;
        },
      };
    },
  };
  return { admin: admin as never, tabelas, rpcs, respostasDeRpc, leituras: () => leituras };
}

function canalQue(
  respostas: Record<string, { url: string | null; erro: boolean } | "rede" | "tempo" | "http500">,
) {
  const pedidos: Array<[string, string, string]> = [];
  const canal: CanalDeMidia = {
    async baixarMidiaDaMensagem(sessao, chat, id) {
      pedidos.push([sessao, chat, id]);
      const r = respostas[id];
      if (r === "rede") throw new Error("fetch failed");
      if (r === "tempo") throw new Error("waha_timeout: o WAHA não terminou de responder");
      if (r === "http500") throw new Error("waha_media_500");
      return r ?? { url: null, erro: false };
    },
  };
  return { canal, pedidos };
}

const ORG = "org-1";
const SESSAO = "sess-1";

function pendente(id: string, extra: Linha = {}): Linha {
  return {
    id,
    organization_id: ORG,
    conversation_id: "cv-1",
    channel_session_id: SESSAO,
    contact_id: "ct-1",
    external_id: `false_5511900000001@c.us_${id}`,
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

const ORG_OPERANTE = { id: ORG, status: "active" };
const SESSAO_WORKING = {
  id: SESSAO,
  organization_id: ORG,
  waha_session_name: "nome-no-canal",
  status: "WORKING",
};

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

describe("resolverUmaMidia", () => {
  const pedido = (id = "m1", meta: Linha | null = null, extra: Linha = {}) => ({
    organizationId: ORG,
    conversationId: "cv-1",
    mensagem: { id, metadata: meta ?? (pendente(id).metadata as Linha) },
    nomeNoCanal: "nome-no-canal",
    chatId: "5511900000001@c.us",
    messageIdNoCanal: `false_5511900000001@c.us_${id}`,
    ...extra,
  });

  it("com URL: grava media_url, marca solicitada, mantém as duas marcas e emite UM pedido de persistência", async () => {
    const banco = bancoFalso({ messages: [pendente("m1")] });
    const { canal } = canalQue({
      "false_5511900000001@c.us_m1": { url: "http://waha/m1.ogg", erro: false },
    });

    const v = await resolverUmaMidia(banco.admin, canal, pedido());

    expect(v).toBe("baixada");
    const m = banco.tabelas.messages![0]!;
    expect(m.media_url).toBe("http://waha/m1.ogg");
    expect(m.metadata).toMatchObject({
      media_status: "solicitada",
      historico_importado: "true",
      importada_do_historico: true,
    });
    expect(banco.rpcs).toHaveLength(1);
    expect(banco.rpcs[0]).toMatchObject({
      fn: "emit_event",
      args: {
        p_event_type: "media.persist_requested",
        p_metadata: { source: "historico_importado" },
        p_organization_id: ORG,
      },
    });
  });

  it("`erro: true` do canal: indisponivel de uma vez, sem URL e sem evento", async () => {
    const banco = bancoFalso({ messages: [pendente("m1")] });
    const { canal } = canalQue({ "false_5511900000001@c.us_m1": { url: null, erro: true } });

    expect(await resolverUmaMidia(banco.admin, canal, pedido())).toBe("indisponivel");
    expect(banco.tabelas.messages![0]!.metadata).toMatchObject({ media_status: "indisponivel" });
    expect(banco.tabelas.messages![0]!.media_url).toBeNull();
    expect(banco.rpcs).toHaveLength(0);
  });

  it("sem URL e sem erro: conta tentativa (1, 2) e vira indisponivel na 3ª", async () => {
    const banco = bancoFalso({ messages: [pendente("m1")] });
    const { canal } = canalQue({});
    const tentar = async () => {
      const m = banco.tabelas.messages![0]!;
      return resolverUmaMidia(banco.admin, canal, pedido("m1", m.metadata as Linha));
    };

    expect(await tentar()).toBe("pendente");
    expect(banco.tabelas.messages![0]!.metadata).toMatchObject({
      media_status: "pendente",
      tentativas_midia: 1,
    });
    expect(await tentar()).toBe("pendente");
    expect(banco.tabelas.messages![0]!.metadata).toMatchObject({ tentativas_midia: 2 });
    expect(await tentar()).toBe("indisponivel");
    expect(banco.tabelas.messages![0]!.metadata).toMatchObject({
      media_status: "indisponivel",
      tentativas_midia: 3,
    });
    expect(banco.rpcs).toHaveLength(0);
  });

  it("tempo esgotado conta tentativa e deixa pendente", async () => {
    const banco = bancoFalso({ messages: [pendente("m1")] });
    const { canal } = canalQue({ "false_5511900000001@c.us_m1": "tempo" });
    expect(await resolverUmaMidia(banco.admin, canal, pedido())).toBe("pendente");
    expect(banco.tabelas.messages![0]!.metadata).toMatchObject({ tentativas_midia: 1 });
  });

  it("HTTP de erro DA MENSAGEM conta tentativa e sobe; canal fora do ar só conta se pedido", async () => {
    const a = bancoFalso({ messages: [pendente("m1")] });
    await expect(
      resolverUmaMidia(
        a.admin,
        canalQue({ "false_5511900000001@c.us_m1": "http500" }).canal,
        pedido(),
      ),
    ).rejects.toThrow("waha_media_500");
    expect(a.tabelas.messages![0]!.metadata).toMatchObject({ tentativas_midia: 1 });

    const semContar = bancoFalso({ messages: [pendente("m1")] });
    await expect(
      resolverUmaMidia(
        semContar.admin,
        canalQue({ "false_5511900000001@c.us_m1": "rede" }).canal,
        pedido(),
      ),
    ).rejects.toThrow("fetch failed");
    expect(semContar.tabelas.messages![0]!.metadata).not.toHaveProperty("tentativas_midia");

    const contando = bancoFalso({ messages: [pendente("m1")] });
    await expect(
      resolverUmaMidia(
        contando.admin,
        canalQue({ "false_5511900000001@c.us_m1": "rede" }).canal,
        pedido("m1", null, { contarFalhaDeRede: true }),
      ),
    ).rejects.toThrow("fetch failed");
    expect(contando.tabelas.messages![0]!.metadata).toMatchObject({ tentativas_midia: 1 });
  });

  it("perdeu a corrida (a linha já não está pendente): não grava nem emite", async () => {
    const jaSolicitada = pendente("m1", {
      metadata: { historico_importado: "true", media_status: "solicitada" },
    });
    const banco = bancoFalso({ messages: [jaSolicitada] });
    const { canal } = canalQue({
      "false_5511900000001@c.us_m1": { url: "http://waha/m1.ogg", erro: false },
    });

    const v = await resolverUmaMidia(
      banco.admin,
      canal,
      pedido(
        "m1",
        { historico_importado: "true", media_status: "pendente" },
        { soSePendente: true },
      ),
    );

    expect(v).toBe("ja_resolvida");
    expect(banco.tabelas.messages![0]!.media_url).toBeNull();
    expect(banco.rpcs).toHaveLength(0);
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
  });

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
      "false_5511900000001@c.us_m3": { url: "http://waha/m3", erro: false },
      "false_5511900000001@c.us_m2": { url: null, erro: true },
    });

    const r = await drenarMidiasPendentes(banco.admin, { canal, lote: 2 });

    expect(pedidos.map((p) => p[2])).toEqual([
      "false_5511900000001@c.us_m3",
      "false_5511900000001@c.us_m2",
    ]);
    expect(pedidos[0]![0]).toBe("nome-no-canal");
    expect(r).toMatchObject({
      examinadas: 2,
      baixadas: 1,
      indisponiveis: 1,
      chamadas: 2,
      parou: "lote",
    });
    const status = Object.fromEntries(
      banco.tabelas.messages!.map((m) => [m.id, (m.metadata as Linha).media_status]),
    );
    expect(status).toEqual({ m1: "pendente", m2: "indisponivel", m3: "solicitada" });
    expect(banco.rpcs.find((x) => x.fn === "fn_historico_somar_midias")?.args).toEqual({
      p_org: ORG,
      p_session: SESSAO,
      p_baixadas: 1,
      p_indisponiveis: 1,
    });
  });

  it("INVARIANTE: o único evento emitido é `media.persist_requested`, e um por mídia baixada", async () => {
    const banco = bancoFalso({
      ...baseDeCenario(),
      messages: [
        pendente("m1"),
        pendente("m2"),
        pendente("m3", { metadata: { historico_importado: "true", media_status: "pendente" } }),
      ],
    });
    const { canal } = canalQue({
      "false_5511900000001@c.us_m1": { url: "http://waha/m1", erro: false },
      "false_5511900000001@c.us_m2": { url: "http://waha/m2", erro: false },
      "false_5511900000001@c.us_m3": { url: "http://waha/m3", erro: false },
    });

    const r = await drenarMidiasPendentes(banco.admin, { canal, lote: 10 });

    const emitidos = banco.rpcs
      .filter((x) => x.fn === "emit_event")
      .map((x) => x.args.p_event_type);
    expect(r.baixadas).toBe(3);
    expect(emitidos).toEqual([
      "media.persist_requested",
      "media.persist_requested",
      "media.persist_requested",
    ]);
    expect(emitidos).not.toContain("media.derive_requested");
    expect(emitidos).not.toContain("message.received");
    for (const m of banco.tabelas.messages!) {
      expect(m.metadata).toMatchObject({ historico_importado: "true" });
    }
  });

  it("pula canal que não está WORKING e empresa que não é operante, sem chamar o canal", async () => {
    const banco = bancoFalso({
      ...baseDeCenario(),
      messages: [
        pendente("parada", { channel_session_id: "sess-parada" }),
        pendente("susp", { organization_id: "org-susp", channel_session_id: "sess-susp" }),
      ],
    });
    const { canal, pedidos } = canalQue({});

    const r = await drenarMidiasPendentes(banco.admin, { canal, lote: 10 });

    expect(pedidos).toHaveLength(0);
    expect(r.chamadas).toBe(0);
    expect(
      banco.tabelas.messages!.every((m) => (m.metadata as Linha).media_status === "pendente"),
    ).toBe(true);
  });

  it("canal fora do ar para a drenagem SEM gastar a tentativa de ninguém", async () => {
    const banco = bancoFalso({ ...baseDeCenario(), messages: [pendente("m1"), pendente("m2")] });
    const { canal, pedidos } = canalQue({
      "false_5511900000001@c.us_m1": "rede",
      "false_5511900000001@c.us_m2": "rede",
    });

    const r = await drenarMidiasPendentes(banco.admin, { canal, lote: 10 });

    expect(r.parou).toBe("erro_do_canal");
    expect(pedidos).toHaveLength(1);
    for (const m of banco.tabelas.messages!)
      expect(m.metadata).not.toHaveProperty("tentativas_midia");
  });

  it("sem tempo no prazo: não começa chamada ao canal", async () => {
    const banco = bancoFalso({ ...baseDeCenario(), messages: [pendente("m1")] });
    const { canal, pedidos } = canalQue({});

    const r = await drenarMidiasPendentes(banco.admin, {
      canal,
      lote: 10,
      prazo: 1_000,
      relogio: () => 999,
    });

    expect(r.parou).toBe("prazo");
    expect(pedidos).toHaveLength(0);
  });

  it("sem canal configurado a drenagem espera, sem ler o banco e sem erro", async () => {
    const banco = bancoFalso({ ...baseDeCenario(), messages: [pendente("m1")] });
    waha.canal = null;
    expect((await drenarMidiasPendentes(banco.admin, { lote: 10 })).parou).toBe("sem_canal");
    expect(banco.leituras()).toBe(0);
  });

  it("sem `canal` nas opções usa o da instalação", async () => {
    const banco = bancoFalso({ ...baseDeCenario(), messages: [pendente("m1")] });
    const { canal, pedidos } = canalQue({
      "false_5511900000001@c.us_m1": { url: "http://waha/m1", erro: false },
    });
    waha.canal = canal;
    const r = await drenarMidiasPendentes(banco.admin, { lote: 10 });
    expect(pedidos).toHaveLength(1);
    expect(r.baixadas).toBe(1);
  });

  it("lote 0 desliga a drenagem: nem lê o banco", async () => {
    const banco = bancoFalso({ ...baseDeCenario(), messages: [pendente("m1")] });
    const r = await drenarMidiasPendentes(banco.admin, { canal: canalQue({}).canal, lote: 0 });
    expect(r.parou).toBe("desligada");
    expect(banco.leituras()).toBe(0);
  });

  it("linha sem chat conhecido vira indisponivel e não fica na frente da fila", async () => {
    const banco = bancoFalso({
      ...baseDeCenario(),
      contacts: [{ id: "ct-1", phone_number: null, source_metadata: {} }],
      messages: [pendente("m1", { external_id: "3A99", direction: "outbound" })],
    });
    const { canal, pedidos } = canalQue({});

    const r = await drenarMidiasPendentes(banco.admin, { canal, lote: 10 });

    expect(pedidos).toHaveLength(0);
    expect(r.indisponiveis).toBe(1);
    expect(banco.tabelas.messages![0]!.metadata).toMatchObject({ media_status: "indisponivel" });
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
});
