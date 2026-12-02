import type { Metadata } from "next";
import { redirect } from "next/navigation";

import { QuadroDeAtendimentos } from "@/components/atendimentos/QuadroDeAtendimentos";
import { requireAuth, resolveActiveOrg } from "@/lib/auth/server";

export const dynamic = "force-dynamic";
export const metadata: Metadata = { title: "Atendimentos" };

/**
 * A fila dos atendimentos não comerciais.
 *
 * O `?lead=` é o mesmo contrato do funil: tarefas, avisos e links estáveis
 * apontam para um lead, e aqui ele abre a ficha do atendimento em vez de um
 * card comercial — que não existe mais no quadro de vendas.
 */
export default async function AtendimentosPage({
  searchParams,
}: {
  searchParams: Promise<{ lead?: string | string[] }>;
}) {
  const user = await requireAuth();
  const activeOrg = await resolveActiveOrg(user);
  if (!activeOrg) redirect("/app");

  const params = await searchParams;
  const lead = typeof params.lead === "string" ? params.lead : null;

  return (
    <div className="flex h-full min-w-0 flex-col gap-6 md:p-6">
      <QuadroDeAtendimentos leadPedido={lead} />
    </div>
  );
}
