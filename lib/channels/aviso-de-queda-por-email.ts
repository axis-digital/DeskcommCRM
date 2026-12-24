/**
 * A QUEDA DO WHATSAPP QUE NINGUÉM VIU: o aviso passivo ganha uma voz.
 *
 * ─── O defeito medido ───────────────────────────────────────────────────────
 *
 * Em 23/12/2026 o WhatsApp de uma instalação foi desvinculado pelo celular às
 * 05:55 (local) e ficou ~3 h sem conectar. O CRM detectou na hora e abriu o
 * aviso crítico na Central — mas a Central e a faixa do topo só são vistas por
 * quem está com o CRM aberto. Push não existe para queda de canal e e-mail
 * nunca houve: ninguém foi procurado, e quem reconectou foi quem por acaso
 * abriu o sistema.
 *
 * ─── O que este módulo faz ──────────────────────────────────────────────────
 *
 * Passado um prazo sem a conexão voltar, os ADMINISTRADORES da empresa recebem
 * um e-mail dizendo qual número caiu, desde quando e o que fazer. UMA vez por
 * episódio: o item crítico da Central é o episódio (ele é atualizado, não
 * duplicado — `canal-um-aviso-por-episodio`), então "um e-mail por item" é "um
 * e-mail por queda".
 *
 * ─── Decisões que parecem estranhas e não são ───────────────────────────────
 *
 * - **O marcador "já avisei" é uma linha de `api_audit_log`**, gravada ANTES do
 *   envio. Sem coluna nova (migration custa a todo clone) e a trilha sai de
 *   graça. Se a gravação falha, não envia e tenta de novo na próxima rodada;
 *   se o envio falha, NÃO repete — envio em dobro é pior que não-envio, e o
 *   aviso da Central segue de pé.
 * - **Melhor esforço, sempre.** Nunca lança: o vigia que chama este módulo tem
 *   outra missão (perguntar ao transporte se a conexão está de pé) e não pode
 *   parar porque o SMTP caiu.
 * - **Sem e-mail configurado, silêncio com log.** Instalação sem Resend nem SMTP
 *   continua exatamente como era: a Central é o único aviso.
 * - **Só crítico.** `warn` ("preso em Conectando…", "não deu para verificar") é
 *   oscilação que se resolve sozinha; e-mail por ela ensinaria a ignorar o
 *   próximo.
 * - **Português.** Os avisos de queda saem em português por desenho
 *   (`avisoDaConexao`); o e-mail acompanha. Traduzir é um passo à parte.
 */
import type { SupabaseClient } from "@supabase/supabase-js";

import { marcaDaSaida } from "@/lib/branding/saida";
import { REF_KIND_SESSAO } from "@/lib/channels/health";
import { emailsDosAdmins } from "@/lib/email/admins-da-organizacao";
import { emailConfigurado, sendEmail } from "@/lib/email/roteador";
import { buildEmailDaCobranca } from "@/lib/email/templates/cobranca";
import { env } from "@/lib/env";
import { logger } from "@/lib/logger";

/** Quanto tempo a queda crítica precisa estar aberta para sair da tela e ir ao e-mail. */
export const PRAZO_DO_AVISO_POR_EMAIL_MS = 30 * 60_000;

/** A ação da trilha que marca "este episódio já foi avisado por e-mail". */
export const ACAO_DO_AVISO_POR_EMAIL = "channel.queda_avisada_por_email";

/** Os dois tipos de item crítico que a queda de uma conexão abre na Central. */
const TIPOS_DE_QUEDA = ["qr_rescan", "channel_number_alert"] as const;

/** Teto por rodada: cada item pode custar vários e-mails. */
const LIMITE_POR_RODADA = 20;

/** O recorte do item da Central que interessa aqui. */
export interface ItemDeQueda {
  id: string;
  organization_id: string;
  ref_id: string;
  created_at: string;
}

/** O que a rodada fez, para o log e para os testes. */
export interface DesfechoDoAviso {
  candidatos: number;
  enviados: number;
  jaAvisados: number;
  semDestinatario: number;
  ignorados: number;
  pulado?: "email_nao_configurado";
}

const VAZIO: DesfechoDoAviso = { candidatos: 0, enviados: 0, jaAvisados: 0, semDestinatario: 0, ignorados: 0 };

/**
 * Os itens abertos há mais que o prazo. Pura: o relógio entra por parâmetro.
 * `created_at` ilegível não passa (ficar de fora é o lado seguro: o próximo
 * item bom ainda sai).
 */
export function itensForaDoPrazo(
  itens: readonly ItemDeQueda[],
  agora: Date,
  prazoMs: number = PRAZO_DO_AVISO_POR_EMAIL_MS,
): ItemDeQueda[] {
  return itens.filter((i) => {
    const criado = Date.parse(i.created_at);
    return Number.isFinite(criado) && agora.getTime() - criado >= prazoMs;
  });
}

/** "há 3 h 10 min", "há 45 min". Pura. */
export function haQuantoTempo(desde: string, agora: Date): string {
  const min = Math.max(0, Math.round((agora.getTime() - Date.parse(desde)) / 60_000));
  if (min < 60) return `há ${min} min`;
  const h = Math.floor(min / 60);
  const resto = min % 60;
  return resto === 0 ? `há ${h} h` : `há ${h} h ${resto} min`;
}

const urlBase = () => (env.NEXT_PUBLIC_APP_URL ?? "").replace(/\/+$/, "");

/**
 * Procura as quedas críticas que passaram do prazo e avisa os administradores.
 * Nunca lança.
 */
export async function avisarQuedasPorEmail(
  admin: SupabaseClient,
  { agora = new Date(), prazoMs = PRAZO_DO_AVISO_POR_EMAIL_MS }: { agora?: Date; prazoMs?: number } = {},
): Promise<DesfechoDoAviso> {
  const desfecho: DesfechoDoAviso = { ...VAZIO };
  try {
    const corte = new Date(agora.getTime() - prazoMs).toISOString();
    const { data, error } = await admin
      .from("agent_inbox_items")
      .select("id, organization_id, ref_id, created_at")
      .eq("status", "open")
      .eq("severity", "critical")
      .eq("ref_kind", REF_KIND_SESSAO)
      .in("kind", [...TIPOS_DE_QUEDA])
      .not("ref_id", "is", null)
      .not("organization_id", "is", null)
      .lte("created_at", corte)
      .order("created_at", { ascending: true })
      .limit(LIMITE_POR_RODADA);
    if (error) {
      logger.warn("canal.queda_por_email.leitura_falhou", { codigo: error.code ?? null });
      return desfecho;
    }
    const candidatos = itensForaDoPrazo((data ?? []) as ItemDeQueda[], agora, prazoMs);
    desfecho.candidatos = candidatos.length;
    if (candidatos.length === 0) return desfecho;

    if (!(await emailConfigurado())) {
      logger.info("canal.queda_por_email.sem_email_configurado", { candidatos: candidatos.length });
      return { ...desfecho, pulado: "email_nao_configurado" };
    }

    for (const item of candidatos) {
      try {
        await avisarUmaQueda(admin, item, agora, desfecho);
      } catch (e) {
        desfecho.ignorados += 1;
        logger.warn("canal.queda_por_email.item_falhou", {
          item_id: item.id,
          motivo: e instanceof Error ? e.message : "desconhecido",
        });
      }
    }
  } catch (e) {
    logger.warn("canal.queda_por_email.rodada_falhou", { motivo: e instanceof Error ? e.message : "desconhecido" });
  }
  if (desfecho.enviados > 0 || desfecho.semDestinatario > 0) logger.info("canal.queda_por_email.rodada", { ...desfecho });
  return desfecho;
}

async function avisarUmaQueda(
  admin: SupabaseClient,
  item: ItemDeQueda,
  agora: Date,
  desfecho: DesfechoDoAviso,
): Promise<void> {
  // A conexão ainda existe, está ativa e continua fora do ar? O item pode estar
  // aberto por atraso do vigia numa conexão que já voltou ou foi excluída.
  const { data: canal, error: erroDoCanal } = await admin
    .from("channel_sessions")
    .select("id, status, archived_at, display_name, phone_number")
    .eq("organization_id", item.organization_id)
    .eq("id", item.ref_id)
    .maybeSingle();
  if (erroDoCanal) throw new Error(`canal ilegível (${erroDoCanal.code ?? "sem_codigo"})`);
  const c = canal as { status: string; archived_at: string | null; display_name: string | null; phone_number: string | null } | null;
  if (!c || c.archived_at || c.status === "WORKING") {
    desfecho.ignorados += 1;
    return;
  }

  // Já avisamos ESTE episódio? O episódio começa quando o item nasceu.
  const { data: jaFeito, error: erroDaTrilha } = await admin
    .from("api_audit_log")
    .select("id")
    .eq("organization_id", item.organization_id)
    .eq("action", ACAO_DO_AVISO_POR_EMAIL)
    .eq("resource_id", item.ref_id)
    .gte("created_at", item.created_at)
    .limit(1);
  if (erroDaTrilha) throw new Error(`trilha ilegível (${erroDaTrilha.code ?? "sem_codigo"})`);
  if ((jaFeito ?? []).length > 0) {
    desfecho.jaAvisados += 1;
    return;
  }

  const para = await emailsDosAdmins(admin, item.organization_id);

  // O marcador entra ANTES do envio (ver o cabeçalho). Sem ninguém a avisar ele
  // também entra, com `destinatarios: 0`: a trilha diz que tentamos, e a rodada
  // seguinte não repete a tentativa a cada 5 minutos.
  const { error: erroDoMarcador } = await admin.from("api_audit_log").insert({
    organization_id: item.organization_id,
    action: ACAO_DO_AVISO_POR_EMAIL,
    resource_type: REF_KIND_SESSAO,
    resource_id: item.ref_id,
    metadata: { item_id: item.id, destinatarios: para.length, status: c.status, aberto_em: item.created_at },
  });
  if (erroDoMarcador) throw new Error(`marcador não gravado (${erroDoMarcador.code ?? "sem_codigo"})`);

  if (para.length === 0) {
    desfecho.semDestinatario += 1;
    return;
  }

  const apelido = c.display_name ?? c.phone_number ?? "sem nome";
  const marca = await marcaDaSaida(item.organization_id, { semMemo: true });
  const email = buildEmailDaCobranca({
    titulo: `O WhatsApp "${apelido}" está fora do ar ${haQuantoTempo(item.created_at, agora)}`,
    corpo:
      "Nenhuma mensagem entra nem sai por este número até ele voltar. " +
      "Abra Conexões e use Reconectar; se o número foi desvinculado no celular (Aparelhos conectados), " +
      "será preciso escanear o QR de novo.",
    marca,
    idioma: "pt-BR",
    // `?qr=<id>` abre o pareamento direto, e só faz sentido com o QR à espera (o mesmo
    // destino da faixa do topo); nos demais estados o botão leva à lista.
    botao: {
      rotulo: "Abrir Conexões",
      href: `${urlBase()}/app/connections${c.status === "SCAN_QR_CODE" ? `?qr=${item.ref_id}` : ""}`,
    },
    rodape: "Você recebe este aviso porque administra esta empresa. Enviamos um por queda.",
  });

  for (const to of para) {
    const r = await sendEmail({
      to,
      subject: email.subject,
      html: email.html,
      text: email.text,
      fromName: marca.nome,
      tags: [{ name: "tipo", value: "queda_de_canal" }],
    });
    if (r.ok) desfecho.enviados += 1;
    // Só o código do erro: o endereço é dado pessoal e não entra no log.
    else logger.warn("canal.queda_por_email.nao_saiu", { item_id: item.id, erro: r.error ?? "desconhecido", via: r.via ?? null });
  }
}
