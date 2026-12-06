import { randomUUID } from "node:crypto";
import { beforeAll, describe, expect, it } from "vitest";
import { countAs, sql } from "./gov-helpers";

/**
 * `historico_midia_canal` (migration 9911, PR #88): as métricas e o cursor do rodízio da mídia do
 * histórico POR CANAL. Membro da organização lê a linha do próprio canal e NÃO a da vizinha (nos
 * dois sentidos); ninguém além do `service_role` escreve (o cron e a rodada somam pelas funções).
 */
const orgA = randomUUID(),
  orgB = randomUUID();
const sessA = randomUUID(),
  sessB = randomUUID();
const membroA = randomUUID(),
  membroB = randomUUID();

beforeAll(() => {
  sql(
    `insert into auth.users (id, email) values ('${membroA}', 'midia-a@invariant.test'), ('${membroB}', 'midia-b@invariant.test');`,
  );
  for (const [org, sess, membro] of [
    [orgA, sessA, membroA],
    [orgB, sessB, membroB],
  ] as const) {
    sql(`insert into organizations (id, slug, legal_name, display_name) values ('${org}', '${org}', 'Midia', 'Midia');
      insert into user_organizations (user_id, organization_id, role, accepted_at) values ('${membro}', '${org}', 'agent', now());
      insert into channel_sessions (id, organization_id, waha_session_name, webhook_secret_encrypted) values ('${sess}', '${org}', '${sess}', '\\x00');
      select public.fn_historico_somar_midias('${org}', '${sess}', 3, 1);`);
  }
});

describe("historico_midia_canal: RLS", () => {
  it("o membro lê a linha do próprio canal (controle positivo) e ZERO da organização vizinha, nos dois sentidos", () => {
    expect(
      countAs(
        membroA,
        `select count(*) from historico_midia_canal where channel_session_id = '${sessA}';`,
      ),
    ).toBe(1);
    expect(
      countAs(
        membroA,
        `select count(*) from historico_midia_canal where channel_session_id = '${sessB}';`,
      ),
    ).toBe(0);
    expect(
      countAs(
        membroB,
        `select count(*) from historico_midia_canal where channel_session_id = '${sessA}';`,
      ),
    ).toBe(0);
    expect(
      countAs(
        membroB,
        `select count(*) from historico_midia_canal where channel_session_id = '${sessB}';`,
      ),
    ).toBe(1);
  });

  it("escrita só pelo service_role: authenticated e anon não inserem, atualizam nem apagam", () => {
    expect(
      sql(`select has_table_privilege('authenticated','public.historico_midia_canal','insert'),
        has_table_privilege('authenticated','public.historico_midia_canal','update'),
        has_table_privilege('authenticated','public.historico_midia_canal','delete'),
        has_table_privilege('anon','public.historico_midia_canal','select'),
        has_table_privilege('service_role','public.historico_midia_canal','insert'),
        has_table_privilege('service_role','public.historico_midia_canal','update');`),
    ).toBe("f|f|f|f|t|t");
    expect(() =>
      sql(`set role authenticated;
        select set_config('request.jwt.claims', '{"sub":"${membroA}"}', false);
        update historico_midia_canal set baixadas = 999999 where channel_session_id = '${sessA}';`),
    ).toThrow(/permission denied/);
  });

  it("a soma do canal acumula e ignora canal que não é da organização informada", () => {
    sql(`select public.fn_historico_somar_midias('${orgA}', '${sessA}', 2, 0);
      select public.fn_historico_somar_midias('${orgB}', '${sessA}', 100, 100);`);
    expect(
      sql(
        `select baixadas || '|' || indisponiveis from historico_midia_canal where channel_session_id = '${sessA}';`,
      ),
    ).toBe("5|1");
  });
});
