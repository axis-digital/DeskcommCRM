/**
 * Issue #84: uma demanda de suporte sai de vendas e segue até a resolução,
 * enquanto outra oportunidade do mesmo contato permanece comercial.
 * O seed é exclusivo e recusa Supabase remoto; nenhuma mensagem é enviada.
 */
import fs from "node:fs";
import path from "node:path";

import {
  clienteLocalDeAtendimentos,
  criarFixtureAtendimentos,
  limparFixtureAtendimentos,
  type FixtureAtendimentos,
} from "../../scripts/seed-e2e-atendimentos";
import { expect, test, type Page } from "./helpers/test";

const EVIDENCIA = path.join(process.cwd(), "evidence", "crm-atendimentos");
let fixture: FixtureAtendimentos | undefined;

async function loginManager(page: Page, f: FixtureAtendimentos): Promise<void> {
  await page.goto("/login");
  await page.getByLabel("Email", { exact: true }).fill(f.managerEmail);
  await page.locator("#password").fill(f.password);
  await page.getByRole("button", { name: "Entrar", exact: true }).click();
  await page.waitForURL(/\/app(?:\/|$)/, { timeout: 60_000 });
}

async function foto(page: Page, nome: string): Promise<void> {
  fs.mkdirSync(EVIDENCIA, { recursive: true });
  await page.screenshot({ path: path.join(EVIDENCIA, `${nome}.png`), animations: "disabled" });
}

async function estadoDoLead(f: FixtureAtendimentos, id = f.leadId) {
  const { data, error } = await clienteLocalDeAtendimentos()
    .from("crm_leads")
    .select("id, contact_id, pipeline_id, stage_id, status, value_cents, owner_user_id, nao_comercial_em")
    .eq("organization_id", f.organizationId)
    .eq("id", id)
    .single();
  if (error) throw new Error(error.message);
  return data as {
    id: string; contact_id: string; pipeline_id: string; stage_id: string;
    status: string; value_cents: number | null; owner_user_id: string | null;
    nao_comercial_em: string | null;
  };
}

async function estadoDaCadencia(f: FixtureAtendimentos, id: string): Promise<string> {
  const { data, error } = await clienteLocalDeAtendimentos()
    .from("followup_enrollments").select("status")
    .eq("organization_id", f.organizationId).eq("id", id).single();
  if (error) throw new Error(error.message);
  return (data as { status: string }).status;
}

async function demandaDoAtendimento(f: FixtureAtendimentos) {
  const { data, error } = await clienteLocalDeAtendimentos()
    .from("demandas").select("id, lead_id, estado, revision, proximo_passo, fechada_em")
    .eq("organization_id", f.organizationId).eq("lead_id", f.leadId)
    .eq("origem", "crm_nao_comercial").single();
  if (error) throw new Error(error.message);
  return data as {
    id: string; lead_id: string; estado: string; revision: number;
    proximo_passo: string | null; fechada_em: string | null;
  };
}

async function abrirClassificacao(page: Page, f: FixtureAtendimentos): Promise<void> {
  await page.goto(`/app/pipelines/${f.pipelineId}?lead=${f.leadId}`);
  await expect(page.getByRole("dialog")).toBeVisible({ timeout: 60_000 });
  // No celular o dossiê abre na aba "Conversa"; a classificação mora na aba "Negócio".
  const abaNegocio = page.getByRole("tablist", { name: "Seções do negócio" }).getByRole("tab", { name: "Negócio", exact: true });
  if (await abaNegocio.isVisible()) await abaNegocio.click();
  await page.getByRole("button", { name: "Classificar como não comercial", exact: true }).click();
}

/** Amanhã, 10h, no formato do datetime-local (o formulário exige retorno fora das etapas finais). */
function retornoDeAmanha(): string {
  const d = new Date(Date.now() + 24 * 60 * 60 * 1000);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}T10:00`;
}

async function salvarEtapa(page: Page, f: FixtureAtendimentos, estado: string, passo: string): Promise<void> {
  await page.getByRole("combobox", { name: "Etapa do atendimento", exact: true }).selectOption(estado);
  if (estado !== "resolvida") await page.getByLabel("Quando retornar", { exact: true }).fill(retornoDeAmanha());
  await page.getByRole("textbox", { name: "Próximo passo", exact: true }).fill(passo);
  const resposta = page.waitForResponse((r) =>
    r.url().endsWith(`/api/v1/crm/atendimentos/${f.leadId}`) && r.request().method() === "PATCH",
  );
  await page.getByRole("button", { name: "Salvar atendimento", exact: true }).click();
  expect((await resposta).status()).toBe(200);
  await expect.poll(async () => (await demandaDoAtendimento(f)).estado).toBe(estado);
  // A ficha remonta com a revisão nova quando a lista recarrega (key = lead:revision). Salvar de novo antes
  // disso envia a revisão antiga e o servidor responde 409. O cartão do quadro vem da mesma renderização:
  // resolver zera o próximo passo, e o cartão passa a mostrar o texto de "sem próximo passo".
  await expect(page.getByTestId(`atendimento-card-${f.leadId}`))
    .toContainText(estado === "resolvida" ? "Definir próximo passo" : passo);
}

// O nome acessível do card pode trazer um identificador depois do título (` — …`).
const cardDoNegocio = (page: Page, titulo: string) =>
  page.getByRole("group", { name: new RegExp(`^Negócio: ${titulo.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}( — |$)`) });

test.describe("CRM → Atendimentos não comerciais", () => {
  test.describe.configure({ timeout: 240_000 });

  test.beforeEach(async () => {
    fixture = await criarFixtureAtendimentos();
  });

  test.afterEach(async () => {
    if (fixture) await limparFixtureAtendimentos(fixture);
    fixture = undefined;
  });

  test("classificar, acompanhar e restaurar preserva a venda simultânea e não retoma cadência antiga", async ({ page }) => {
    const f = fixture!;
    const antes = await estadoDoLead(f);
    await loginManager(page, f);
    await page.setViewportSize({ width: 1440, height: 900 });
    await abrirClassificacao(page, f);
    await page.getByRole("combobox", { name: "Motivo da classificação", exact: true }).selectOption("suporte");
    await page.getByLabel("Detalhamento (opcional)", { exact: true }).fill("Ajuda com acesso ao aplicativo existente");
    const classificacao = page.waitForResponse((r) =>
      r.url().endsWith(`/api/v1/leads/${f.leadId}/classificacao-comercial`) && r.request().method() === "POST",
    );
    await page.getByRole("button", { name: "Confirmar classificação", exact: true }).click();
    expect((await classificacao).status()).toBe(200);
    await expect.poll(async () => (await estadoDoLead(f)).nao_comercial_em).not.toBeNull();
    await expect.poll(() => estadoDaCadencia(f, f.enrollmentId)).toBe("cancelled");
    expect(await estadoDaCadencia(f, f.outroEnrollmentId)).toBe("active");

    const classificado = await estadoDoLead(f);
    expect({ ...classificado, nao_comercial_em: null }).toEqual(antes);
    expect((await demandaDoAtendimento(f)).lead_id).toBe(f.leadId);
    expect((await demandaDoAtendimento(f)).estado).toBe("aberta");

    // As três visões compartilham a exclusão, mas a Lista pagina no servidor.
    await page.goto(`/app/pipelines/${f.pipelineId}?visao=quadro`);
    await expect(cardDoNegocio(page, f.comercialTitle)).toBeVisible();
    await expect(cardDoNegocio(page, f.title)).toHaveCount(0);
    await page.getByRole("checkbox", { name: "Mostrar não comerciais", exact: true }).check();
    await expect(page).toHaveURL(/nao_comerciais=1/);
    await expect(cardDoNegocio(page, f.title)).toBeVisible();
    await page.getByRole("checkbox", { name: "Mostrar não comerciais", exact: true }).uncheck();
    await expect(cardDoNegocio(page, f.title)).toHaveCount(0);

    await page.getByTestId("visao-lista").click();
    await expect(page.getByTestId(`lista-negocio-${f.comercialId}`)).toBeVisible();
    await expect(page.getByTestId(`lista-negocio-${f.leadId}`)).toHaveCount(0);
    await page.getByTestId("visao-calendario").click();
    await expect(page.getByTestId(`calendario-negocio-${f.comercialId}`)).toBeVisible();
    await expect(page.getByTestId(`calendario-negocio-${f.leadId}`)).toHaveCount(0);

    // A nova porta é encontrada pelo hub, sem depender de conhecer a URL.
    await page.goto("/app/crm");
    await page.getByRole("link", { name: /Atendimentos/ }).click();
    await expect(page.getByRole("heading", { name: "Atendimentos", exact: true, level: 1 })).toBeVisible();
    const card = page.getByTestId(`atendimento-card-${f.leadId}`);
    await expect(card).toBeVisible();
    await expect(page.getByTestId(`atendimento-card-${f.comercialId}`)).toHaveCount(0);
    await card.click();
    await expect(page.getByRole("combobox", { name: "Etapa do atendimento", exact: true })).toHaveValue("aberta");
    await expect(page.getByText(f.history, { exact: true })).toBeVisible();
    await foto(page, "01-atendimento-novo");

    await salvarEtapa(page, f, "em_atendimento", "Verificar o acesso do cliente");
    await salvarEtapa(page, f, "aguardando_cliente", "Aguardar confirmação de acesso");
    await salvarEtapa(page, f, "resolvida", "Acesso confirmado pelo cliente");
    expect((await demandaDoAtendimento(f)).fechada_em).not.toBeNull();
    await foto(page, "02-atendimento-resolvido");

    // Reabrir não altera o status comercial nem cria outro card/demanda.
    const demandaId = (await demandaDoAtendimento(f)).id;
    await salvarEtapa(page, f, "em_atendimento", "Conferir o novo relato do cliente");
    expect((await demandaDoAtendimento(f)).id).toBe(demandaId);
    expect((await demandaDoAtendimento(f)).fechada_em).toBeNull();
    expect((await estadoDoLead(f, f.comercialId)).nao_comercial_em).toBeNull();
    expect((await estadoDoLead(f, f.comercialId)).status).toBe("open");

    // Links estáveis de tarefas/avisos abrem o atendimento, não um card oculto.
    await page.goto(`/app/leads/${f.leadId}`);
    await expect(page).toHaveURL(new RegExp(`/app/crm/atendimentos\\?lead=${f.leadId}`));
    await expect(page.getByRole("combobox", { name: "Etapa do atendimento", exact: true })).toHaveValue("em_atendimento");

    await page.getByRole("button", { name: "Restaurar como comercial", exact: true }).click();
    const restauracao = page.waitForResponse((r) =>
      r.url().endsWith(`/api/v1/leads/${f.leadId}/classificacao-comercial`) && r.request().method() === "DELETE",
    );
    await page.getByRole("button", { name: "Confirmar classificação", exact: true }).click();
    expect((await restauracao).status()).toBe(200);
    await expect.poll(async () => (await estadoDoLead(f)).nao_comercial_em).toBeNull();
    expect(await estadoDaCadencia(f, f.enrollmentId)).toBe("cancelled");
    expect(await estadoDaCadencia(f, f.outroEnrollmentId)).toBe("active");
    expect(await estadoDoLead(f)).toEqual(antes);
    expect((await demandaDoAtendimento(f)).fechada_em).not.toBeNull();
    await page.goto(`/app/pipelines/${f.pipelineId}?visao=quadro`);
    await expect(cardDoNegocio(page, f.title)).toBeVisible();
    await expect(cardDoNegocio(page, f.comercialTitle)).toBeVisible();
  });

  test("a classificação no celular oferece os quatro motivos aprovados e mantém indicação como captação", async ({ page }) => {
    const f = fixture!;
    await loginManager(page, f);
    await page.setViewportSize({ width: 390, height: 844 });
    await abrirClassificacao(page, f);
    const motivos = page.getByRole("combobox", { name: "Motivo da classificação", exact: true });
    for (const nome of ["Informação geral", "Suporte", "Financeiro", "Outros"]) {
      await expect(motivos.getByRole("option", { name: nome, exact: true })).toHaveCount(1);
    }
    await expect(motivos.getByRole("option", { name: "Indicação", exact: true })).toHaveCount(0);
    await motivos.selectOption("financeiro");
    await page.getByLabel("Detalhamento (opcional)", { exact: true }).fill("Segunda via de boleto");
    await foto(page, "03-classificacao-celular");
    expect(await page.evaluate(() =>
      document.documentElement.scrollWidth <= document.documentElement.clientWidth + 1,
    )).toBe(true);
    await page.getByRole("button", { name: "Cancelar", exact: true }).click();
    expect((await estadoDoLead(f)).nao_comercial_em).toBeNull();
  });
});
