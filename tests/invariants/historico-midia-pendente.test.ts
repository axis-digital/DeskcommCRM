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

describe("exposição das funções e índices novos", () => {
  it("anon e authenticated não executam; service_role executa", async () => {
    const assinaturas = [
      "public.fn_importar_historico_wa(uuid,uuid,jsonb)",
      "public.fn_historico_marcar_midias_pendentes(uuid,timestamptz,int)",
      "public.fn_historico_somar_midias(uuid,uuid,int,int)",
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
