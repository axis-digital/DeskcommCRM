/**
 * MÍDIA DO HISTÓRICO IMPORTADO (imagem e áudio) — #87, fork Axis.
 *
 * O histórico entra pelo banco SEM o arquivo: o WAHA só entrega a mídia por um
 * pedido à parte (`WahaClient.baixarMidiaDaMensagem`), lento e sujeito a falha.
 * A linha de `image`/`audio` nasce `metadata.media_status = "pendente"` com as
 * duas marcas do histórico (`historico_importado = "true"` e
 * `importada_do_historico`): a migration 9909 faz isso para a importação ao
 * parear, e `mapearMensagemDoAcervo` para a rodada manual.
 *
 * Este módulo é a regra ÚNICA de resolver uma pendente, usada pelos dois
 * caminhos que a drenam:
 *   - a rodada manual (`rodada.ts`), página a página, com o teto de chamadas dela;
 *   - o passo do cron `historico-import` (`drenarMidiasPendentes`), um lote
 *     pequeno por execução, que alcança o que a importação ao parear deixou.
 *
 * Resolver uma pendente é:
 *   - `erro: true` do canal ("o WhatsApp não guarda mais")  → `indisponivel`;
 *   - URL devolvida → grava `media_url`, `media_status = "solicitada"` e emite
 *     `media.persist_requested` com `source = "historico_importado"` (o worker
 *     guarda no storage e, pela marca, NÃO deriva: nada de transcrição ou visão
 *     paga sobre mensagem de meses atrás);
 *   - sem URL e sem erro, ou tempo esgotado → conta `tentativas_midia` e vira
 *     `indisponivel` na 3ª.
 *
 * Nada aqui baixa dentro de transação do banco nem dentro da gravação do lote.
 *
 * ─── Backfill dos já importados (opt-in por organização) ────────────────────
 *
 * As linhas importadas ANTES da 9909 não têm marca. `prepararBackfillDeMidia`
 * as marca `pendente` — só nas organizações que ligaram
 * `organizations.settings.historico_midia.backfill = true`, só dentro da janela
 * (`janela_dias`, padrão 30, nunca acima de `HISTORICO_MIDIA_BACKFILL_MAX_DIAS`,
 * padrão 90) e só em lotes pequenos, enquanto a fila da organização estiver
 * curta. O cron retoma a cada minuto até esvaziar a janela.
 *
 * ─── Disco ──────────────────────────────────────────────────────────────────
 *
 * O app NÃO consegue medir o disco livre de quem guarda o arquivo (o `/app/.media`
 * do WAHA e o Storage do Supabase moram em outra máquina ou contêiner), então não
 * existe "parar se o livre cair abaixo de X" aqui — fingir essa guarda seria pior
 * que não tê-la. O freio é de vazão: lote de `HISTORICO_MIDIA_LOTE` downloads por
 * minuto (0 desliga a drenagem inteira), janela por data e teto por rodada.
 */
import type { SupabaseClient } from "@supabase/supabase-js";

import { MARGEM_PARA_CHAMADA_MS, TETO_DO_DOWNLOAD_MS } from "@/lib/channels/historico/prazo";
import { logger } from "@/lib/logger";
import { STATUS_OPERANTE } from "@/lib/organizacao/operante";
import { getWahaClient } from "@/lib/waha/client";
import { bareWaMessageId, chatIdFromWaMessageId } from "@/lib/waha/message-id";

/** Tentativas sem veredito antes de a mídia virar `indisponivel`. */
export const LIMITE_DE_TENTATIVAS_DE_MIDIA = 3;
/** Downloads por execução do cron (1 por minuto). Cabe no teto de chamadas da rodada. */
export const LOTE_PADRAO_DE_MIDIAS = 10;
/** Janela padrão do backfill, em dias. */
export const JANELA_PADRAO_DO_BACKFILL_DIAS = 30;
/** Teto padrão da janela que a organização pode escolher. */
export const MAXIMO_PADRAO_DO_BACKFILL_DIAS = 90;
/** Linhas marcadas `pendente` por organização e por execução do backfill. */
export const TETO_DO_BACKFILL_POR_RODADA = 200;
/** O backfill só marca mais quando a fila da organização tem menos que isto. */
const FILA_CURTA = 200;

/** Cliente do canal, só com o que a mídia usa. */
export interface CanalDeMidia {
  baixarMidiaDaMensagem(
    session: string,
    chatId: string,
    messageId: string,
    opts?: { tetoMs?: number },
  ): Promise<{ url: string | null; erro: boolean }>;
}

export type VereditoDaMidia =
  /** URL obtida; `media.persist_requested` emitido. */
  | "baixada"
  /** Sem arquivo e sem volta: `erro` do canal ou 3ª tentativa. */
  | "indisponivel"
  /** Tentativa contada; segue `pendente`. */
  | "pendente"
  /** Outro caminho resolveu a linha antes: nada foi feito. */
  | "ja_resolvida";

export function mensagemDeErro(err: unknown): string {
  if (err instanceof Error) return err.message;
  if (
    err &&
    typeof err === "object" &&
    typeof (err as { message?: unknown }).message === "string"
  ) {
    return (err as { message: string }).message;
  }
  return String(err);
}

/** O teto de tempo do pedido estourou (o cliente do WAHA diz `waha_timeout`). */
export function ehTempoEsgotado(err: unknown): boolean {
  return err instanceof Error && err.message.startsWith("waha_timeout");
}

/** O canal respondeu, mas recusou ESTA mídia (HTTP de erro): falha da mensagem, não do canal. */
function ehErroDaMensagem(err: unknown): boolean {
  return err instanceof Error && err.message.startsWith("waha_media_");
}

async function atualizarMensagem(
  admin: SupabaseClient,
  organizationId: string,
  id: string,
  patch: Record<string, unknown>,
  soSePendente = false,
): Promise<boolean> {
  const base = admin
    .from("messages")
    .update(patch as never)
    .eq("id", id)
    .eq("organization_id", organizationId);
  if (!soSePendente) {
    const { error } = await base;
    if (error) throw new Error(`messages_update_midia: ${mensagemDeErro(error)}`);
    return true;
  }
  // A guarda: se a rodada manual e o cron pegaram a mesma linha, só um grava e emite.
  const { data, error } = await base.eq("metadata->>media_status", "pendente").select("id");
  if (error) throw new Error(`messages_update_midia: ${mensagemDeErro(error)}`);
  return (data ?? []).length > 0;
}

export interface PedidoDeMidia {
  organizationId: string;
  conversationId: string;
  /** A linha de `messages`, com o `metadata` que foi lido. */
  mensagem: { id: string; metadata: Record<string, unknown> | null };
  nomeNoCanal: string;
  chatId: string;
  messageIdNoCanal: string;
  /** Só grava se a linha ainda estiver `pendente` (o cron, que concorre com a rodada). */
  soSePendente?: boolean;
  /**
   * Falha de transporte que NÃO é da mensagem (canal fora do ar) conta tentativa?
   * A rodada manual conta (comportamento histórico); o cron não: uma queda do
   * WAHA não pode gastar as três tentativas das mídias da frente da fila.
   */
  contarFalhaDeRede?: boolean;
}

/**
 * Pede UMA mídia ao canal e aplica o veredito na linha. Lança quando o canal
 * falha por transporte (menos o tempo esgotado e a 3ª tentativa, que são
 * veredito); quem chama decide parar ou seguir.
 */
export async function resolverUmaMidia(
  admin: SupabaseClient,
  canal: CanalDeMidia,
  pedido: PedidoDeMidia,
): Promise<VereditoDaMidia> {
  const { organizationId, mensagem, soSePendente = false } = pedido;
  const meta = mensagem.metadata ?? {};

  /** Tentativa sem veredito: conta e, na 3ª, desiste da mídia. */
  const contarTentativa = async (): Promise<{ desistiu: boolean }> => {
    const tentativas = (typeof meta.tentativas_midia === "number" ? meta.tentativas_midia : 0) + 1;
    if (tentativas < LIMITE_DE_TENTATIVAS_DE_MIDIA) {
      await atualizarMensagem(admin, organizationId, mensagem.id, {
        metadata: { ...meta, tentativas_midia: tentativas },
      });
      return { desistiu: false };
    }
    await atualizarMensagem(admin, organizationId, mensagem.id, {
      metadata: { ...meta, tentativas_midia: tentativas, media_status: "indisponivel" },
    });
    return { desistiu: true };
  };

  let resposta: { url: string | null; erro: boolean };
  try {
    resposta = await canal.baixarMidiaDaMensagem(
      pedido.nomeNoCanal,
      pedido.chatId,
      pedido.messageIdNoCanal,
      {
        tetoMs: TETO_DO_DOWNLOAD_MS,
      },
    );
  } catch (err) {
    // Limite de 3 tentativas por mensagem: sem ele, uma mídia que o canal recusa
    // SEMPRE (ex.: 500) travaria a frente da fila. Tempo esgotado em UM download
    // não é o canal fora do ar: conta e segue.
    if (!ehTempoEsgotado(err) && !ehErroDaMensagem(err) && !pedido.contarFalhaDeRede) throw err;
    const { desistiu } = await contarTentativa();
    if (desistiu) return "indisponivel";
    if (ehTempoEsgotado(err)) return "pendente";
    throw err;
  }

  const { url, erro } = resposta;
  if (!url) {
    // `erro: true` é "indisponível, não tente de novo". Sem URL e sem erro o canal
    // não devolveu o arquivo agora (não é veredito): conta tentativa.
    if (erro) {
      const gravou = await atualizarMensagem(
        admin,
        organizationId,
        mensagem.id,
        { metadata: { ...meta, media_status: "indisponivel" } },
        soSePendente,
      );
      return gravou ? "indisponivel" : "ja_resolvida";
    }
    const { desistiu } = await contarTentativa();
    return desistiu ? "indisponivel" : "pendente";
  }

  // `solicitada` (e não `pendente`) para ninguém pedir de novo; o worker troca por
  // `stored`. Leia-modifique-escreva: `historico_importado` fica.
  const gravou = await atualizarMensagem(
    admin,
    organizationId,
    mensagem.id,
    { media_url: url, metadata: { ...meta, media_status: "solicitada" } },
    soSePendente,
  );
  if (!gravou) return "ja_resolvida";
  const { error: erroDoEmit } = await admin.rpc(
    "emit_event" as never,
    {
      p_event_type: "media.persist_requested",
      p_entity_kind: "message",
      p_entity_id: mensagem.id,
      p_payload: { message_id: mensagem.id, conversation_id: pedido.conversationId },
      p_metadata: { source: "historico_importado" },
      p_organization_id: organizationId,
    } as never,
  );
  if (erroDoEmit) {
    // Desfaz para a próxima tentativa; o pedido não saiu.
    await atualizarMensagem(admin, organizationId, mensagem.id, {
      media_url: null,
      metadata: meta,
    });
    throw new Error(`emit_event: ${mensagemDeErro(erroDoEmit)}`);
  }
  return "baixada";
}

// ─── Onde pedir a mídia (chat e id no canal) ────────────────────────────────

interface ContatoParaChat {
  phone_number?: string | null;
  source_metadata?: Record<string, unknown> | null;
}

/** O chat do contato, quando nem a linha nem o id dizem em que chat ela mora. */
function chatDoContato(contato: ContatoParaChat | undefined): string | null {
  if (!contato) return null;
  const lid = contato.source_metadata?.waha_lid;
  const chatSalvo = contato.source_metadata?.waha_chat_id;
  if (typeof chatSalvo === "string" && chatSalvo.includes("@")) return chatSalvo;
  const fone = (contato.phone_number ?? "").replace(/\D/g, "");
  if (fone) return `${fone}@c.us`;
  if (typeof lid === "string" && lid) return `${lid.replace(/\D/g, "")}@lid`;
  return null;
}

/**
 * O par (chat, id da mensagem NO CANAL) de uma linha importada. A entrada grava o
 * id composto (`false_<chat>_<id>`); a saída, só o "bare", e então o composto é
 * reconstruído com `true_` e o chat — que a 9909 guarda em `metadata.waha_chat_id`
 * e, para o que foi importado antes, vem do contato. `null` quando não há como
 * saber o chat: a mídia não tem como ser pedida.
 */
export function idsNoCanalDaLinha(
  linha: { external_id: string; direction: string; metadata: Record<string, unknown> | null },
  contato?: ContatoParaChat,
): { chatId: string; messageId: string } | null {
  const salvo = linha.metadata?.waha_chat_id;
  const chatSalvo = typeof salvo === "string" && salvo.includes("@") ? salvo : null;
  const bare = bareWaMessageId(linha.external_id);
  const composto = linha.external_id.includes("_");
  const chatDoId = composto ? chatIdFromWaMessageId(linha.external_id) : null;
  const chatId = chatDoId ?? chatSalvo ?? chatDoContato(contato);
  if (!chatId) return null;
  if (linha.direction === "inbound" && composto && chatDoId) {
    return { chatId, messageId: linha.external_id };
  }
  return {
    chatId,
    messageId: `${linha.direction === "outbound" ? "true" : "false"}_${chatId}_${bare}`,
  };
}

// ─── Drenagem pelo cron ─────────────────────────────────────────────────────

/** `HISTORICO_MIDIA_LOTE`: inteiro de 0 a 50; vazio/inválido = padrão; 0 = drenagem desligada. */
export function loteDeMidiasDoAmbiente(valor = process.env.HISTORICO_MIDIA_LOTE): number {
  if (valor === undefined || valor.trim() === "") return LOTE_PADRAO_DE_MIDIAS;
  const n = Number(valor);
  if (!Number.isInteger(n) || n < 0) return LOTE_PADRAO_DE_MIDIAS;
  return Math.min(n, 50);
}

/** `HISTORICO_MIDIA_BACKFILL_MAX_DIAS`: o teto da janela que uma organização pode escolher. */
export function maximoDoBackfillDoAmbiente(
  valor = process.env.HISTORICO_MIDIA_BACKFILL_MAX_DIAS,
): number {
  const n = Number(valor);
  if (valor === undefined || !Number.isInteger(n) || n < 1) return MAXIMO_PADRAO_DO_BACKFILL_DIAS;
  return Math.min(n, 3650);
}

export interface ResultadoDaDrenagem {
  examinadas: number;
  baixadas: number;
  indisponiveis: number;
  pendentes: number;
  ja_resolvidas: number;
  chamadas: number;
  parou: "fila_vazia" | "lote" | "prazo" | "erro_do_canal" | "desligada" | "sem_canal";
}

export interface OpcoesDaDrenagem {
  lote?: number;
  /** Epoch ms: passado `prazo - MARGEM_PARA_CHAMADA_MS` não começa outra chamada ao canal. */
  prazo?: number;
  relogio?: () => number;
  /** Ausente = o canal da instalação; `null` = sem canal configurado (a drenagem espera). */
  canal?: CanalDeMidia | null;
}

interface PendenteLida {
  id: string;
  organization_id: string;
  conversation_id: string;
  channel_session_id: string | null;
  contact_id: string | null;
  external_id: string;
  direction: string;
  metadata: Record<string, unknown> | null;
}

const VAZIA: ResultadoDaDrenagem = {
  examinadas: 0,
  baixadas: 0,
  indisponiveis: 0,
  pendentes: 0,
  ja_resolvidas: 0,
  chamadas: 0,
  parou: "fila_vazia",
};

/**
 * Drena as mídias `pendente` do histórico, uma execução do cron: no máximo `lote`
 * downloads, as mais novas primeiro, só de organização operante e canal
 * `WORKING`. Para na primeira falha de transporte do canal (WAHA fora do ar) sem
 * gastar a tentativa de ninguém. Nunca lança por falha do canal; erro do banco sobe.
 */
export async function drenarMidiasPendentes(
  admin: SupabaseClient,
  opcoes: OpcoesDaDrenagem,
): Promise<ResultadoDaDrenagem> {
  const lote = opcoes.lote ?? loteDeMidiasDoAmbiente();
  if (lote <= 0) return { ...VAZIA, parou: "desligada" };
  // Sem canal configurado não há de onde baixar: a marca fica e a drenagem espera.
  const canal = opcoes.canal === undefined ? getWahaClient() : opcoes.canal;
  if (!canal) return { ...VAZIA, parou: "sem_canal" };
  const relogio = opcoes.relogio ?? Date.now;
  const semTempo = () =>
    opcoes.prazo !== undefined && opcoes.prazo - relogio() < MARGEM_PARA_CHAMADA_MS;
  const r: ResultadoDaDrenagem = { ...VAZIA };

  // Lê mais que o lote: linha de canal parado ou de empresa suspensa é pulada em memória.
  const { data, error } = await admin
    .from("messages")
    .select(
      "id, organization_id, conversation_id, channel_session_id, contact_id, external_id, direction, metadata",
    )
    .eq("metadata->>media_status", "pendente")
    .eq("metadata->>historico_importado", "true")
    .order("sent_at", { ascending: false })
    .limit(lote * 5);
  if (error) throw new Error(`historico_midia_leitura: ${mensagemDeErro(error)}`);
  const lidas = (data ?? []) as PendenteLida[];
  if (lidas.length === 0) return r;

  const idsDe = (campo: "organization_id" | "channel_session_id" | "contact_id") => [
    ...new Set(lidas.map((l) => l[campo]).filter((v): v is string => typeof v === "string")),
  ];

  const [orgs, sessoes] = await Promise.all([
    admin.from("organizations").select("id, status").in("id", idsDe("organization_id")),
    admin
      .from("channel_sessions")
      .select("id, organization_id, waha_session_name, status")
      .in("id", idsDe("channel_session_id")),
  ]);
  if (orgs.error) throw new Error(`historico_midia_orgs: ${mensagemDeErro(orgs.error)}`);
  if (sessoes.error) throw new Error(`historico_midia_sessoes: ${mensagemDeErro(sessoes.error)}`);
  const operantes = new Set(
    ((orgs.data ?? []) as Array<{ id: string; status: string | null }>)
      .filter((o) => o.status === STATUS_OPERANTE)
      .map((o) => o.id),
  );
  const nomeDaSessao = new Map(
    (
      (sessoes.data ?? []) as Array<{
        id: string;
        organization_id: string;
        waha_session_name: string | null;
        status: string | null;
      }>
    )
      .filter((s) => s.status === "WORKING" && s.waha_session_name)
      .map((s) => [`${s.organization_id}:${s.id}`, s.waha_session_name as string]),
  );
  const alvos = lidas
    .filter(
      (l) =>
        operantes.has(l.organization_id) &&
        l.channel_session_id &&
        nomeDaSessao.has(`${l.organization_id}:${l.channel_session_id}`),
    )
    .slice(0, lote);
  if (alvos.length === 0) return r;

  // O contato só é lido para quem não tem o chat em lugar nenhum da própria linha.
  const semChat = alvos.filter(
    (l) => !l.metadata?.waha_chat_id && !chatIdFromWaMessageId(l.external_id) && l.contact_id,
  );
  const contatos = new Map<string, ContatoParaChat>();
  if (semChat.length > 0) {
    const { data: cs, error: erroDeContatos } = await admin
      .from("contacts")
      .select("id, phone_number, source_metadata")
      .in("id", [...new Set(semChat.map((l) => l.contact_id as string))]);
    if (erroDeContatos)
      throw new Error(`historico_midia_contatos: ${mensagemDeErro(erroDeContatos)}`);
    for (const c of (cs ?? []) as Array<ContatoParaChat & { id: string }>) contatos.set(c.id, c);
  }

  const porCanal = new Map<
    string,
    { organizationId: string; sessionId: string; baixadas: number; indisponiveis: number }
  >();
  const somar = (l: PendenteLida, campo: "baixadas" | "indisponiveis") => {
    const chave = `${l.organization_id}:${l.channel_session_id}`;
    const atual = porCanal.get(chave) ?? {
      organizationId: l.organization_id,
      sessionId: l.channel_session_id as string,
      baixadas: 0,
      indisponiveis: 0,
    };
    atual[campo] += 1;
    porCanal.set(chave, atual);
  };

  r.parou = "fila_vazia";
  for (const l of alvos) {
    if (r.chamadas >= lote) {
      r.parou = "lote";
      break;
    }
    if (semTempo()) {
      r.parou = "prazo";
      break;
    }
    r.examinadas += 1;
    const ids = idsNoCanalDaLinha(l, l.contact_id ? contatos.get(l.contact_id) : undefined);
    if (!ids) {
      // Sem chat não há como pedir o arquivo, hoje nem depois: não fica na frente da fila.
      const meta = l.metadata ?? {};
      await atualizarMensagem(
        admin,
        l.organization_id,
        l.id,
        {
          metadata: { ...meta, media_status: "indisponivel" },
        },
        true,
      );
      r.indisponiveis += 1;
      somar(l, "indisponiveis");
      continue;
    }
    r.chamadas += 1;
    try {
      const v = await resolverUmaMidia(admin, canal, {
        organizationId: l.organization_id,
        conversationId: l.conversation_id,
        mensagem: { id: l.id, metadata: l.metadata },
        nomeNoCanal: nomeDaSessao.get(`${l.organization_id}:${l.channel_session_id}`) as string,
        chatId: ids.chatId,
        messageIdNoCanal: ids.messageId,
        soSePendente: true,
        contarFalhaDeRede: false,
      });
      if (v === "baixada") {
        r.baixadas += 1;
        somar(l, "baixadas");
      } else if (v === "indisponivel") {
        r.indisponiveis += 1;
        somar(l, "indisponiveis");
      } else if (v === "pendente") r.pendentes += 1;
      else r.ja_resolvidas += 1;
    } catch (err) {
      // O canal fora do ar (ou o emit recusado) não é veredito de mídia: para por hoje.
      logger.warn("[historico-midia] drenagem parou", { detail: mensagemDeErro(err) });
      r.parou = "erro_do_canal";
      break;
    }
  }
  if (r.parou === "fila_vazia" && r.examinadas >= alvos.length && alvos.length >= lote)
    r.parou = "lote";

  for (const c of porCanal.values()) {
    const { error: erroDaSoma } = await admin.rpc(
      "fn_historico_somar_midias" as never,
      {
        p_org: c.organizationId,
        p_session: c.sessionId,
        p_baixadas: c.baixadas,
        p_indisponiveis: c.indisponiveis,
      } as never,
    );
    if (erroDaSoma) {
      logger.warn("[historico-midia] soma das métricas falhou", {
        detail: mensagemDeErro(erroDaSoma),
      });
    }
  }
  return r;
}

// ─── Backfill opt-in ────────────────────────────────────────────────────────

export interface ConfigDoBackfill {
  ligado: boolean;
  janelaDias: number;
}

/** `organizations.settings.historico_midia`, já com a janela limitada ao teto da instalação. */
export function configDoBackfill(
  settings: unknown,
  maximoDias = maximoDoBackfillDoAmbiente(),
): ConfigDoBackfill {
  const bruto =
    settings && typeof settings === "object"
      ? (settings as Record<string, unknown>).historico_midia
      : undefined;
  const cfg = bruto && typeof bruto === "object" ? (bruto as Record<string, unknown>) : {};
  const pedida =
    typeof cfg.janela_dias === "number" && Number.isInteger(cfg.janela_dias)
      ? cfg.janela_dias
      : JANELA_PADRAO_DO_BACKFILL_DIAS;
  return {
    ligado: cfg.backfill === true,
    janelaDias: Math.max(1, Math.min(pedida, maximoDias)),
  };
}

export interface ResultadoDoBackfill {
  organizacoes: number;
  marcadas: number;
}

/**
 * Marca `pendente` um lote do histórico já importado, por organização que ligou o
 * backfill. Só marca quando a fila dela está curta (a drenagem anda no ritmo do
 * lote do cron; marcar tudo de uma vez só encheria a fila e o `metadata`).
 */
export async function prepararBackfillDeMidia(
  admin: SupabaseClient,
  opcoes: { agora?: Date; teto?: number; maximoDias?: number } = {},
): Promise<ResultadoDoBackfill> {
  const agora = opcoes.agora ?? new Date();
  const teto = opcoes.teto ?? TETO_DO_BACKFILL_POR_RODADA;
  const maximo = opcoes.maximoDias ?? maximoDoBackfillDoAmbiente();
  const r: ResultadoDoBackfill = { organizacoes: 0, marcadas: 0 };

  const { data, error } = await admin
    .from("organizations")
    .select("id, status, settings")
    .eq("status", STATUS_OPERANTE)
    .eq("settings->historico_midia->>backfill", "true");
  if (error) throw new Error(`historico_midia_backfill_orgs: ${mensagemDeErro(error)}`);

  for (const org of (data ?? []) as Array<{ id: string; settings: unknown }>) {
    const cfg = configDoBackfill(org.settings, maximo);
    if (!cfg.ligado) continue;
    r.organizacoes += 1;
    const { count, error: erroDaFila } = await admin
      .from("messages")
      .select("id", { count: "exact", head: true })
      .eq("organization_id", org.id)
      .eq("metadata->>media_status", "pendente")
      .eq("metadata->>historico_importado", "true");
    if (erroDaFila) throw new Error(`historico_midia_fila: ${mensagemDeErro(erroDaFila)}`);
    if ((count ?? 0) >= FILA_CURTA) continue;
    const desde = new Date(agora.getTime() - cfg.janelaDias * 86_400_000).toISOString();
    const { data: marcadas, error: erroDaMarca } = await admin.rpc(
      "fn_historico_marcar_midias_pendentes" as never,
      {
        p_org: org.id,
        p_desde: desde,
        p_limite: teto,
      } as never,
    );
    if (erroDaMarca) throw new Error(`historico_midia_marcar: ${mensagemDeErro(erroDaMarca)}`);
    r.marcadas += typeof marcadas === "number" ? marcadas : 0;
  }
  return r;
}
