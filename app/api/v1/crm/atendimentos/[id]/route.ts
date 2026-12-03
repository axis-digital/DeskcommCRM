import { randomUUID } from "node:crypto";
import { type NextRequest } from "next/server";
import { z } from "zod";

import { fail, ok } from "@/lib/api/wrappers";
import { patchAtendimentoSchema } from "@/lib/atendimentos/contratos";
import { atualizarAtendimento } from "@/lib/atendimentos/servico";
import { requireRole } from "@/lib/auth/require-role";
import { traduzir } from "@/lib/i18n/dicionario";
import { requireSupportWrite } from "@/lib/impersonate/support";
import { createClient } from "@/lib/supabase/server";

export const dynamic = "force-dynamic";

export async function PATCH(req: NextRequest, ctx: { params: Promise<{ id: string }> }): Promise<Response> {
  const requestId = randomUUID();
  const path = z.object({ id: z.uuid() }).safeParse(await ctx.params);
  const body = patchAtendimentoSchema.safeParse(await req.json().catch(() => null));
  if (!path.success || !body.success) return fail("validation_failed", "Confira o identificador, a etapa, o próximo passo e as datas do atendimento.", 422, { requestId });
  const authz = await requireRole("agent", { requestId, resource: "crm_leads" });
  if (!authz.ok) return authz.response;
  const supportDenied = await requireSupportWrite();
  if (supportDenied) return supportDenied;
  const resultado = await atualizarAtendimento(await createClient(), {
    organizationId: authz.org.orgId, leadId: path.data.id, actorUserId: authz.user.id, requestId, patch: body.data,
  });
  if (!resultado.ok) return fail(resultado.codigo, traduzir(resultado.mensagem, authz.user.idioma), resultado.httpStatus, { requestId });
  return ok({ lead: resultado.lead, demanda: resultado.demanda, ja_estava: resultado.jaEstava }, { requestId });
}
