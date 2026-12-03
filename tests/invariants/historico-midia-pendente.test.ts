/**
 * MÍDIA DO HISTÓRICO IMPORTADO NASCE PENDENTE, E NINGUÉM ACORDA (migration 9909, #87).
 *
 * A importação ao parear gravava imagem e áudio sem arquivo e sem marca: nada
 * pedia a mídia depois. A 9909 faz `fn_importar_historico_wa` marcar `image` e
 * `audio` com `historico_importado = "true"` + `media_status = "pendente"` (e
 * guardar o chat), e entrega o backfill do que já estava gravado. Aqui se mede,
 * contra o banco real:
 *   - o mapeamento: marcas só em imagem e áudio, as duas chaves convivem;
 *   - a INVARIANTE: importar e fazer backfill não emitem NENHUM evento
 *     (`message.*`, `media.*`, `conversation.*`), não abrem demanda e não mexem na
 *     conversa — a contagem antes e depois é a mesma;
 *   - o backfill respeita a janela, a organização e o teto, e é idempotente;
 *   - as funções novas só existem para o `service_role`.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import pg from "pg";

const container = process.env.TEST_DB_CONTAINER;
if (!container) {
  throw new Error("TEST_DB_CONTAINER not set — rode via `pnpm test:db` (scripts/test-db.sh)");
}

const PORT = Number(process.env.TEST_DB_PORT ?? 54329);
const pool = new pg.Pool({
  connectionString: `postgresql://postgres:postgres@127.0.0.1:${PORT}/postgres`,
  max: 3,
});

const ORG = "c0909a00-0000-4000-8000-000000000001";
const OUTRA_ORG = "c0909a00-0000-4000-8000-000000000002";
const SESSAO = "c0909a00-0000-4000-8000-0000000000a1";
const OUTRA_SESSAO = "c0909a00-0000-4000-8000-0000000000a2";

type Linha = Record<string, unknown>;

function linha(over: Linha = {}): Linha {
  return {
    chat_id: "5531909090001@c.us",
    kind: "phone",
    phone: "+5531909090001",
    lid: null,
    notify: "Cliente Antigo",
    external_id: "false_5531909090001@c.us_9A0001",
    direction: "inbound",
    type: "text",
    body: "oi, mensagem antiga",
    media_mime: null,
    sent_at: "2026-11-20T12:00:00Z",
    ack: null,
    raw_type: "chat",
    preview: "oi, mensagem antiga",
    ...over,
  };
}

async function importar(linhas: Linha[], org = ORG, sessao = SESSAO) {
  const { rows } = await pool.query<{
    r: { inseridas: number; duplicadas: number; ignoradas: number };
  }>("select public.fn_importar_historico_wa($1, $2, $3::jsonb) as r", [
    org,
    sessao,
    JSON.stringify(linhas),
  ]);
  return rows[0]!.r;
}

async function contar(sql: string, params: unknown[] = []): Promise<number> {
  const { rows } = await pool.query<{ n: number }>(sql, params);
  return rows[0]!.n;
}

/** Tudo que acordaria alguém: mensagem, mídia derivada, roteamento. */
const eventosQueAcordam = (org = ORG) =>
  contar(
    `select count(*)::int n from event_log
      where organization_id = $1
        and (event_type like 'message.%' or event_type like 'media.%' or event_type like 'conversation.%')`,
    [org],
  );
const demandas = (org = ORG) =>
  contar("select count(*)::int n from demandas where organization_id = $1", [org]);

async function metadataDe(externalId: string, org = ORG): Promise<Linha> {
  const { rows } = await pool.query<{ metadata: Linha }>(
    "select metadata from messages where organization_id = $1 and external_id = $2",
    [org, externalId],
  );
  expect(rows, `mensagem ${externalId}`).toHaveLength(1);
  return rows[0]!.metadata;
}

beforeAll(async () => {
  for (const [id, slug] of [
    [ORG, "org-hist-midia-9909"],
    [OUTRA_ORG, "org-hist-midia-9909-b"],
  ]) {
    await pool.query(
      `insert into organizations (id, slug, legal_name, display_name)
       values ($1, $2, 'Historico Midia LTDA', 'Historico Midia') on conflict (id) do nothing`,
      [id, slug],
    );
  }
  for (const [id, org, nome] of [
    [SESSAO, ORG, "sessao-9909"],
    [OUTRA_SESSAO, OUTRA_ORG, "sessao-9909-b"],
  ]) {
    await pool.query(
      `insert into channel_sessions (id, organization_id, waha_session_name, status, webhook_secret_encrypted)
       values ($1, $2, $3, 'WORKING', '\\x00'::bytea) on conflict (id) do nothing`,
      [id, org, nome],
    );
  }
});

afterAll(async () => {
  await pool.query("delete from organizations where id in ($1, $2)", [ORG, OUTRA_ORG]);
  await pool.end();
});

describe("fn_importar_historico_wa — mapeamento da mídia (9909)", () => {
  it("imagem e áudio nascem pendente, com as duas marcas e o chat; o resto não ganha media_status", async () => {
    const r = await importar([
      linha({
        external_id: "false_5531909090001@c.us_9IMG1",
        type: "image",
        media_mime: "image/jpeg",
        body: null,
        preview: "[image]",
      }),
      linha({
        external_id: "9AUD1",
        direction: "outbound",
        type: "audio",
        media_mime: "audio/ogg",
        body: null,
        preview: "[audio]",
        notify: null,
      }),
      linha({
        external_id: "false_5531909090001@c.us_9VID1",
        type: "video",
        media_mime: "video/mp4",
        body: null,
        preview: "[video]",
      }),
      linha({ external_id: "false_5531909090001@c.us_9TXT1", type: "text" }),
      linha({ external_id: "false_5531909090001@c.us_9NUL1", type: null }),
    ]);
    expect(r).toEqual({ inseridas: 5, duplicadas: 0, ignoradas: 0 });

    const img = await metadataDe("false_5531909090001@c.us_9IMG1");
    expect(img).toMatchObject({
      importada_do_historico: true,
      historico_importado: "true",
      media_status: "pendente",
      waha_chat_id: "5531909090001@c.us",
      fromMe: false,
    });
    const aud = await metadataDe("9AUD1");
    expect(aud).toMatchObject({
      historico_importado: "true",
      media_status: "pendente",
      fromMe: true,
    });
    for (const id of [
      "false_5531909090001@c.us_9VID1",
      "false_5531909090001@c.us_9TXT1",
      "false_5531909090001@c.us_9NUL1",
    ]) {
      const m = await metadataDe(id);
      expect(m, id).toMatchObject({ importada_do_historico: true });
      expect(m, id).not.toHaveProperty("media_status");
      expect(m, id).not.toHaveProperty("historico_importado");
    }
  });

  it("INVARIANTE: importar imagem e áudio não emite evento, não abre demanda e não reabre a conversa", async () => {
    const [ev0, dem0] = [await eventosQueAcordam(), await demandas()];

    await importar([
      linha({
        external_id: "false_5531909090001@c.us_9IMG2",
        type: "image",
        media_mime: "image/jpeg",
        body: null,
        preview: "[image]",
        sent_at: "2026-11-21T10:00:00Z",
      }),
      linha({
        external_id: "false_5531909090001@c.us_9AUD2",
        type: "audio",
        media_mime: "audio/ogg",
        body: null,
        preview: "[audio]",
        sent_at: "2026-11-21T10:01:00Z",
      }),
    ]);

    expect(await eventosQueAcordam(), "evento emitido ao importar mídia").toBe(ev0);
    expect(await demandas(), "demanda aberta ao importar mídia").toBe(dem0);
    const { rows } = await pool.query<{ status: string; unread: number }>(
      `select v.status, v.unread_count_for_assignee unread from conversations v
         join contacts c on c.id = v.contact_id
        where v.organization_id = $1 and c.phone_number = '+5531909090001'`,
      [ORG],
    );
    expect(rows).toEqual([{ status: "closed", unread: 0 }]);
  });

  it("reimportar a mesma mídia não duplica nem regride a marca", async () => {
    const r = await importar([
      linha({
        external_id: "false_5531909090001@c.us_9IMG1",
        type: "image",
        media_mime: "image/jpeg",
        body: null,
        preview: "[image]",
      }),
    ]);
    expect(r).toEqual({ inseridas: 0, duplicadas: 1, ignoradas: 0 });
    expect(await metadataDe("false_5531909090001@c.us_9IMG1")).toMatchObject({
      media_status: "pendente",
    });
  });
});

describe("fn_historico_marcar_midias_pendentes — backfill do que já estava gravado", () => {
  /** Uma linha ANTIGA: sem as marcas que a 9909 passou a gravar. */
  async function legada(
    externalId: string,
    over: { type?: string; sentAt: string; org?: string; sessao?: string; chat?: string },
  ) {
    const org = over.org ?? ORG;
    const sessao = over.sessao ?? SESSAO;
    await importar(
      [
        linha({
          external_id: externalId,
          type: over.type ?? "image",
          media_mime: "image/jpeg",
          body: null,
          preview: "[image]",
          sent_at: over.sentAt,
          chat_id: over.chat ?? "5531909090001@c.us",
          phone: over.chat ? "+5531909090099" : "+5531909090001",
        }),
      ],
      org,
      sessao,
    );
    await pool.query(
      `update messages set metadata = metadata - 'media_status' - 'historico_importado' - 'waha_chat_id'
        where organization_id = $1 and external_id = $2`,
      [org, externalId],
    );
  }

  const marcar = async (org: string, desde: string, limite: number) => {
    const { rows } = await pool.query<{ n: number }>(
      "select public.fn_historico_marcar_midias_pendentes($1, $2::timestamptz, $3) as n",
      [org, desde, limite],
    );
    return rows[0]!.n;
  };

  it("marca só o que está na janela, é imagem/áudio, não tem arquivo e é da organização", async () => {
    await legada("false_5531909090001@c.us_L1", { sentAt: "2026-11-25T10:00:00Z" });
    await legada("false_5531909090001@c.us_L2", { type: "audio", sentAt: "2026-11-24T10:00:00Z" });
    await legada("false_5531909090001@c.us_L3", { sentAt: "2026-01-10T10:00:00Z" }); // fora da janela
    await legada("false_5531909090001@c.us_L4", { type: "video", sentAt: "2026-11-25T11:00:00Z" });
    await legada("false_5531909090001@c.us_L5", { sentAt: "2026-11-25T12:00:00Z" });
    await pool.query(
      "update messages set media_storage_path = 'org/ja-guardada.jpg' where organization_id = $1 and external_id = 'false_5531909090001@c.us_L5'",
      [ORG],
    );
    await legada("false_5531909090002@c.us_L6", {
      org: OUTRA_ORG,
      sessao: OUTRA_SESSAO,
      sentAt: "2026-11-25T10:00:00Z",
      chat: "5531909090002@c.us",
    });
    const [ev0, dem0] = [await eventosQueAcordam(), await demandas()];

    expect(await marcar(ORG, "2026-11-01T00:00:00Z", 100)).toBe(2);

    expect(await metadataDe("false_5531909090001@c.us_L1")).toMatchObject({
      historico_importado: "true",
      media_status: "pendente",
    });
    expect(await metadataDe("false_5531909090001@c.us_L2")).toMatchObject({
      historico_importado: "true",
      media_status: "pendente",
    });
    for (const id of ["L3", "L4", "L5"]) {
      expect(await metadataDe(`false_5531909090001@c.us_${id}`), id).not.toHaveProperty(
        "media_status",
      );
    }
    expect(
      await metadataDe("false_5531909090002@c.us_L6", OUTRA_ORG),
      "outra organização",
    ).not.toHaveProperty("media_status");
    // Marcar não acorda ninguém.
    expect(await eventosQueAcordam(), "evento emitido pelo backfill").toBe(ev0);
    expect(await demandas(), "demanda aberta pelo backfill").toBe(dem0);
  });

  it("é idempotente e respeita o teto, começando pelas mais novas", async () => {
    expect(await marcar(ORG, "2026-11-01T00:00:00Z", 100), "segunda chamada").toBe(0);

    await legada("false_5531909090001@c.us_T1", { sentAt: "2026-11-26T10:00:00Z" });
    await legada("false_5531909090001@c.us_T2", { sentAt: "2026-11-27T10:00:00Z" });
    await legada("false_5531909090001@c.us_T3", { sentAt: "2026-11-28T10:00:00Z" });

    expect(await marcar(ORG, "2026-11-01T00:00:00Z", 2)).toBe(2);
    expect(await metadataDe("false_5531909090001@c.us_T3")).toMatchObject({
      media_status: "pendente",
    });
    expect(await metadataDe("false_5531909090001@c.us_T2")).toMatchObject({
      media_status: "pendente",
    });
    expect(await metadataDe("false_5531909090001@c.us_T1")).not.toHaveProperty("media_status");
    expect(await marcar(ORG, "2026-11-01T00:00:00Z", 2)).toBe(1);
    expect(await marcar(ORG, "2026-11-01T00:00:00Z", 0), "teto zero").toBe(0);
  });
});

describe("fn_historico_somar_midias — métricas na última importação do canal", () => {
  async function importacao(status: string, criada: string) {
    const { rows } = await pool.query<{ id: string }>(
      `insert into importacoes_de_historico (organization_id, channel_session_id, status, dias, created_at)
       values ($1, $2, $3, 30, $4::timestamptz) returning id`,
      [ORG, SESSAO, status, criada],
    );
    return rows[0]!.id;
  }
  const lida = async (id: string) =>
    (
      await pool.query<{ b: number; i: number }>(
        "select midias_baixadas b, midias_indisponiveis i from importacoes_de_historico where id = $1",
        [id],
      )
    ).rows[0]!;

  it("soma na mais recente que não está rodando; a rodando e as outras ficam como estavam", async () => {
    const antiga = await importacao("concluida", "2026-11-01T00:00:00Z");
    const recente = await importacao("concluida", "2026-11-10T00:00:00Z");
    // A rodada em andamento grava os próprios totais: a soma não pode tocá-la.
    const rodando = await importacao("rodando", "2026-11-20T00:00:00Z");

    await pool.query("select public.fn_historico_somar_midias($1, $2, 5, 2)", [ORG, SESSAO]);
    await pool.query("select public.fn_historico_somar_midias($1, $2, 1, 0)", [ORG, SESSAO]);
    await pool.query("select public.fn_historico_somar_midias($1, $2, 0, 0)", [ORG, SESSAO]);

    expect(await lida(recente)).toEqual({ b: 6, i: 2 });
    expect(await lida(antiga)).toEqual({ b: 0, i: 0 });
    expect(await lida(rodando)).toEqual({ b: 0, i: 0 });
  });

  it("não escreve em importação de outra organização", async () => {
    const antes = await contar(
      "select coalesce(sum(midias_baixadas), 0)::int n from importacoes_de_historico where organization_id = $1",
      [ORG],
    );
    await pool.query("select public.fn_historico_somar_midias($1, $2, 9, 9)", [OUTRA_ORG, SESSAO]);
    const depois = await contar(
      "select coalesce(sum(midias_baixadas), 0)::int n from importacoes_de_historico where organization_id = $1",
      [ORG],
    );
    expect(depois).toBe(antes);
  });
});

// ─── 9910: reserva no banco, patch guardado, teto diário ─────────────────────────────────

const R1 = "c0909a00-0000-4000-8000-0000000000b1"; // empresa ativa, canal saudável e canal parado
const R2 = "c0909a00-0000-4000-8000-0000000000b2"; // empresa ativa, canal saudável
const R3 = "c0909a00-0000-4000-8000-0000000000b3"; // empresa suspensa
const S_OK = "c0909a00-0000-4000-8000-0000000000c1";
const S_PARADA = "c0909a00-0000-4000-8000-0000000000c2";
const S_OK2 = "c0909a00-0000-4000-8000-0000000000c3";
const S_SUSP = "c0909a00-0000-4000-8000-0000000000c4";

type Reservada = {
  id: string;
  organization_id: string;
  channel_session_id: string;
  external_id: string;
  waha_session_name: string;
  phone_number: string | null;
  metadata: Linha;
};

describe("fn_historico_reservar_midias (9910)", () => {
  beforeAll(async () => {
    for (const [id, slug, status] of [
      [R1, "org-hist-midia-r1", "active"],
      [R2, "org-hist-midia-r2", "active"],
      [R3, "org-hist-midia-r3", "suspended"],
    ]) {
      await pool.query(
        `insert into organizations (id, slug, legal_name, display_name, status)
         values ($1, $2, 'Reserva LTDA', 'Reserva', $3) on conflict (id) do nothing`,
        [id, slug, status],
      );
    }
    for (const [id, org, nome, status] of [
      [S_OK, R1, "s-ok", "WORKING"],
      [S_PARADA, R1, "s-parada", "STOPPED"],
      [S_OK2, R2, "s-ok2", "WORKING"],
      [S_SUSP, R3, "s-susp", "WORKING"],
    ]) {
      await pool.query(
        `insert into channel_sessions (id, organization_id, waha_session_name, status, webhook_secret_encrypted)
         values ($1, $2, $3, $4, '\\x00'::bytea) on conflict (id) do nothing`,
        [id, org, nome, status],
      );
    }
  });

  afterAll(async () => {
    await pool.query("delete from organizations where id in ($1, $2, $3)", [R1, R2, R3]);
  });

  /** Esvazia a fila do banco (o arquivo inteiro compartilha o banco): cada teste parte do zero. */
  const limparFila = () =>
    pool.query(
      `update messages set metadata = jsonb_set(metadata, '{media_status}', '"stored"')
        where (metadata ->> 'media_status') = 'pendente'`,
    );

  /** `n` imagens importadas (pendentes) para o canal, com o telefone do contato pedido. */
  async function pendentes(
    org: string,
    sessao: string,
    prefixo: string,
    n: number,
    dia: string,
    fone: string,
  ) {
    await importar(
      Array.from({ length: n }, (_, i) =>
        linha({
          chat_id: `${fone}@c.us`,
          phone: `+${fone}`,
          external_id: `false_${fone}@c.us_${prefixo}${i}`,
          type: "image",
          media_mime: "image/jpeg",
          body: null,
          preview: "[image]",
          sent_at: `${dia}T10:${String(i).padStart(2, "0")}:00Z`,
        }),
      ),
      org,
      sessao,
    );
  }

  const reservar = async (lote: number, cliente: Pick<pg.Pool, "query"> = pool) => {
    const { rows } = await cliente.query<Reservada>(
      "select * from public.fn_historico_reservar_midias($1, 300)",
      [lote],
    );
    return rows;
  };
  const ids = (rs: Reservada[]) => rs.map((r) => r.external_id).sort();

  it("A1: 60 pendentes de canal parado e de empresa suspensa NÃO travam as 3 de um canal saudável", async () => {
    await limparFila();
    // As do canal parado e da empresa suspensa são mais NOVAS: seriam as primeiras de uma leitura global.
    await pendentes(R1, S_PARADA, "PAR", 60, "2026-11-20", "5531909091001");
    await pendentes(R3, S_SUSP, "SUS", 5, "2026-11-21", "5531909091003");
    await pendentes(R1, S_OK, "OK", 3, "2026-11-01", "5531909091002");

    const reservadas = await reservar(10);

    expect(ids(reservadas)).toEqual([
      "false_5531909091002@c.us_OK0",
      "false_5531909091002@c.us_OK1",
      "false_5531909091002@c.us_OK2",
    ]);
    for (const r of reservadas) {
      expect(r).toMatchObject({
        organization_id: R1,
        channel_session_id: S_OK,
        waha_session_name: "s-ok",
      });
      expect(r.metadata).toHaveProperty("reservada_ate");
    }
    // As de canal parado e de empresa suspensa não foram tocadas.
    const { rows } = await pool.query<{ n: number }>(
      `select count(*)::int n from messages
        where channel_session_id in ($1, $2) and (metadata ->> 'media_status') = 'pendente'
          and not (metadata ? 'reservada_ate')`,
      [S_PARADA, S_SUSP],
    );
    expect(rows[0]!.n).toBe(65);
  });

  it("A1: uma empresa com fila enorme não monopoliza o lote (um por canal, em rodízio)", async () => {
    await limparFila();
    await pendentes(R1, S_OK, "GRA", 30, "2026-11-20", "5531909092001");
    await pendentes(R2, S_OK2, "OUT", 2, "2026-10-01", "5531909092002");

    const reservadas = await reservar(4);

    expect(reservadas).toHaveLength(4);
    const porCanal = (c: string) => reservadas.filter((r) => r.channel_session_id === c).length;
    expect(porCanal(S_OK2), "a empresa pequena entra no lote").toBe(2);
    expect(porCanal(S_OK)).toBe(2);
    // E de cada canal vêm as mais NOVAS.
    expect(ids(reservadas.filter((r) => r.channel_session_id === S_OK))).toEqual([
      "false_5531909092001@c.us_GRA28",
      "false_5531909092001@c.us_GRA29",
    ]);
  });

  it("M4: a reserva vale 5 min, a segunda chamada recebe outras linhas e a vencida volta à fila", async () => {
    await limparFila();
    await pendentes(R1, S_OK, "RES", 4, "2026-11-20", "5531909093001");

    const a = await reservar(2);
    const b = await reservar(2);
    expect(a).toHaveLength(2);
    expect(b).toHaveLength(2);
    expect(ids(a).filter((x) => ids(b).includes(x))).toEqual([]);
    expect(await reservar(2), "tudo reservado").toHaveLength(0);

    await pool.query(
      `update messages set metadata = jsonb_set(metadata, '{reservada_ate}', to_jsonb((now() - interval '1 second')::text))
        where external_id = any($1::text[])`,
      [ids(a)],
    );
    expect(ids(await reservar(10))).toEqual(ids(a));
  });

  it("M4: duas transações SIMULTÂNEAS recebem linhas diferentes (for update skip locked)", async () => {
    await limparFila();
    await pendentes(R1, S_OK, "SKP", 6, "2026-11-20", "5531909094001");
    const c1 = await pool.connect();
    const c2 = await pool.connect();
    try {
      await c1.query("begin");
      const a = await reservar(3, c1); // reservou e NÃO commitou: as linhas seguem travadas
      const b = await reservar(3, c2); // outra execução do cron, ao mesmo tempo
      await c1.query("commit");
      expect(a).toHaveLength(3);
      expect(b).toHaveLength(3);
      expect(ids(a).filter((x) => ids(b).includes(x))).toEqual([]);
    } finally {
      await c1.query("rollback").catch(() => undefined);
      c1.release();
      c2.release();
    }
  });

  it("M6: o contato de OUTRA organização nunca vem junto com a mídia", async () => {
    await limparFila();
    await pendentes(R1, S_OK, "CTT", 1, "2026-11-22", "5531909095001");
    await pendentes(R2, S_OK2, "CTX", 1, "2026-10-22", "5531909095002");
    // Aponta a mensagem da R1 para o contato da R2: nenhum caminho do produto faz isto, e a FK não impede.
    await pool.query(
      `update messages set contact_id = (select id from contacts where organization_id = $1 and phone_number = '+5531909095002')
        where organization_id = $2 and external_id = 'false_5531909095001@c.us_CTT0'`,
      [R2, R1],
    );

    const reservadas = await reservar(10);
    const dela = reservadas.find((r) => r.external_id === "false_5531909095001@c.us_CTT0")!;
    const certa = reservadas.find((r) => r.external_id === "false_5531909095002@c.us_CTX0")!;

    expect(dela.phone_number, "telefone de outra empresa vazou").toBeNull();
    expect(certa.phone_number).toBe("+5531909095002");
  });
});

describe("fn_historico_aplicar_midia e fn_historico_contar_tentativa (9910): patch guardado", () => {
  const AP_ORG = "c0909a00-0000-4000-8000-0000000000d1";
  const AP_SESSAO = "c0909a00-0000-4000-8000-0000000000e1";

  beforeAll(async () => {
    await pool.query(
      `insert into organizations (id, slug, legal_name, display_name)
       values ($1, 'org-hist-midia-ap', 'Aplicar LTDA', 'Aplicar') on conflict (id) do nothing`,
      [AP_ORG],
    );
    await pool.query(
      `insert into channel_sessions (id, organization_id, waha_session_name, status, webhook_secret_encrypted)
       values ($1, $2, 'ap', 'WORKING', '\\x00'::bytea) on conflict (id) do nothing`,
      [AP_SESSAO, AP_ORG],
    );
  });

  afterAll(async () => {
    await pool.query("delete from organizations where id = $1", [AP_ORG]);
  });

  async function nova(sufixo: string): Promise<string> {
    const ext = `false_5531909096001@c.us_${sufixo}`;
    await importar(
      [
        linha({
          chat_id: "5531909096001@c.us",
          phone: "+5531909096001",
          external_id: ext,
          type: "image",
          media_mime: "image/jpeg",
          body: null,
          preview: "[image]",
        }),
      ],
      AP_ORG,
      AP_SESSAO,
    );
    const { rows } = await pool.query<{ id: string }>(
      "select id from messages where organization_id = $1 and external_id = $2",
      [AP_ORG, ext],
    );
    return rows[0]!.id;
  }
  const aplicar = async (
    id: string,
    de: string,
    patch: Linha,
    url: string | null = null,
    limpar = false,
    org = AP_ORG,
  ) =>
    (
      await pool.query<{ ok: boolean }>(
        "select public.fn_historico_aplicar_midia($1, $2, $3, $4::jsonb, $5, $6) as ok",
        [org, id, de, JSON.stringify(patch), url, limpar],
      )
    ).rows[0]!.ok;
  const contar = async (id: string, chave: string, limite: number) =>
    (
      await pool.query<{ r: string | null }>(
        "select public.fn_historico_contar_tentativa($1, $2, $3, $4) as r",
        [AP_ORG, id, chave, limite],
      )
    ).rows[0]!.r;
  const estado = async (id: string) =>
    (
      await pool.query<{ metadata: Linha; media_url: string | null }>(
        "select metadata, media_url from messages where id = $1",
        [id],
      )
    ).rows[0]!;

  it("aplica o patch (mantendo o resto do metadata) e solta a reserva", async () => {
    const id = await nova("AP1");
    await pool.query(
      'update messages set metadata = metadata || \'{"reservada_ate": "2099-01-01T00:00:00Z"}\'::jsonb where id = $1',
      [id],
    );

    expect(
      await aplicar(id, "pendente", { media_status: "solicitada" }, "http://waha/ap1.jpg"),
    ).toBe(true);

    const e = await estado(id);
    expect(e.media_url).toBe("http://waha/ap1.jpg");
    expect(e.metadata).toMatchObject({
      media_status: "solicitada",
      historico_importado: "true",
      importada_do_historico: true,
      waha_chat_id: "5531909096001@c.us",
    });
    expect(e.metadata).not.toHaveProperty("reservada_ate");
  });

  it("M1: linha anonimizada (metadata zerado) ou já resolvida NÃO é regravada, por nenhum dos caminhos", async () => {
    const id = await nova("AP2");
    // A LGPD zera o metadata e a referência do arquivo durante o download de 15 s.
    await pool.query(
      "update messages set metadata = '{}'::jsonb, external_id = 'anonimizado-ap2', media_url = null where id = $1",
      [id],
    );

    expect(
      await aplicar(id, "pendente", { media_status: "solicitada" }, "http://waha/ap2.jpg"),
    ).toBe(false);
    expect(await aplicar(id, "pendente", { media_status: "indisponivel" })).toBe(false);
    expect(await aplicar(id, "solicitada", { media_status: "pendente" }, null, true)).toBe(false);
    expect(await contar(id, "tentativas_midia", 3)).toBeNull();
    expect(await contar(id, "timeouts_midia", 20)).toBeNull();

    const e = await estado(id);
    expect(e.metadata).toEqual({});
    expect(e.media_url).toBeNull();
  });

  it("M1: linha que outro caminho já resolveu não volta para pendente nem ganha outra URL", async () => {
    const id = await nova("AP3");
    expect(
      await aplicar(id, "pendente", { media_status: "solicitada" }, "http://waha/primeiro.jpg"),
    ).toBe(true);
    expect(
      await aplicar(id, "pendente", { media_status: "solicitada" }, "http://waha/segundo.jpg"),
    ).toBe(false);
    expect((await estado(id)).media_url).toBe("http://waha/primeiro.jpg");
  });

  it("o rollback do pedido que não saiu desfaz só o que ainda é `solicitada`, e limpa a URL", async () => {
    const id = await nova("AP4");
    await aplicar(id, "pendente", { media_status: "solicitada" }, "http://waha/ap4.jpg");
    expect(await aplicar(id, "solicitada", { media_status: "pendente" }, null, true)).toBe(true);
    const e = await estado(id);
    expect(e.media_url).toBeNull();
    expect(e.metadata).toMatchObject({ media_status: "pendente", historico_importado: "true" });
  });

  it("não escreve em linha de outra organização", async () => {
    const id = await nova("AP5");
    expect(await aplicar(id, "pendente", { media_status: "indisponivel" }, null, false, ORG)).toBe(
      false,
    );
    expect((await estado(id)).metadata).toMatchObject({ media_status: "pendente" });
  });

  it("conta tentativas e vira indisponivel no limite, de forma atômica e sem tocar no resto", async () => {
    const id = await nova("AP6");
    expect(await contar(id, "tentativas_midia", 3)).toBe("pendente");
    expect(await contar(id, "tentativas_midia", 3)).toBe("pendente");
    expect(await contar(id, "tentativas_midia", 3)).toBe("indisponivel");
    expect((await estado(id)).metadata).toMatchObject({
      media_status: "indisponivel",
      tentativas_midia: 3,
      historico_importado: "true",
    });
    expect(await contar(id, "tentativas_midia", 3), "já não está pendente").toBeNull();
  });

  it("M3: os tempos esgotados têm contador e limite próprios, sem gastar as tentativas", async () => {
    const id = await nova("AP7");
    for (let i = 0; i < 19; i++) expect(await contar(id, "timeouts_midia", 20)).toBe("pendente");
    expect((await estado(id)).metadata).toMatchObject({ timeouts_midia: 19 });
    expect((await estado(id)).metadata).not.toHaveProperty("tentativas_midia");
    expect(await contar(id, "timeouts_midia", 20)).toBe("indisponivel");
  });

  it("recusa chave de contador desconhecida", async () => {
    const id = await nova("AP8");
    await expect(contar(id, "media_status", 3)).rejects.toThrow(/historico_midia_chave_invalida/);
  });
});

describe("fn_historico_midias_do_dia (9910): base do teto diário", () => {
  const D_ORG = "c0909a00-0000-4000-8000-0000000000f1";
  const noDia = async () =>
    (await pool.query<{ n: number }>("select public.fn_historico_midias_do_dia() as n")).rows[0]!.n;
  const emitir = (source: string, tipo = "media.persist_requested") =>
    pool.query(
      "select public.emit_event($1, 'message', gen_random_uuid(), '{}'::jsonb, $2::jsonb, $3)",
      [tipo, JSON.stringify({ source }), D_ORG],
    );

  beforeAll(async () => {
    await pool.query(
      `insert into organizations (id, slug, legal_name, display_name)
       values ($1, 'org-hist-midia-dia', 'Dia LTDA', 'Dia') on conflict (id) do nothing`,
      [D_ORG],
    );
  });
  afterAll(async () => {
    await pool.query("delete from organizations where id = $1", [D_ORG]);
  });

  it("conta só os pedidos de mídia do histórico das últimas 24 h", async () => {
    const antes = await noDia();
    await emitir("historico_importado");
    await emitir("historico_importado");
    await emitir("webhook"); // mídia ao vivo: não conta
    await emitir("historico_importado", "media.derive_requested"); // outro tipo: não conta
    expect(await noDia()).toBe(antes + 2);

    // Um pedido de ontem sai da conta.
    await pool.query(
      `update event_log set created_at = now() - interval '25 hours'
        where id = (select id from event_log where organization_id = $1 and event_type = 'media.persist_requested'
                      and (metadata ->> 'source') = 'historico_importado' order by created_at desc limit 1)`,
      [D_ORG],
    );
    expect(await noDia()).toBe(antes + 1);
  });
});

describe("exposição das funções e índices novos", () => {
  it("anon e authenticated não executam; service_role executa", async () => {
    const assinaturas = [
      "public.fn_importar_historico_wa(uuid,uuid,jsonb)",
      "public.fn_historico_marcar_midias_pendentes(uuid,timestamptz,int)",
      "public.fn_historico_somar_midias(uuid,uuid,int,int)",
      "public.fn_historico_reservar_midias(int,int)",
      "public.fn_historico_aplicar_midia(uuid,uuid,text,jsonb,text,boolean)",
      "public.fn_historico_contar_tentativa(uuid,uuid,text,int)",
      "public.fn_historico_midias_do_dia()",
    ];
    for (const a of assinaturas) {
      const { rows } = await pool.query<{ anon: boolean; auth: boolean; svc: boolean }>(
        `select has_function_privilege('anon', $1, 'execute') anon,
                has_function_privilege('authenticated', $1, 'execute') auth,
                has_function_privilege('service_role', $1, 'execute') svc`,
        [a],
      );
      expect(rows[0], a).toEqual({ anon: false, auth: false, svc: true });
    }
  });

  it("o índice parcial do event_log (teto diário) existe", async () => {
    const { rows } = await pool.query<{ indexname: string }>(
      "select indexname from pg_indexes where schemaname = 'public' and indexname = 'event_log_midia_historico_idx'",
    );
    expect(rows).toHaveLength(1);
  });

  it("os dois índices parciais existem", async () => {
    const { rows } = await pool.query<{ indexname: string }>(
      `select indexname from pg_indexes
        where schemaname = 'public' and tablename = 'messages'
          and indexname in ('messages_midia_historico_pendente_idx', 'messages_midia_historico_candidata_idx')`,
    );
    expect(rows.map((r) => r.indexname).sort()).toEqual([
      "messages_midia_historico_candidata_idx",
      "messages_midia_historico_pendente_idx",
    ]);
  });
});
