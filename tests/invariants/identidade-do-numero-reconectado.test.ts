import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import pg from "pg";
import { afterAll, describe, expect, it } from "vitest";

if (!process.env.TEST_DB_CONTAINER) throw new Error("Rode via pnpm test:db");
const pool = new pg.Pool({
  connectionString: `postgresql://postgres:postgres@127.0.0.1:${process.env.TEST_DB_PORT}/postgres`,
});
afterAll(() => pool.end());

async function fixture() {
  const org = randomUUID();
  const velha = randomUUID();
  const nova = randomUUID();
  await pool.query(
    "insert into organizations(id,slug,legal_name,display_name) values($1,$2,'Identidade','Identidade')",
    [org, org],
  );
  await pool.query(
    `insert into channel_sessions(id,organization_id,waha_session_name,phone_number,status,archived_at,webhook_secret_encrypted,metadata)
    values($1,$3,$4,'5511999999999','STOPPED',now(),decode('00','hex'),'{"guardar_historico":true,"config_original":"preservada"}'),
          ($2,$3,$5,null,'WORKING',null,decode('00','hex'),jsonb_build_object('historico_pareamento_em',now()))`,
    [velha, nova, org, `old_${velha.replaceAll("-", "")}`, `new_${nova.replaceAll("-", "")}`],
  );
  return { org, velha, nova };
}
async function confirmar(
  f: { org: string; nova: string },
  numero: string | null = "5511999999999",
) {
  return (
    await pool.query("select fn_confirmar_identidade_canal($1,$2,$3) as id", [
      f.org,
      f.nova,
      numero,
    ])
  ).rows[0].id as string;
}
function lote(externalId = "false_5511988888888@c.us_AUDIT1") {
  return [
    {
      chat_id: "5511988888888@c.us",
      kind: "phone",
      phone: "+5511988888888",
      external_id: externalId,
      direction: "inbound",
      type: "text",
      body: "Histórico sintético",
      sent_at: "2026-12-01T10:00:00Z",
      preview: "Histórico sintético",
    },
  ];
}
async function importar(org: string, canal: string, id?: string) {
  return (
    await pool.query("select fn_importar_historico_wa($1,$2,$3::jsonb) as r", [
      org,
      canal,
      JSON.stringify(lote(id)),
    ])
  ).rows[0].r;
}

describe("a identidade sobrevive à sessão técnica do WhatsApp", () => {
  it("a atualização do baseline sobre histórico e fila existentes preserva os vínculos", async () => {
    const f = await fixture();
    await confirmar(f);
    await importar(f.org, f.velha);
    const antes = await pool.query("select id,conversation_id,channel_session_id from messages where organization_id=$1", [f.org]);
    const fila = await pool.query("insert into importacoes_de_historico(organization_id,channel_session_id,status,dias,desde,ate,origem,escopo) values($1,$2,'aguardando',null,'2026-12-01T00:00:00Z','2026-12-03T00:00:00Z','pareamento','todos') returning id", [f.org, f.velha]);
    const reaplicacao = spawnSync("docker", ["exec", "-i", process.env.TEST_DB_CONTAINER!, "psql", "-U", "postgres", "-d", "postgres", "-v", "ON_ERROR_STOP=1", "-q", "-f", "-"], {
      input: readFileSync("supabase/baseline.sql", "utf8"), encoding: "utf8", maxBuffer: 32 * 1024 * 1024,
    });
    expect(reaplicacao.status, reaplicacao.stderr.slice(-3000)).toBe(0);
    expect((await pool.query("select id,conversation_id,channel_session_id from messages where organization_id=$1", [f.org])).rows).toEqual(antes.rows);
    expect((await pool.query("select origem,status from importacoes_de_historico where id=$1", [fila.rows[0].id])).rows[0]).toEqual({ origem: "pareamento", status: "aguardando" });
    expect(await confirmar(f)).toBe(f.velha);
  }, 120_000);

  it("histórico existente antes de excluir conserva os mesmos IDs após a reconexão", async () => {
    const f = await fixture();
    await pool.query("update channel_sessions set archived_at=null,status='WORKING' where id=$1", [
      f.velha,
    ]);
    await importar(f.org, f.velha);
    const antes = await pool.query(
      "select m.id as mensagem,c.id as conversa from messages m join conversations c on c.id=m.conversation_id where m.organization_id=$1",
      [f.org],
    );
    await pool.query("update channel_sessions set archived_at=now(),status='STOPPED' where id=$1", [
      f.velha,
    ]);
    expect(await confirmar(f)).toBe(f.velha);
    expect((await importar(f.org, f.nova)).duplicadas).toBe(1);
    const depois = await pool.query(
      "select m.id as mensagem,c.id as conversa from messages m join conversations c on c.id=m.conversation_id where m.organization_id=$1",
      [f.org],
    );
    expect(depois.rows).toEqual(antes.rows);
    expect(depois.rows).toHaveLength(1);
  });

  it("dois pareamentos concorrentes não criam duas identidades ativas do número", async () => {
    const f = await fixture();
    const segunda = randomUUID();
    await pool.query(
      "insert into channel_sessions(id,organization_id,waha_session_name,status,webhook_secret_encrypted) values($1,$2,$3,'WORKING',decode('00','hex'))",
      [segunda, f.org, `new_${segunda.replaceAll("-", "")}`],
    );
    const resultados = await Promise.allSettled([confirmar(f), confirmar({ ...f, nova: segunda })]);
    expect(resultados.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    expect(resultados.filter((r) => r.status === "rejected")).toHaveLength(1);
    const { rows } = await pool.query(
      "select id from channel_sessions where organization_id=$1 and archived_at is null and phone_number='5511999999999'",
      [f.org],
    );
    expect(rows.map((r) => r.id)).toEqual([f.velha]);
  });

  it("reconectar o mesmo número recupera o ID antigo, opções e marcador de pareamento", async () => {
    const f = await fixture();
    expect(await confirmar(f)).toBe(f.velha);
    expect(await confirmar(f)).toBe(f.velha);
    const { rows } = await pool.query(
      "select * from channel_sessions where organization_id=$1 order by id",
      [f.org],
    );
    const velha = rows.find((r) => r.id === f.velha);
    const nova = rows.find((r) => r.id === f.nova);
    expect(velha.archived_at).toBeNull();
    expect(velha.metadata).toMatchObject({
      guardar_historico: true,
      config_original: "preservada",
      identidade_config_pendente: true,
    });
    expect(velha.metadata.historico_pareamento_em).toBeTruthy();
    expect(nova.metadata.historico_pareamento_em).toBeUndefined();
    expect(nova.metadata.adotada_por).toBe(f.velha);
  });

  it("importação agendada com ID temporário escreve no canal recuperado", async () => {
    const f = await fixture();
    await confirmar(f);
    expect((await importar(f.org, f.nova)).inseridas).toBe(1);
    const { rows } = await pool.query(
      "select channel_session_id from messages where organization_id=$1",
      [f.org],
    );
    expect(rows.map((r) => r.channel_session_id)).toEqual([f.velha]);
  });

  it("reimportar mensagem existente não cria conversa vazia em outra sessão", async () => {
    const f = await fixture();
    await confirmar(f);
    await importar(f.org, f.velha);
    expect((await importar(f.org, f.nova)).duplicadas).toBe(1);
    expect(
      (
        await pool.query("select count(*)::int as n from conversations where organization_id=$1", [
          f.org,
        ])
      ).rows[0].n,
    ).toBe(1);
  });

  it("IDs alternativos da mesma mensagem também deduplicam", async () => {
    const f = await fixture();
    await confirmar(f);
    await importar(f.org, f.velha);
    expect((await importar(f.org, f.nova, "false_123456789@lid_AUDIT1")).duplicadas).toBe(1);
    expect(
      (
        await pool.query("select count(*)::int as n from conversations where organization_id=$1", [
          f.org,
        ])
      ).rows[0].n,
    ).toBe(1);
  });

  it("canal arquivado sem redirecionamento não aceita lote", async () => {
    const f = await fixture();
    await expect(importar(f.org, f.velha)).rejects.toThrow("channel_session_archived");
  });

  it("inserção direta não cria conversa em canal arquivado", async () => {
    const f = await fixture();
    const contato = randomUUID();
    await pool.query(
      "insert into contacts(id,organization_id,display_name) values($1,$2,'Teste')",
      [contato, f.org],
    );
    await expect(
      pool.query(
        "insert into conversations(organization_id,contact_id,channel_session_id,status) values($1,$2,$3,'closed')",
        [f.org, contato, f.velha],
      ),
    ).rejects.toThrow("channel_session_archived");
  });

  it("outro número não renomeia a identidade recuperada", async () => {
    const f = await fixture();
    await confirmar(f);
    await expect(confirmar(f, "5511888888888")).rejects.toThrow("channel_number_changed");
    expect(
      (await pool.query("select phone_number from channel_sessions where id=$1", [f.velha])).rows[0]
        .phone_number,
    ).toBe("5511999999999");
  });

  it("writer direto também não troca número de canal com histórico", async () => {
    const f = await fixture();
    await confirmar(f);
    await importar(f.org, f.velha);
    await expect(
      pool.query("update channel_sessions set phone_number='5511888888888' where id=$1", [f.velha]),
    ).rejects.toThrow("channel_number_changed");
  });

  it("não acompanha alias de outra organização", async () => {
    const f = await fixture();
    const outra = await fixture();
    await pool.query(
      "update channel_sessions set metadata=jsonb_build_object('adotada_por',$2::text),archived_at=now() where id=$1",
      [f.nova, outra.nova],
    );
    await expect(confirmar(f, null)).rejects.toThrow("channel_identity_invalid");
  });

  it("alias cíclico falha sem laço infinito", async () => {
    const f = await fixture();
    await pool.query(
      "update channel_sessions set metadata=jsonb_build_object('adotada_por',$1::text),archived_at=now() where id=$1",
      [f.nova],
    );
    await expect(confirmar(f, null)).rejects.toThrow("channel_identity_invalid");
  });

  it("não permite escrita de mensagem no canal arquivado nem vínculo divergente", async () => {
    const f = await fixture();
    await confirmar(f);
    await importar(f.org, f.velha);
    const msg = (await pool.query("select * from messages where organization_id=$1", [f.org]))
      .rows[0];
    await expect(
      pool.query(
        "insert into messages(organization_id,conversation_id,channel_session_id,contact_id,direction,type,body) values($1,$2,$3,$4,'inbound','text','Teste')",
        [f.org, msg.conversation_id, f.nova, msg.contact_id],
      ),
    ).rejects.toThrow("channel_session_archived");
  });

  it("RPCs de identidade não são executáveis por anon/authenticated", async () => {
    const { rows } = await pool.query(
      "select has_function_privilege('anon','public.fn_confirmar_identidade_canal(uuid,uuid,text)','execute') as anon,has_function_privilege('authenticated','public.fn_confirmar_identidade_canal(uuid,uuid,text)','execute') as authenticated",
    );
    expect(rows[0]).toEqual({ anon: false, authenticated: false });
  });
});
