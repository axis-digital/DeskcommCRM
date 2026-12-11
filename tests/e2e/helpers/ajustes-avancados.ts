/**
 * Sincronia e configurações do número por QR só aparecem para quem administra a
 * INSTALAÇÃO, atrás do botão "Ajustes avançados" em Conexões.
 *
 * As specs que exercem esses controles promovem o próprio usuário enquanto rodam
 * e desfazem no fim — o `e2e-admin` não pode SAIR promovido: outras specs medem
 * justamente que ele é só administrador da empresa.
 */
import { createClient } from "@supabase/supabase-js";

import { credenciaisSupabaseDeTeste } from "../../../scripts/lib/env-de-teste";
import { expect, type Page } from "./test";

/** Promove a administrador da instalação e devolve a função que volta ao estado anterior. */
export async function promoverAInstalacao(userId: string): Promise<() => Promise<void>> {
  const { url, serviceRole } = credenciaisSupabaseDeTeste();
  const db = createClient(url, serviceRole, { auth: { persistSession: false } });
  const confere = ({ error }: { error: { message: string } | null }) => {
    if (error) throw new Error(`platform_admins: ${error.message}`);
  };

  const antes = await db
    .from("platform_admins")
    .select("scope, revoked_at")
    .eq("user_id", userId)
    .maybeSingle();
  confere(antes);
  const anterior = antes.data as { scope: string; revoked_at: string | null } | null;

  if (anterior) {
    confere(
      await db
        .from("platform_admins")
        .update({ scope: "full", revoked_at: null })
        .eq("user_id", userId),
    );
    return async () => {
      confere(await db.from("platform_admins").update(anterior).eq("user_id", userId));
    };
  }

  confere(
    await db.from("platform_admins").insert({
      user_id: userId,
      granted_by: userId,
      scope: "full",
      mfa_required: false,
      reason: "Fixture E2E: ajustes avançados de Conexões",
    }),
  );
  return async () => {
    confere(await db.from("platform_admins").delete().eq("user_id", userId));
  };
}

/** Abre os ajustes avançados na tela de Conexões. Chamar de novo não fecha. */
export async function abrirAjustesAvancados(page: Page): Promise<void> {
  const botao = page.getByRole("button", { name: "Ajustes avançados" });
  // O "não administra a instalação" de quem acabou de ser promovido pode estar
  // no cache curto do servidor (30 s): recarrega até o botão aparecer.
  await expect(async () => {
    try {
      await expect(botao).toBeVisible({ timeout: 10_000 });
    } catch (erro) {
      await page.reload();
      throw erro;
    }
  }).toPass({ timeout: 60_000 });
  if ((await botao.getAttribute("aria-expanded")) !== "true") await botao.click();
  await expect(botao).toHaveAttribute("aria-expanded", "true");
}
