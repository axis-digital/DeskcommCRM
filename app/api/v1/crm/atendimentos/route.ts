import { randomUUID } from "node:crypto";

import { fail, ok } from "@/lib/api/wrappers";
import { listarAtendimentos } from "@/lib/atendimentos/servico";
import { requireRole } from "@/lib/auth/require-role";
import { traduzir } from "@/lib/i18n/dicionario";
import { createClient } from "@/lib/supabase/server";

export const dynamic = "force-dynamic";

export async function GET(): Promise<Response> {
  const requestId = randomUUID();
  const authz = await requireRole("viewer", { requestId, resource: "crm_leads" });
  if (!authz.ok) return authz.response;
  const resultado = await listarAtendimentos(await createClient(), authz.org.orgId);
  if (!resultado.ok) return fail(resultado.codigo, traduzir(resultado.mensagem, authz.user.idioma), resultado.httpStatus, { requestId });
  return ok(resultado.quadro, { requestId });
}
