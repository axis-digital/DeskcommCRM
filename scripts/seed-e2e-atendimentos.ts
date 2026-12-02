/** Fixtures exclusivas da jornada de Atendimento; o destino precisa ser local. */
import { execFileSync } from "node:child_process";
import { randomInt, randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { createClient, type SupabaseClient } from "@supabase/supabase-js";

import { anunciarDestino, credenciaisSupabaseDeTeste } from "./lib/env-de-teste";
import { GRAFO_DE_DEMONSTRACAO, NO_ESPERA } from "./lib/grafo-de-demonstracao";

interface CredenciaisDaSuite {
  org_id: string;
  password: string;
  users: Record<string, { id: string; email: string }>;
}

export interface FixtureAtendimentos {
  organizationId: string;
  pipelineId: string;
  stageId: string;
  contactId: string;
  outroContactId: string;
  leadId: string;
  comercialId: string;
  outroLeadId: string;
  pointerId: string;
  versionId: string;
  enrollmentId: string;
  outroEnrollmentId: string;
  title: string;
  comercialTitle: string;
  history: string;
  managerId: string;
  managerEmail: string;
  viewerEmail: string;
  password: string;
}

export function clienteLocalDeAtendimentos(): SupabaseClient {
  // Não aceitar o fallback remoto do helper: este seed nunca serve a staging/produção.
  const destino = credenciaisSupabaseDeTeste();
  anunciarDestino("seed-e2e-atendimentos", destino);
  const hostname = new URL(destino.url).hostname;
  if (hostname !== "localhost" && hostname !== "127.0.0.1" && hostname !== "[::1]") {
    throw new Error("A fixture de Atendimentos exige Supabase local.");
  }
  return createClient(destino.url, destino.serviceRole, {
    auth: { autoRefreshToken: false, persistSession: false },
  });
}

function credenciaisDaSuite(): CredenciaisDaSuite {
  const arquivo = path.join(process.cwd(), ".e2e-creds.json");
  if (!fs.existsSync(arquivo)) {
    execFileSync("pnpm", ["exec", "tsx", "scripts/seed-e2e-credentials.ts"], { stdio: "inherit" });
  }
  return JSON.parse(fs.readFileSync(arquivo, "utf8")) as CredenciaisDaSuite;
}

async function inserir(db: SupabaseClient, tabela: string, valores: Record<string, unknown>): Promise<string> {
  const { data, error } = await db.from(tabela).insert(valores).select("id").single();
  if (error || !data) throw new Error(`Fixture Atendimentos / ${tabela}: ${error?.message ?? "sem ID"}`);
  return (data as { id: string }).id;
}

export async function criarFixtureAtendimentos(): Promise<FixtureAtendimentos> {
  const db = clienteLocalDeAtendimentos();
  const creds = credenciaisDaSuite();
  const manager = creds.users.manager;
  const viewer = creds.users.viewer;
  if (!manager || !viewer) throw new Error("A jornada exige os papéis manager e viewer da suíte.");
  const organizationId = creds.org_id;
  const sufixo = randomUUID().slice(0, 8);
  const title = `Suporte de acesso QA ${sufixo}`;
  const comercialTitle = `Compra de outro veículo QA ${sufixo}`;
  const history = `Histórico preservado do atendimento ${sufixo}`;
  const pipelineId = await inserir(db, "crm_pipelines", {
    organization_id: organizationId,
    name: `Vendas e suporte QA ${sufixo}`,
    slug: `qa-atendimentos-${sufixo}`,
    // O calendário do funil só desenha negócios por um campo de DATA declarado no funil;
    // sem ele a tela diz "este funil não tem campo de data" e a visão não prova nada.
    settings: { fields: [{ key: "data_prevista", label: "Data prevista", type: "date" }] },
  });
  const stageId = await inserir(db, "crm_stages", {
    organization_id: organizationId,
    pipeline_id: pipelineId,
    name: "Qualificação",
    slug: `qa-qualificacao-${sufixo}`,
    position: 1000,
  });
  const contactId = await inserir(db, "contacts", {
    organization_id: organizationId,
    name: `Contato atendimento QA ${sufixo}`,
    phone_number: `+5511${randomInt(100000000, 1000000000)}`,
  });
  const outroContactId = await inserir(db, "contacts", {
    organization_id: organizationId,
    name: `Outro contato QA ${sufixo}`,
    phone_number: `+5521${randomInt(100000000, 1000000000)}`,
  });
  const comum = {
    organization_id: organizationId,
    pipeline_id: pipelineId,
    stage_id: stageId,
    owner_kind: "user",
    owner_user_id: manager.id,
    source: "manual",
    currency: "BRL",
    status: "open",
    expected_close_date: new Date().toISOString().slice(0, 10),
    custom_fields: { data_prevista: new Date().toISOString().slice(0, 10) },
  };
  const leadId = await inserir(db, "crm_leads", {
    ...comum, contact_id: contactId, title, position_in_stage: 1000, value_cents: 15990,
  });
  const comercialId = await inserir(db, "crm_leads", {
    ...comum, contact_id: contactId, title: comercialTitle, position_in_stage: 2000, value_cents: 99000,
  });
  const outroLeadId = await inserir(db, "crm_leads", {
    ...comum, contact_id: outroContactId, title: `Outro negócio QA ${sufixo}`, position_in_stage: 3000,
  });
  await inserir(db, "crm_lead_activities", {
    organization_id: organizationId,
    lead_id: leadId,
    contact_id: contactId,
    source_module: "crm",
    type: "note",
    actor_kind: "system",
    reason: history,
    payload: { text: history },
    performed_at: new Date().toISOString(),
  });

  // Nenhuma mensagem sai: as inscrições ficam num nó de espera a 30 dias.
  const versionId = await inserir(db, "followup_flow_versions", {
    organization_id: organizationId, graph: GRAFO_DE_DEMONSTRACAO,
  });
  const pointerId = await inserir(db, "followup_flow_pointers", {
    organization_id: organizationId,
    name: `Cadência isolada QA ${sufixo}`,
    active_version_id: versionId,
    status: "active",
    trigger_config: { kind: "manual" },
  });
  const cadastro = {
    organization_id: organizationId,
    pointer_id: pointerId,
    version_id: versionId,
    current_node_id: NO_ESPERA,
    status: "active",
    next_eval_at: new Date(Date.now() + 30 * 24 * 60 * 60 * 1000).toISOString(),
  };
  const enrollmentId = await inserir(db, "followup_enrollments", {
    ...cadastro, contact_id: contactId, lead_id: leadId,
  });
  const outroEnrollmentId = await inserir(db, "followup_enrollments", {
    ...cadastro, contact_id: outroContactId, lead_id: outroLeadId,
  });
  return {
    organizationId, pipelineId, stageId, contactId, outroContactId, leadId,
    comercialId, outroLeadId, pointerId, versionId, enrollmentId, outroEnrollmentId,
    title, comercialTitle, history, managerId: manager.id,
    managerEmail: manager.email, viewerEmail: viewer.email, password: creds.password,
  };
}

export async function limparFixtureAtendimentos(f: FixtureAtendimentos): Promise<void> {
  const db = clienteLocalDeAtendimentos();
  const executar = async (resultado: PromiseLike<{ error: { message: string } | null }>) => {
    const { error } = await resultado;
    if (error) throw new Error(`Limpeza da fixture de Atendimentos: ${error.message}`);
  };
  await executar(db.from("followup_enrollments").delete().eq("organization_id", f.organizationId).eq("pointer_id", f.pointerId));
  await executar(db.from("followup_flow_pointers").update({ active_version_id: null }).eq("organization_id", f.organizationId).eq("id", f.pointerId));
  await executar(db.from("followup_flow_versions").delete().eq("organization_id", f.organizationId).eq("id", f.versionId));
  await executar(db.from("followup_flow_pointers").delete().eq("organization_id", f.organizationId).eq("id", f.pointerId));
  const leads = [f.leadId, f.comercialId, f.outroLeadId];
  await executar(db.from("demandas").delete().eq("organization_id", f.organizationId).in("lead_id", leads));
  await executar(db.from("crm_lead_activities").delete().eq("organization_id", f.organizationId).in("lead_id", leads));
  await executar(db.from("crm_leads").delete().eq("organization_id", f.organizationId).in("id", leads));
  await executar(db.from("crm_stages").delete().eq("organization_id", f.organizationId).eq("pipeline_id", f.pipelineId));
  await executar(db.from("crm_pipelines").delete().eq("organization_id", f.organizationId).eq("id", f.pipelineId));
  await executar(db.from("contacts").delete().eq("organization_id", f.organizationId).in("id", [f.contactId, f.outroContactId]));
}

if (process.argv[1]?.endsWith("seed-e2e-atendimentos.ts")) {
  criarFixtureAtendimentos().then((fixture) => {
    const arquivo = path.join(process.cwd(), ".e2e-atendimentos.json");
    fs.writeFileSync(arquivo, JSON.stringify(fixture, null, 2), { mode: 0o600 });
  }).catch((erro: unknown) => {
    process.stderr.write(`${erro instanceof Error ? erro.message : "A fixture falhou."}\n`);
    process.exitCode = 1;
  });
}
