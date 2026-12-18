/**
 * Abre os grupos recolhíveis da tela de Conversões.
 *
 * O formulário de captura, o script do site e as regras por etapa começam FECHADOS
 * (`GrupoRecolhivel`: o painel segue montado, só ganha `hidden`). Um painel `hidden`
 * não aceita `fill`, `click` nem `innerText`, e o estado de aberto não sobrevive a
 * `reload`/`goto` — então toda interação com esses blocos começa por `abrirGrupo`, de novo
 * a cada carregamento da página.
 */
import { expect, type Page } from "./test";

export async function abrirGrupo(page: Page, id: string): Promise<void> {
  const botao = page.locator(`button[aria-controls="${id}-painel"]`);
  await expect(botao).toBeVisible();
  if ((await botao.getAttribute("aria-expanded")) !== "true") await botao.click();
  await expect(botao).toHaveAttribute("aria-expanded", "true");
}

/** Abre o balão "i" (primeiro, ou o N-ésimo) dentro de um trecho da página. */
export async function abrirAjuda(page: Page, escopo: string, indice = 0): Promise<void> {
  await page.locator(escopo).getByRole("button", { name: "Mais detalhes" }).nth(indice).click();
}
