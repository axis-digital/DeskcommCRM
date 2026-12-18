import { beforeAll, describe, expect, it } from "vitest";

import {
  GOV_AGENT_A,
  GOV_CONTACT_1,
  GOV_CONTACT_2,
  GOV_ORG,
  GOV_PIPELINE,
  GOV_STAGE,
  countAs,
  lastLine,
  seedGov,
  sql,
  writeCountAs,
} from "./gov-helpers";

// 9908 é a migration desta entrega; cada caso tem negócio próprio.
const id = (n: number) => `9908aaaa-0000-4000-8000-${n.toString(16).padStart(12, "0")}`;
const ORG_B = "9908bbbb-0000-4000-8000-000000000001";
const CT_B = "9908bbbb-0000-4000-8000-000000000002";

function negocio(n: number, contato: string | null = GOV_CONTACT_1): string {
  const lead = id(n);
  sql(`insert into public.crm_leads
    (id,organization_id,pipeline_id,stage_id,contact_id,title,status,value_cents,owner_kind,owner_user_id)
    values ('${lead}','${GOV_ORG}','${GOV_PIPELINE}','${GOV_STAGE}',${contato ? `'${contato}'` : "null"},
      'Demanda de teste ${n}','open',12345,'user','${GOV_AGENT_A}');`);
  return lead;
}
function classificar(lead: string, tipo = "suporte", motivo = "Suporte de teste"): Record<string, unknown> {
  return JSON.parse(lastLine(sql(`set role service_role;
    select public.fn_crm_atendimento_classificar('${GOV_ORG}','${lead}','${motivo}',
      '${tipo}','${GOV_AGENT_A}','open')::text;`))) as Record<string, unknown>;
}
function atualizar(lead: string, revision: number, patch: Record<string, unknown>): Record<string, unknown> {
  return JSON.parse(lastLine(sql(`set role service_role;
    select public.fn_crm_atendimento_atualizar('${GOV_ORG}','${lead}','${GOV_AGENT_A}',${revision},
      '${JSON.stringify(patch)}'::jsonb)::text;`))) as Record<string, unknown>;
}
function comercial(lead: string): string {
  return lastLine(sql(`select jsonb_build_array(id,pipeline_id,stage_id,status,value_cents,owner_kind,owner_user_id)::text
    from public.crm_leads where organization_id='${GOV_ORG}' and id='${lead}';`));
}
function demanda(lead: string): Record<string, unknown> {
  return JSON.parse(lastLine(sql(`select to_jsonb(d)::text from public.demandas d
    where organization_id='${GOV_ORG}' and lead_id='${lead}' and origem='crm_nao_comercial';`))) as Record<string, unknown>;
}

beforeAll(() => {
  seedGov();
  sql(`insert into public.organizations(id,slug,legal_name,display_name)
    values ('${ORG_B}','crm-atendimento-9908-b','Org B','Org B');
    insert into public.contacts(id,organization_id,display_name) values ('${CT_B}','${ORG_B}','Contato B');`);
});

describe("CRM → Atendimentos — transações e isolamento", () => {
  it("expõe as três operações só para service_role", () => {
    for (const assinatura of [
      "fn_crm_atendimento_classificar(uuid,uuid,text,text,uuid,text)",
      "fn_crm_atendimento_restaurar(uuid,uuid,uuid,timestamp with time zone)",
      "fn_crm_atendimento_atualizar(uuid,uuid,uuid,bigint,jsonb)",
    ]) {
      expect(lastLine(sql(`select to_regprocedure('public.${assinatura}') is not null;`))).toBe("t");
      for (const papel of ["anon", "authenticated"]) {
        expect(lastLine(sql(`select has_function_privilege('${papel}','public.${assinatura}','execute');`))).toBe("f");
      }
      expect(lastLine(sql(`select has_function_privilege('service_role','public.${assinatura}','execute');`))).toBe("t");
    }
  });

  it("classifica o mesmo negócio, cria demanda exclusiva e preserva os campos comerciais", () => {
    const lead = negocio(10);
    const antes = comercial(lead);
    const resultado = classificar(lead);
    expect(resultado.ja_estava).toBe(false);
    expect(comercial(lead)).toBe(antes);
    expect(demanda(lead)).toMatchObject({ lead_id: lead, origem: "crm_nao_comercial", estado: "aberta",
      dono_kind: "humano", dono_user_id: GOV_AGENT_A, desfecho: null });
    expect(lastLine(sql(`select nao_comercial_tipo from public.crm_leads where id='${lead}';`))).toBe("suporte");
    const segundo = classificar(lead);
    expect(segundo.ja_estava).toBe(true);
    expect((segundo.demanda as Record<string, unknown>).id).toBe(demanda(lead).id);
  });

  it("cancela só cadências vinculadas ao negócio e restauração não as reativa", () => {
    const lead = negocio(20);
    // O índice de inscrição viva é por contato: o outro negócio tem o seu.
    const outro = negocio(21, GOV_CONTACT_2);
    sql(`insert into public.followup_flow_versions(id,organization_id,graph) values
      ('${id(22)}','${GOV_ORG}','{}'),('${id(23)}','${GOV_ORG}','{}');
      insert into public.followup_flow_pointers(id,organization_id,name,status,active_version_id) values
      ('${id(24)}','${GOV_ORG}','Suporte teste','active','${id(22)}'),
      ('${id(25)}','${GOV_ORG}','Venda teste','active','${id(23)}');
      insert into public.followup_enrollments(id,organization_id,pointer_id,version_id,contact_id,lead_id,current_node_id,status) values
      ('${id(26)}','${GOV_ORG}','${id(24)}','${id(22)}','${GOV_CONTACT_1}','${lead}','start','paused_manual'),
      ('${id(27)}','${GOV_ORG}','${id(25)}','${id(23)}','${GOV_CONTACT_2}','${outro}','start','paused_manual');`);
    classificar(lead);
    expect(lastLine(sql(`select status from public.followup_enrollments where id='${id(26)}';`))).toBe("cancelled");
    expect(lastLine(sql(`select status from public.followup_enrollments where id='${id(27)}';`))).toBe("paused_manual");
    sql(`set role service_role; select public.fn_crm_atendimento_restaurar('${GOV_ORG}','${lead}','${GOV_AGENT_A}',
      (select nao_comercial_em from public.crm_leads where id='${lead}'));`);
    expect(demanda(lead)).toMatchObject({ estado: "encerrada", desfecho: "reclassificada_comercial" });
    expect(lastLine(sql(`select nao_comercial_em is null and nao_comercial_tipo is null from public.crm_leads where id='${lead}';`))).toBe("t");
    expect(lastLine(sql(`select status from public.followup_enrollments where id='${id(26)}';`))).toBe("cancelled");
  });

  it("avança, resolve e reabre só a demanda indicada com controle de revisão", () => {
    const lead = negocio(30);
    const outro = negocio(31);
    classificar(lead); classificar(outro);
    const antes = comercial(lead);
    const outraAntes = demanda(outro);
    const d = demanda(lead);
    atualizar(lead, d.revision as number, { estado: "em_atendimento", proximo_passo: "Conferir acesso", prazo_em: "2030-01-02T10:00:00Z" });
    const andamento = demanda(lead);
    expect(andamento).toMatchObject({ estado: "em_atendimento", proximo_passo: "Conferir acesso" });
    expect((andamento.revision as number)).toBeGreaterThan(d.revision as number);
    expect(() => atualizar(lead, d.revision as number, { estado: "resolvida" })).toThrow(/atendimento_stale/);
    atualizar(lead, andamento.revision as number, { estado: "resolvida" });
    expect(demanda(lead)).toMatchObject({ estado: "resolvida", desfecho: "resolvida", proximo_passo: null });
    const fechada = demanda(lead);
    atualizar(lead, fechada.revision as number, { estado: "aberta", proximo_passo: "Revisar retorno" });
    expect(demanda(lead)).toMatchObject({ estado: "aberta", desfecho: null, fechada_em: null });
    expect(demanda(outro)).toEqual(outraAntes);
    expect(comercial(lead)).toBe(antes);
  });

  it("classificação repetida com motivo ou categoria DIFERENTE perde a corrida (409), idêntica é idempotente", () => {
    // Duas pessoas leram o negócio como comercial. A primeira classifica; a segunda chega
    // DEPOIS da trava, com outro motivo/categoria: não pode receber sucesso `ja_estava`.
    const lead = negocio(90);
    classificar(lead, "suporte", "Suporte de teste");
    expect(() => classificar(lead, "financeiro", "Suporte de teste")).toThrow(/atendimento_stale/);
    expect(() => classificar(lead, "suporte", "Outro motivo")).toThrow(/atendimento_stale/);
    expect(lastLine(sql(`select nao_comercial_tipo || '|' || nao_comercial_motivo from public.crm_leads where id='${lead}';`)))
      .toBe("suporte|Suporte de teste");
    expect(classificar(lead, "suporte", "Suporte de teste").ja_estava).toBe(true);
  });

  it("restaurar só desfaz a classificação que a tela viu (carimbo)", () => {
    const lead = negocio(91);
    classificar(lead);
    const restaurar = (em: string) => sql(`set role service_role;
      select public.fn_crm_atendimento_restaurar('${GOV_ORG}','${lead}','${GOV_AGENT_A}', ${em});`);
    expect(() => restaurar("now() - interval '1 day'")).toThrow(/atendimento_stale/);
    expect(lastLine(sql(`select nao_comercial_em is not null from public.crm_leads where id='${lead}';`))).toBe("t");
    // A tela guardou o carimbo antigo; outra pessoa restaura e classifica de novo.
    const velho = lastLine(sql(`select nao_comercial_em::text from public.crm_leads where id='${lead}';`));
    restaurar(`'${velho}'::timestamptz`);
    classificar(lead);
    expect(() => restaurar(`'${velho}'::timestamptz`)).toThrow(/atendimento_stale/);
    expect(lastLine(sql(`select nao_comercial_em is not null from public.crm_leads where id='${lead}';`))).toBe("t");
  });

  it("categoria inválida e organização incorreta são recusadas sem escrita parcial", () => {
    const lead = negocio(40);
    expect(() => classificar(lead, "indicacao")).toThrow(/atendimento_tipo_invalido/);
    expect(() => sql(`set role service_role; select public.fn_crm_atendimento_classificar('${ORG_B}','${lead}',
      'Suporte','suporte','${GOV_AGENT_A}','open');`)).toThrow(/atendimento_not_found/);
    expect(lastLine(sql(`select nao_comercial_em is null from public.crm_leads where id='${lead}';`))).toBe("t");
    expect(lastLine(sql(`select count(*) from public.demandas where lead_id='${lead}';`))).toBe("0");
  });

  it("sem contato continua classificável e ganha demanda quando o vínculo é preenchido", () => {
    const lead = negocio(50, null);
    const resultado = classificar(lead);
    expect(resultado.demanda).toBeNull();
    sql(`update public.crm_leads set contact_id='${GOV_CONTACT_1}' where id='${lead}';`);
    atualizar(lead, 0, { estado: "em_atendimento", proximo_passo: "Validar solicitação" });
    expect(demanda(lead)).toMatchObject({ contact_id: GOV_CONTACT_1, estado: "em_atendimento" });
  });

  it("demandas novas conservam leitura tenant, mas não abrem atalho de escrita para sessão", () => {
    const lead = negocio(60);
    classificar(lead);
    expect(countAs(GOV_AGENT_A, `select count(*) from public.demandas where lead_id='${lead}';`)).toBe(1);
    expect(countAs(GOV_AGENT_A, `select count(*) from public.demandas where organization_id='${ORG_B}';`)).toBe(0);
    expect(writeCountAs(GOV_AGENT_A, `update public.demandas set estado='em_atendimento' where lead_id='${lead}'`)).toBe(0);
    expect(writeCountAs(GOV_AGENT_A, `delete from public.demandas where lead_id='${lead}'`)).toBe(0);
    expect(() => sql(`insert into public.demandas(organization_id,contact_id,lead_id,origem)
      values ('${GOV_ORG}','${CT_B}','${lead}','crm_nao_comercial');`)).toThrow(/atendimento_vinculo_invalido/);
  });
});
