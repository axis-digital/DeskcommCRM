/**
 * W1 · leitura do menu — prova pela TELA (DoD item 12).
 *
 * O item da tela aberta na Sidebar tem UM sinal (fundo neutro + barra de 2 px),
 * e o anel de foco só aparece com o teclado. Medido com getComputedStyle, nos
 * dois temas, e fotografado em `evidence/w1-fundacao/`.
 *
 * Pré-requisito: `.e2e-creds.json` (scripts/seed-e2e-credentials.ts).
 */
import { mkdirSync } from "node:fs";
import * as path from "node:path";

import { test, expect, type Page } from "./helpers/test";

import { lerCreds, loginComoAdmin } from "./helpers/login-admin";

const EVIDENCE = path.join(process.cwd(), "evidence", "w1-fundacao");
mkdirSync(EVIDENCE, { recursive: true });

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
  test(`Sidebar: item ativo com um sinal só, tema ${tema}`, async ({ page }) => {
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
      path: path.join(EVIDENCE, `sidebar-ativo-${tema}.png`),
      clip: { x: 0, y: 0, width: 320, height: 720 },
    });

    // Com o teclado, o anel volta (acessibilidade preservada).
    await page.keyboard.press("Tab");
    const comFoco = await page.evaluate(() => {
      const el = document.activeElement as HTMLElement | null;
      if (!el) return null;
      const cs = getComputedStyle(el);
      return {
        visivel: el.matches(":focus-visible"),
        estilo: cs.outlineStyle,
        largura: cs.outlineWidth,
      };
    });
    expect(comFoco?.visivel).toBe(true);
    expect(comFoco?.estilo).not.toBe("none");
    expect(comFoco?.largura).toBe("2px");

    await page.screenshot({
      path: path.join(EVIDENCE, `sidebar-foco-teclado-${tema}.png`),
      clip: { x: 0, y: 0, width: 320, height: 720 },
    });
  });
}

test("Desempenho: percentuais no idioma da tela (vírgula decimal)", async ({ page }) => {
  test.setTimeout(90_000);
  creds = await loginComoAdmin(page, creds);
  await page.goto("/app/metrics");
  await expect(page.locator("main")).toBeVisible();
  await page.waitForTimeout(1500);
  await page.screenshot({ path: path.join(EVIDENCE, "desempenho.png"), fullPage: true });

  // Nenhum percentual com ponto decimal (ex.: "21.3%") em pt-BR.
  const corpo = (await page.locator("main").innerText()).replace(/\s+/g, " ");
  expect(corpo).not.toMatch(/\d\.\d+\s?%/);
});
