/**
 * W1 · leitura do menu — prova pela TELA (DoD item 12).
 *
 * O item da tela aberta na Sidebar tem UM sinal (fundo neutro + barra de 2 px),
 * e o anel de foco só aparece com o teclado. Medido com getComputedStyle, nos
 * dois temas, e fotografado.
 *
 * As fotos vão para a pasta de saída do Playwright. Só com `GRAVAR_EVIDENCIA=1`
 * elas substituem as de `evidence/w1-fundacao/` (versionadas): rodar a spec não
 * pode reescrever o acervo sem que alguém tenha pedido.
 *
 * Pré-requisito: `.e2e-creds.json` (scripts/seed-e2e-credentials.ts).
 */
import { mkdirSync } from "node:fs";
import * as path from "node:path";

import { test, expect, type Page, type TestInfo } from "./helpers/test";

import { lerCreds, loginComoAdmin } from "./helpers/login-admin";

const EVIDENCE = path.join(process.cwd(), "evidence", "w1-fundacao");
const GRAVAR_EVIDENCIA = process.env.GRAVAR_EVIDENCIA === "1";

function caminhoDaFoto(testInfo: TestInfo, nome: string): string {
  if (!GRAVAR_EVIDENCIA) return testInfo.outputPath(nome);
  mkdirSync(EVIDENCE, { recursive: true });
  return path.join(EVIDENCE, nome);
}

/** Tecla Tab até o foco cair num link da Sidebar; falha nomeando onde parou. */
const MAX_TABS_ATE_A_SIDEBAR = 40;

let creds = lerCreds();

const sidebar = (page: Page) => page.getByRole("navigation", { name: "Navegação principal" });

async function usarTema(page: Page, tema: "light" | "dark"): Promise<void> {
  await page.evaluate((t) => document.documentElement.setAttribute("data-theme", t), tema);
}

async function estiloDoItemAtivo(page: Page) {
  return sidebar(page)
    .locator('a[aria-current="page"]')
    .first()
    .evaluate((el) => {
      const cs = getComputedStyle(el);
      return {
        texto: (el.textContent ?? "").trim(),
        fundo: cs.backgroundColor,
        sombra: cs.boxShadow,
        contorno: cs.outlineStyle,
        larguraContorno: cs.outlineWidth,
      };
    });
}

for (const tema of ["light", "dark"] as const) {
  test(`Sidebar: item ativo com um sinal só, tema ${tema}`, async ({ page }, testInfo) => {
    // O MFA pode esperar uma janela inteira de 30 s antes das verificações da tela.
    test.setTimeout(60_000);
    creds = await loginComoAdmin(page, creds);
    await page.goto("/app/contacts");
    await usarTema(page, tema);

    const ativo = sidebar(page).locator('a[aria-current="page"]').first();
    await expect(ativo).toBeVisible();

    // Depois do clique do mouse não pode sobrar anel em volta do item.
    await ativo.click();
    const aposClique = await estiloDoItemAtivo(page);
    expect(aposClique.sombra, "barra de 2 px à esquerda").toContain("inset");
    expect(aposClique.sombra).toContain("2px");
    expect(
      aposClique.contorno === "none" || aposClique.larguraContorno === "0px",
      `sem anel após o clique (outline: ${aposClique.contorno} ${aposClique.larguraContorno})`,
    ).toBe(true);

    await page.screenshot({
      path: caminhoDaFoto(testInfo, `sidebar-ativo-${tema}.png`),
      clip: { x: 0, y: 0, width: 320, height: 720 },
    });

    // Com o teclado, o anel volta (acessibilidade preservada). A medida tem de
    // ser num LINK DA SIDEBAR: medir "o que estiver focado" passaria com o anel
    // da Sidebar quebrado, desde que outro elemento da página tivesse anel.
    // O clique já deixou o foco (de mouse) no item ativo: o primeiro Tab é
    // obrigatório, senão a medida seria do foco do mouse, que não tem anel.
    const linkFocado = sidebar(page).locator("a:focus");
    await page.keyboard.press("Tab");
    for (let i = 1; i < MAX_TABS_ATE_A_SIDEBAR && (await linkFocado.count()) === 0; i++) {
      await page.keyboard.press("Tab");
    }
    await expect(linkFocado, "o Tab precisa chegar a um link da Sidebar").toHaveCount(1);

    const comFoco = await linkFocado.evaluate((el) => {
      const cs = getComputedStyle(el);
      return {
        visivel: el.matches(":focus-visible"),
        estilo: cs.outlineStyle,
        largura: cs.outlineWidth,
      };
    });
    expect(comFoco.visivel, "foco por teclado é :focus-visible").toBe(true);
    expect(comFoco.estilo).not.toBe("none");
    expect(comFoco.largura).toBe("2px");

    await page.screenshot({
      path: caminhoDaFoto(testInfo, `sidebar-foco-teclado-${tema}.png`),
      clip: { x: 0, y: 0, width: 320, height: 720 },
    });
  });
}

test("Desempenho: percentuais no idioma da tela (vírgula decimal)", async ({ page }, testInfo) => {
  test.setTimeout(90_000);
  creds = await loginComoAdmin(page, creds);
  await page.goto("/app/metrics");
  const main = page.locator("main");
  await expect(main).toBeVisible();
  // Espera os gráficos montarem (o funil é o último bloco a chegar).
  await expect(main).toContainText("Performance por atendente", { timeout: 30_000 });
  await page.screenshot({ path: caminhoDaFoto(testInfo, "desempenho.png"), fullPage: true });

  // Nenhum percentual com ponto decimal (ex.: "21.3%") em pt-BR.
  const corpo = (await main.innerText()).replace(/\s+/g, " ");
  expect(corpo).not.toMatch(/\d\.\d+\s?%/);

  // LIMITE CONHECIDO: o seed do e2e não produz nenhum percentual nesta tela
  // (medido em 05/12/2026), então a linha acima passa sem ter o que reprovar.
  // A prova do valor com vírgula ("21,3%") é a de `formatarMedida` (unit).
  // A anotação deixa isso visível no relatório em vez de um verde mudo.
  const percentuais = corpo.match(/\d+(?:[.,]\d+)?\s?%/g) ?? [];
  testInfo.annotations.push({
    type: percentuais.length === 0 ? "sem-prova-em-tela" : "percentuais-medidos",
    description:
      percentuais.length === 0
        ? "Nenhum percentual na tela com este seed: a checagem de vírgula não teve o que medir."
        : percentuais.slice(0, 10).join(" · "),
  });
});
