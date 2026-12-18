import { randomUUID } from "node:crypto";
import pg from "pg";
import { afterAll, describe, expect, it } from "vitest";

if (!process.env.TEST_DB_CONTAINER) throw new Error("Rode via pnpm test:db");
const pool = new pg.Pool({
  connectionString: `postgresql://postgres:postgres@127.0.0.1:${process.env.TEST_DB_PORT}/postgres`,
});
afterAll(() => pool.end());

async function fixture(guardar = true) {
  const org = randomUUID();
  const canal = randomUUID();
  await pool.query(
    "insert into organizations(id,slug,legal_name,display_name) values($1,$2,'Pareamento','Pareamento')",
    [org, org],
  );
  await pool.query(
    `insert into channel_sessions(id,organization_id,waha_session_name,status,webhook_secret_encrypted,metadata)
    values($1,$2,$3,'WORKING',decode('00','hex'),$4)`,
    [canal, org, `teste_${canal.replaceAll("-", "")}`, { guardar_historico: guardar }],
  );
  return { org, canal };
}
async function registrar(
  f: { org: string; canal: string },
  status: string,
  dias = 365,
): Promise<boolean> {
  const { rows } = await pool.query("select fn_agendar_historico_do_pareamento($1,$2,$3,$4) as r", [
    f.org,
    f.canal,
    status,
    dias,
  ]);
  return rows[0].r;
}
async function preparar(org: string): Promise<number> {
  return (await pool.query("select fn_preparar_historico_do_pareamento($1) as r", [org])).rows[0].r;
}
async function job(org: string) {
  return (
    await pool.query(
      "select * from importacoes_de_historico where organization_id=$1 and origem='pareamento'",
      [org],
    )
  ).rows[0];
}
async function vencerEspera(id: string) {
  await pool.query(
    "update importacoes_de_historico set pareamento_estado=jsonb_set(pareamento_estado,'{proxima_em}',to_jsonb(now()-interval '1 second')) where id=$1",
    [id],
  );
}
async function finalizar(org: string, id: string): Promise<string> {
  return (await pool.query("select fn_finalizar_passagem_do_pareamento($1,$2) as r", [org, id]))
    .rows[0].r;
}

describe("o histórico do pareamento sobrevive ao processo e respeita a identidade", () => {
  it("WORKING de restart sem QR não cria importação", async () => {
    const f = await fixture();
    expect(await registrar(f, "WORKING")).toBe(false);
    expect(await job(f.org)).toBeUndefined();
  });

  it("QR e WORKING em conexões separadas criam uma espera durável de 90 segundos", async () => {
    const f = await fixture();
    expect(await registrar(f, "SCAN_QR_CODE")).toBe(false);
    const outraConexao = await pool.connect();
    try {
      expect(
        (
          await outraConexao.query(
            "select fn_agendar_historico_do_pareamento($1,$2,'WORKING',120) as r",
            [f.org, f.canal],
          )
        ).rows[0].r,
      ).toBe(true);
    } finally {
      outraConexao.release();
    }
    const imp = await job(f.org);
    expect(imp).toMatchObject({
      channel_session_id: f.canal,
      status: "aguardando",
      origem: "pareamento",
      dias: null,
      escopo: "todos",
    });
    // O created_at legado tem precisão de segundos; a intenção mantém milissegundos.
    const espera = Date.parse(imp.pareamento_estado.proxima_em) - Date.parse(imp.created_at);
    expect(espera).toBeGreaterThanOrEqual(89_000);
    expect(espera).toBeLessThan(91_000);
    expect(await preparar(f.org)).toBe(0);
    await vencerEspera(imp.id);
    expect(await preparar(f.org)).toBe(1);
    expect((await job(f.org)).status).toBe("rodando");
  });

  it("duas entregas WORKING concorrentes criam um único trabalho", async () => {
    const f = await fixture();
    await registrar(f, "SCAN_QR_CODE");
    expect(
      (await Promise.all([registrar(f, "WORKING"), registrar(f, "WORKING")])).filter(Boolean),
    ).toHaveLength(1);
    expect(
      (
        await pool.query(
          "select count(*)::int as n from importacoes_de_historico where organization_id=$1",
          [f.org],
        )
      ).rows[0].n,
    ).toBe(1);
  });

  it("escolha de acervo desligado e QR vencido não importam", async () => {
    const desligada = await fixture(false);
    await registrar(desligada, "SCAN_QR_CODE");
    expect(await registrar(desligada, "WORKING")).toBe(false);
    const vencida = await fixture();
    await registrar(vencida, "SCAN_QR_CODE");
    await pool.query(
      "update channel_sessions set metadata=jsonb_set(metadata,'{historico_pareamento_em}',to_jsonb(now()-interval '31 minutes')) where id=$1",
      [vencida.canal],
    );
    expect(await registrar(vencida, "WORKING")).toBe(false);
  });

  it("falha ao criar trabalho preserva o QR para a tentativa seguinte", async () => {
    const f = await fixture();
    await registrar(f, "SCAN_QR_CODE");
    await pool.query(
      "alter table importacoes_de_historico add constraint teste_pareamento_recusado check(origem <> 'pareamento') not valid",
    );
    try {
      await expect(registrar(f, "WORKING")).rejects.toMatchObject({ code: "23514" });
    } finally {
      await pool.query(
        "alter table importacoes_de_historico drop constraint teste_pareamento_recusado",
      );
    }
    expect(
      (
        await pool.query(
          "select metadata ? 'historico_pareamento_em' as qr from channel_sessions where id=$1",
          [f.canal],
        )
      ).rows[0].qr,
    ).toBe(true);
    expect(await registrar(f, "WORKING")).toBe(true);
  });

  it("passagens incompletas e erros não contam como histórico estabilizado", async () => {
    const f = await fixture();
    await registrar(f, "SCAN_QR_CODE");
    await registrar(f, "WORKING");
    const imp = await job(f.org);
    await vencerEspera(imp.id);
    await preparar(f.org);
    expect(await finalizar(f.org, imp.id)).toBe("rodando");
    await pool.query("update importacoes_de_historico set status='concluida' where id=$1", [
      imp.id,
    ]);
    expect(await finalizar(f.org, imp.id)).toBe("aguardando");
    expect((await job(f.org)).pareamento_estado.quietas).toBe(1);
    await vencerEspera(imp.id);
    await preparar(f.org);
    await pool.query("update importacoes_de_historico set status='erro',erro='rede' where id=$1", [
      imp.id,
    ]);
    expect(await finalizar(f.org, imp.id)).toBe("aguardando");
    expect((await job(f.org)).pareamento_estado).toMatchObject({ quietas: 0, erros: 1 });
    for (let i = 0; i < 2; i++) {
      await vencerEspera(imp.id);
      await preparar(f.org);
      await pool.query("update importacoes_de_historico set status='concluida' where id=$1", [
        imp.id,
      ]);
      expect(await finalizar(f.org, imp.id)).toBe(i === 0 ? "aguardando" : "concluida");
    }
  });

  it("não promove trabalho de outro tenant nem concorre com importação manual", async () => {
    const f = await fixture();
    const outra = await fixture();
    await registrar(f, "SCAN_QR_CODE");
    await registrar(f, "WORKING");
    const imp = await job(f.org);
    await vencerEspera(imp.id);
    expect(await preparar(outra.org)).toBe(0);
    await pool.query(
      "insert into importacoes_de_historico(organization_id,channel_session_id,status,dias,origem) values($1,$2,'rodando',30,'manual')",
      [f.org, f.canal],
    );
    expect(await preparar(f.org)).toBe(0);
    await pool.query(
      "update importacoes_de_historico set status='concluida' where organization_id=$1 and origem='manual'",
      [f.org],
    );
    expect(await preparar(f.org)).toBe(1);
    expect(
      (
        await pool.query(
          "select has_function_privilege('anon','fn_agendar_historico_do_pareamento(uuid,uuid,text,integer)','execute') as anon",
        )
      ).rows[0].anon,
    ).toBe(false);
  });

  it("restart entre concluir uma passagem e reagendar não perde o trabalho", async () => {
    const f = await fixture();
    await registrar(f, "SCAN_QR_CODE");
    await registrar(f, "WORKING");
    const imp = await job(f.org);
    await vencerEspera(imp.id);
    await preparar(f.org);
    await pool.query("update importacoes_de_historico set status='concluida' where id=$1", [
      imp.id,
    ]);
    // Sem chamar finalizar: representa o processo encerrado naquele instante.
    expect(await preparar(f.org)).toBe(0);
    expect((await job(f.org)).status).toBe("aguardando");
    expect((await job(f.org)).pareamento_estado).toMatchObject({
      passagens: 1,
      quietas: 1,
      passagem_em_andamento: false,
    });
    expect(await preparar(f.org)).toBe(0);
    expect((await job(f.org)).pareamento_estado.passagens).toBe(1);
  });

  it("adoção entre QR e WORKING transfere o marcador e enfileira no canal histórico", async () => {
    const f = await fixture();
    const historica = randomUUID();
    await pool.query(
      `insert into channel_sessions(id,organization_id,waha_session_name,status,webhook_secret_encrypted,metadata,phone_number,archived_at)
       values($1,$2,$3,'STOPPED',decode('00','hex'),'{"guardar_historico":true}','5511987654321',now())`,
      [historica, f.org, `antiga_${historica.replaceAll("-", "")}`],
    );
    await registrar(f, "SCAN_QR_CODE");
    const adotada = await pool.query(
      "select fn_confirmar_identidade_canal($1,$2,'5511987654321') as id",
      [f.org, f.canal],
    );
    expect(adotada.rows[0].id).toBe(historica);
    expect(await registrar({ org: f.org, canal: historica }, "WORKING")).toBe(true);
    expect((await job(f.org)).channel_session_id).toBe(historica);
    expect(await registrar(f, "WORKING")).toBe(false);
  });
});
