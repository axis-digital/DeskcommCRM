/**
 * Reconexão pela tela com banco real e receptor HTTP WAHA com estado.
 * O receptor simula a identidade autenticada: não é prova de QR físico.
 */
import { createHmac, randomUUID } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";

import { createClient } from "@supabase/supabase-js";

import { credenciaisSupabaseDeTeste } from "../../scripts/lib/env-de-teste";
import { expect, test } from "./helpers/test";
import { receptorDeReconexao } from "./helpers/waha-reconexao";
import { abrirAjustesAvancados, promoverAInstalacao } from "./helpers/ajustes-avancados";

const c = credenciaisSupabaseDeTeste();
const db = createClient(c.url, c.serviceRole, { auth: { persistSession: false } });
const evidencia = "evidence/reconexao-preserva-historico";
const numero = "5511999991111";
const cliente = "5511987654321";
const configOriginal = {
  ignore: { groups: false, status: true, broadcast: true, channels: true },
  noweb: { store: { enabled: true, fullSync: true } },
};

test.use({ trace: "on" });
test.describe.configure({ mode: "serial", timeout: 180_000 });

async function inserir(tabela: string, linha: Record<string, unknown>) {
  const r = await db.from(tabela).insert(linha).select().single();
  if (r.error) throw new Error(`${tabela}: ${r.error.message}`);
  return r.data as Record<string, unknown>;
}

test("excluir e reconectar o mesmo número mantém conversa, mensagens, agente e configurações", async ({
  page,
}) => {
  const receptor = await receptorDeReconexao(process.env.WAHA_API_BASE_URL ?? "");
  const email = `reconexao-${randomUUID()}@invariant.test`;
  const senha = `Local-${randomUUID()}!`;
  const nome = `rc-${randomUUID().slice(0, 8)}`;
  let userId = "";
  let rebaixar = async () => {};
  let org = "";
  let liberarConsulta = () => {};
  let bloquearConsulta = false;
  try {
    const usuario = await db.auth.admin.createUser({ email, password: senha, email_confirm: true });
    if (usuario.error || !usuario.data.user) throw usuario.error ?? new Error("Usuário ausente.");
    userId = usuario.data.user.id;
    rebaixar = await promoverAInstalacao(userId);
    org = String(
      (
        await inserir("organizations", {
          slug: `reconexao-${randomUUID()}`,
          display_name: "Reconexão com histórico",
          legal_name: "Reconexão com histórico",
          onboarded_at: new Date().toISOString(),
        })
      ).id,
    );
    await inserir("user_organizations", {
      organization_id: org,
      user_id: userId,
      role: "admin",
      accepted_at: new Date().toISOString(),
    });
    const metadata = {
      guardar_historico: true,
      ai_gate: "allowlist",
      ai_gate_mode: "pre_go_live",
      ai_test_phone_numbers: [],
    };
    const canal = String(
      (
        await inserir("channel_sessions", {
          organization_id: org,
          waha_session_name: nome,
          display_name: "Atendimento histórico",
          phone_number: numero,
          status: "WORKING",
          webhook_secret_encrypted: "\\x00",
          metadata,
        })
      ).id,
    );
    const contato = String(
      (
        await inserir("contacts", {
          organization_id: org,
          display_name: "Cliente da reconexão",
          phone_number: `+${cliente}`,
        })
      ).id,
    );
    const conversa = String(
      (
        await inserir("conversations", {
          organization_id: org,
          contact_id: contato,
          channel_session_id: canal,
          status: "closed",
          last_message_at: new Date().toISOString(),
          last_message_preview: "Histórico preservado antes de remover",
        })
      ).id,
    );
    const mensagem = String(
      (
        await inserir("messages", {
          organization_id: org,
          contact_id: contato,
          conversation_id: conversa,
          channel_session_id: canal,
          type: "text",
          direction: "inbound",
          status: "received",
          sent_via: "external_device",
          body: "Histórico preservado antes de remover",
          external_id: `false_${cliente}@c.us_${randomUUID()}`,
          sent_at: new Date().toISOString(),
        })
      ).id,
    );
    const agente = String(
      (
        await inserir("ai_agents", {
          organization_id: org,
          name: "Agente preservado",
          system_prompt: "Atenda com o contexto salvo.",
          kind: "mcp_agent",
          is_default: false,
        })
      ).id,
    );
    const roteador = String(
      (
        await inserir("ai_routers", {
          organization_id: org,
          channel_session_id: canal,
          name: "Roteador preservado",
          fallback_agent_id: agente,
        })
      ).id,
    );
    await inserir("channel_knobs", {
      organization_id: org,
      channel_session_id: canal,
      throttle_ms: 2345,
      timezone: "America/Fortaleza",
      allow_sunday: true,
    });
    const grupo = String(
      (
        await inserir("channel_session_groups", {
          organization_id: org,
          channel_session_id: canal,
          group_chat_id: "120363000000000001@g.us",
          subject: "Equipe preservada",
          enabled: true,
        })
      ).id,
    );
    receptor.sessoes.set(nome, {
      name: nome,
      status: "WORKING",
      config: structuredClone(configOriginal),
      engine: { engine: "NOWEB" },
      me: { id: `${numero}@c.us`, pushName: "Número de teste" },
    });

    await page.goto("/login");
    await page.getByLabel(/e-?mail/i).fill(email);
    await page.getByLabel(/senha/i).fill(senha);
    await page.getByRole("button", { name: "Entrar", exact: true }).click();
    await page.waitForURL(/\/app(?:\/|$)/);
    await page.goto("/app/connections");
    await expect(
      page.getByRole("main").getByText("Atendimento histórico", { exact: true }),
    ).toBeVisible();
    mkdirSync(evidencia, { recursive: true });
    await page.screenshot({ path: `${evidencia}/01-canal-com-historico.png`, fullPage: true });

    await page.getByRole("button", { name: "Excluir Atendimento histórico", exact: true }).click();
    await page.getByRole("dialog").getByRole("button", { name: "Excluir", exact: true }).click();
    await expect
      .poll(
        async () =>
          (
            await db
              .from("channel_sessions")
              .select("archived_at")
              .eq("organization_id", org)
              .eq("id", canal)
              .single()
          ).data?.archived_at,
      )
      .not.toBeNull();

    await abrirAjustesAvancados(page);
    await page
      .getByRole("checkbox", { name: "Guardar histórico anterior ao conectar", exact: true })
      .check();
    await page.getByRole("button", { name: "Conectar novo WhatsApp", exact: true }).click();
    const dialogo = page.getByRole("dialog");
    await expect(dialogo.getByAltText("QR Code para conectar WhatsApp")).toBeVisible({
      timeout: 30_000,
    });
    const nova = await db
      .from("channel_sessions")
      .select("id,waha_session_name,webhook_path_token")
      .eq("organization_id", org)
      .is("archived_at", null)
      .neq("id", canal)
      .single();
    expect(nova.error).toBeNull();
    const novo = nova.data!;
    const segredoHmac = process.env.WAHA_HMAC_SECRET;
    if (!segredoHmac || segredoHmac.length < 32)
      throw new Error(
        "Gere o ambiente E2E com segredo HMAC sintético antes de executar esta prova.",
      );
    const publicar = async (evento: string, payload: Record<string, unknown>) => {
      const bruto = JSON.stringify({ event: evento, session: novo.waha_session_name, payload });
      const assinatura = createHmac("sha512", segredoHmac).update(bruto).digest("hex");
      const r = await page.request.post(`/api/v1/webhooks/waha/${novo.webhook_path_token}`, {
        headers: { "content-type": "application/json", "x-webhook-hmac": assinatura },
        data: bruto,
      });
      expect(r.status(), await r.text()).toBe(200);
    };
    await publicar("session.status", { status: "SCAN_QR_CODE" });

    // O receptor autentica antes da próxima consulta da TELA. Só o webhook
    // pode recuperar o vínculo nesta janela; a API request não é interceptada.
    const consultaBloqueada = new Promise<void>((resolve) => {
      liberarConsulta = resolve;
    });
    await page.route(/\/api\/v1\/channel-sessions\/[0-9a-f-]+(?:\?.*)?$/, async (rota) => {
      if (bloquearConsulta && rota.request().method() === "GET") await consultaBloqueada;
      await rota.continue();
    });
    bloquearConsulta = true;
    receptor.conectar(novo.waha_session_name, numero);
    await publicar("message.any", {
      id: `false_${cliente}@c.us_${randomUUID()}`,
      from: `${cliente}@c.us`,
      to: `${numero}@c.us`,
      fromMe: false,
      type: "chat",
      body: "Mensagem antes de consultar o QR",
      timestamp: Math.floor(Date.now() / 1000),
      hasMedia: false,
    });

    const restaurado = await db
      .from("channel_sessions")
      .select("id,archived_at,metadata,waha_session_name")
      .eq("organization_id", org)
      .eq("id", canal)
      .single();
    expect(restaurado.error).toBeNull();
    expect(restaurado.data).toMatchObject({ id: canal, archived_at: null, metadata });
    const conversas = await db
      .from("conversations")
      .select("id,channel_session_id")
      .eq("organization_id", org)
      .eq("contact_id", contato)
      .eq("is_group", false);
    expect(conversas.error).toBeNull();
    expect(conversas.data).toEqual([{ id: conversa, channel_session_id: canal }]);
    const antigas = await db
      .from("messages")
      .select("id,conversation_id,channel_session_id,body")
      .eq("organization_id", org)
      .eq("id", mensagem)
      .single();
    expect(antigas.data).toMatchObject({
      id: mensagem,
      conversation_id: conversa,
      channel_session_id: canal,
      body: "Histórico preservado antes de remover",
    });
    const entrada = await db
      .from("messages")
      .select("conversation_id,channel_session_id")
      .eq("organization_id", org)
      .eq("body", "Mensagem antes de consultar o QR")
      .single();
    expect(entrada.data).toMatchObject({ conversation_id: conversa, channel_session_id: canal });
    expect(
      (
        await db
          .from("ai_routers")
          .select("id,fallback_agent_id")
          .eq("organization_id", org)
          .eq("channel_session_id", canal)
          .single()
      ).data,
    ).toEqual({ id: roteador, fallback_agent_id: agente });
    expect(
      (
        await db
          .from("channel_knobs")
          .select("throttle_ms,timezone")
          .eq("organization_id", org)
          .eq("channel_session_id", canal)
          .single()
      ).data,
    ).toEqual({ throttle_ms: 2345, timezone: "America/Fortaleza" });
    expect(
      (
        await db
          .from("channel_session_groups")
          .select("id,enabled")
          .eq("organization_id", org)
          .eq("id", grupo)
          .single()
      ).data,
    ).toEqual({ id: grupo, enabled: true });
    expect(receptor.sessoes.get(novo.waha_session_name)?.config).toMatchObject({
      noweb: { store: { enabled: true, fullSync: true } },
      ignore: { groups: false },
    });
    // O arquivo ainda pode apontar para a linha temporária, agora uma lápide.
    // O cron deve recuperar a mensagem na mesma conversa sem depender da tela.
    const segredoCron = process.env.INTERNAL_CRON_SECRET ?? process.env.INTERNAL_SECRET;
    if (!segredoCron) throw new Error("Configure o segredo sintético do cron no ambiente E2E.");
    const envelopePendente = {
      session: novo.waha_session_name,
      event: "message.any",
      timestamp: Date.now(),
      payload: {
        id: `false_${cliente}@c.us_${randomUUID()}`,
        from: `${cliente}@c.us`,
        to: `${numero}@c.us`,
        fromMe: false,
        type: "chat",
        body: "Mensagem pendente recuperada pelo cron",
        timestamp: Math.floor(Date.now() / 1000),
        hasMedia: false,
      },
    };
    const arquivoPendente = await inserir("webhook_events_log", {
      organization_id: org,
      channel_session_id: novo.id,
      provider: "waha",
      event_type: "message.any",
      status: "error",
      error_message: "transitoria: connection_configuration_pending",
      received_at: new Date(Date.now() - 3 * 60_000).toISOString(),
      valid_signature: true,
      raw_body: JSON.stringify(envelopePendente),
      payload_parsed: envelopePendente,
    });
    const replay = await page.request.post("/api/v1/cron/webhook-replay", {
      headers: { authorization: `Bearer ${segredoCron}` },
    });
    expect(replay.status(), await replay.text()).toBe(200);
    const arquivoReprocessado = await db
      .from("webhook_events_log")
      .select("status")
      .eq("organization_id", org)
      .eq("id", arquivoPendente.id)
      .single();
    expect(arquivoReprocessado.data).toEqual({ status: "processed" });
    const mensagemReprocessada = await db
      .from("messages")
      .select("conversation_id,channel_session_id")
      .eq("organization_id", org)
      .eq("body", envelopePendente.payload.body)
      .single();
    expect(mensagemReprocessada.data).toEqual({
      conversation_id: conversa,
      channel_session_id: canal,
    });
    bloquearConsulta = false;
    liberarConsulta();
    await expect(dialogo).toBeHidden({ timeout: 30_000 });
    await expect(
      page.getByRole("main").getByText("Atendimento histórico", { exact: true }),
    ).toBeVisible();
    await page.screenshot({ path: `${evidencia}/02-mesmo-numero-recuperado.png`, fullPage: true });
    await page.goto(`/app/inbox?filter=all&id=${conversa}`);
    await expect(
      page.getByText("Histórico preservado antes de remover", { exact: true }).first(),
    ).toBeVisible({ timeout: 30_000 });
    await expect(
      page.getByText("Mensagem antes de consultar o QR", { exact: true }).first(),
    ).toBeVisible();
    await expect(
      page.getByText("Mensagem pendente recuperada pelo cron", { exact: true }).first(),
    ).toBeVisible();
    await page.screenshot({
      path: `${evidencia}/03-historico-e-nova-mensagem-juntos.png`,
      fullPage: true,
    });

    // O caminho explícito deve usar a mesma identidade e aplicar as opções
    // ANTES de iniciar o transporte, sem depender de uma adoção posterior.
    await page.goto("/app/connections");
    await page.getByRole("button", { name: "Excluir Atendimento histórico", exact: true }).click();
    await page.getByRole("dialog").getByRole("button", { name: "Excluir", exact: true }).click();
    await page.getByRole("button", { name: "Reconectar número anterior", exact: true }).click();
    await page
      .getByRole("button", { name: "Reconectar Atendimento histórico", exact: true })
      .click();
    await expect(
      page.getByRole("dialog").getByAltText("QR Code para conectar WhatsApp"),
    ).toBeVisible({ timeout: 30_000 });
    const ultimoStart = receptor.operacoes.findLastIndex(
      (o) => o.metodo === "POST" && o.caminho === `/api/sessions/${novo.waha_session_name}/start`,
    );
    expect(ultimoStart).toBeGreaterThanOrEqual(0);
    const configuracoesAntes = receptor.operacoes
      .slice(0, ultimoStart)
      .filter((o) => o.config && o.status !== undefined && o.status >= 200 && o.status < 300)
      .map((o) => o.config!);
    expect(configuracoesAntes.at(-1)).toMatchObject({
      noweb: { store: { enabled: true, fullSync: true } },
      ignore: { groups: false },
    });
    receptor.conectar(novo.waha_session_name, numero);
    await expect(page.getByRole("dialog")).toBeHidden({ timeout: 30_000 });
    expect(
      (
        await db
          .from("channel_sessions")
          .select("id,archived_at,metadata")
          .eq("organization_id", org)
          .eq("id", canal)
          .single()
      ).data,
    ).toMatchObject({ id: canal, archived_at: null, metadata });
    await page.screenshot({
      path: `${evidencia}/04-restauracao-explicita-configuracoes.png`,
      fullPage: true,
    });
    writeFileSync(
      `${evidencia}/reconexao-validada.json`,
      JSON.stringify(
        {
          source: "synthetic fixtures; real browser, app, Supabase and HTTP transport",
          physical_whatsapp_pairing: false,
          original_channel_id: canal,
          temporary_channel_id: novo.id,
          conversations_after_inbound_before_poll: conversas.data,
          historic_message: antigas.data,
          new_message: entrada.data,
          agent_id: agente,
          router_id: roteador,
          group_id: grupo,
          replayed_message: mensagemReprocessada.data,
          replay_status: arquivoReprocessado.data?.status,
          transport_config_before_explicit_restore_start: {
            noweb: configuracoesAntes.at(-1)?.noweb,
            ignore: configuracoesAntes.at(-1)?.ignore,
          },
          verified_at: new Date().toISOString(),
        },
        null,
        2,
      ),
    );
  } finally {
    bloquearConsulta = false;
    liberarConsulta();
    await receptor.fechar();
    if (org) {
      for (const tabela of [
        "webhook_events_log",
        "messages",
        "conversations",
        "ai_router_members",
        "ai_routers",
        "channel_session_groups",
        "channel_knobs",
        "ai_agents",
        "channel_sessions",
        "user_organizations",
      ]) {
        await db.from(tabela).delete().eq("organization_id", org);
      }
      await db.from("organizations").delete().eq("id", org);
    }
    await rebaixar();
    if (userId) await db.auth.admin.deleteUser(userId);
  }
});
