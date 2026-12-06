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
 * ─── Disco e volume ─────────────────────────────────────────────────────────
 *
 * O app NÃO consegue medir o disco livre de quem guarda o arquivo (o `/app/.media` do WAHA
 * e o Storage do Supabase moram em outra máquina ou contêiner), então não existe "parar se
 * o livre cair abaixo de X" aqui — fingir essa guarda seria pior que não tê-la. Os freios
 * são de VOLUME: lote de `HISTORICO_MIDIA_LOTE` downloads por minuto (0 desliga), teto de
 * `HISTORICO_MIDIA_MAX_POR_DIA` pedidos por dia na instalação (padrão 5000 ≈ 1,2 GB/dia no
 * Storage e outro tanto no WAHA, a ~250 KB cada; 0 tira o teto), janela por data no backfill
 * e teto por rodada dele.
 */
import type { SupabaseClient } from "@supabase/supabase-js";

import { MARGEM_PARA_CHAMADA_MS, TETO_DO_DOWNLOAD_MS } from "@/lib/channels/historico/prazo";
import { midiaDoHistoricoLigada } from "@/lib/channels/historico/interruptor";
import { logger } from "@/lib/logger";
import { STATUS_OPERANTE } from "@/lib/organizacao/operante";
import { getWahaClient } from "@/lib/waha/client";
import { bareWaMessageId, chatIdFromWaMessageId } from "@/lib/waha/message-id";

/** Tentativas sem veredito antes de a mídia virar `indisponivel`. */
export const LIMITE_DE_TENTATIVAS_DE_MIDIA = 3;
/**
 * No cron, tempo esgotado NÃO gasta as 3 tentativas: um WAHA lento (disco e CPU
 * apertados, o contexto do incidente de 03/12) faria uma mídia que o WhatsApp ainda
 * guarda virar `indisponivel` para sempre. Tem limite próprio, bem maior, e a reserva
 * de 5 min vale de espera entre as tentativas (20 tempos esgotados ≈ 1h40).
 */
export const LIMITE_DE_TIMEOUTS_NO_CRON = 20;
/** Quanto a execução do cron segura as linhas que reservou. Passado isto, voltam à fila. */
export const RESERVA_DA_MIDIA_SEGUNDOS = 300;
/** Downloads por execução do cron (1 por minuto). Cabe no teto de chamadas da rodada. */
export const LOTE_PADRAO_DE_MIDIAS = 10;
/** Pedidos de mídia do histórico por dia, na instalação inteira (≈ 1,2 GB/dia a 250 KB). */
export const TETO_PADRAO_POR_DIA = 5000;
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
  /** Sem arquivo e sem volta: `erro` do canal ou o limite de tentativas. */
  | "indisponivel"
  /** Tentativa contada (ou não); segue `pendente`. */
  | "pendente"
  /** Outro caminho resolveu a linha (ou a LGPD a apagou) antes: nada foi feito. */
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

type FalhaDoCanal = "tempo" | "mensagem" | "canal";

/**
 * De quem é a falha. `mensagem`: o canal respondeu 4xx e recusou ESTA mídia (404, 410, 422...);
 * `tempo`: o pedido estourou; `canal`: o canal não está em condições (rede, 408, 429, QUALQUER
 * 5xx, erro desconhecido). O 500 do WAHA é genérico: o cliente (`baixarMidiaDaMensagem`) só
 * guarda o status, então nada diz que o erro é da mensagem, e tratá-lo como tal perderia
 * mídias recuperáveis numa falha global transitória. Só `tempo` e `canal` dizem algo sobre
 * o resto da fila.
 */
export function classificarFalhaDoCanal(err: unknown): FalhaDoCanal {
  if (ehTempoEsgotado(err)) return "tempo";
  const status = /^waha_media_(\d{3})/.exec(err instanceof Error ? err.message : "")?.[1];
  if (!status) return "canal";
  const n = Number(status);
  return n === 408 || n === 429 || n >= 500 ? "canal" : "mensagem";
}

/** `rodada`: a página da importação em andamento. `cron`: a drenagem de um lote, sem pressa e sem parar por uma mídia ruim. */
export type ModoDaMidia = "rodada" | "cron";

export interface PedidoDeMidia {
  organizationId: string;
  conversationId: string;
  /** A linha de `messages`. O estado dela NÃO é lido aqui: toda escrita é patch guardado no banco. */
  mensagem: { id: string };
  nomeNoCanal: string;
  chatId: string;
  messageIdNoCanal: string;
  modo?: ModoDaMidia;
}

async function aplicarNaMensagem(
  admin: SupabaseClient,
  organizationId: string,
  id: string,
  de: "pendente" | "solicitada",
  patch: Record<string, unknown>,
  opcoes: { mediaUrl?: string; limparUrl?: boolean } = {},
): Promise<boolean> {
  const { data, error } = await admin.rpc(
    "fn_historico_aplicar_midia" as never,
    {
      p_org: organizationId,
      p_id: id,
      p_de: de,
      p_patch: patch,
      p_media_url: opcoes.mediaUrl ?? null,
      p_limpar_url: opcoes.limparUrl ?? false,
    } as never,
  );
  if (error) throw new Error(`messages_update_midia: ${mensagemDeErro(error)}`);
  return data === true;
}

/** Conta UMA tentativa (ou tempo esgotado) no banco; `indisponivel` ao chegar no limite. */
async function contarNoBanco(
  admin: SupabaseClient,
  organizationId: string,
  id: string,
  chave: "tentativas_midia" | "timeouts_midia",
  limite: number,
): Promise<"pendente" | "indisponivel" | "ja_resolvida"> {
  const { data, error } = await admin.rpc(
    "fn_historico_contar_tentativa" as never,
    {
      p_org: organizationId,
      p_id: id,
      p_chave: chave,
      p_limite: limite,
    } as never,
  );
  if (error) throw new Error(`messages_update_midia: ${mensagemDeErro(error)}`);
  if (data === "indisponivel") return "indisponivel";
  return data === "pendente" ? "pendente" : "ja_resolvida";
}

/**
 * Pede UMA mídia ao canal e aplica o veredito na linha, SEMPRE por patch guardado no banco
 * (`metadata || patch where media_status = 'pendente'`): linha anonimizada, já solicitada ou
 * já guardada durante o download não é regravada, e o pedido de persistência sai no máximo
 * uma vez por mídia, seja quem for que chegue depois.
 *
 * Modo `rodada`: falha de transporte ou da mensagem conta a tentativa e SOBE (a rodada
 * para com o cursor firme); tempo esgotado conta e segue.
 * Modo `cron`: só a falha do CANAL sobe (sem gastar a tentativa de ninguém); a recusa da
 * mensagem conta e a fila segue; o tempo esgotado conta em `timeouts_midia` (limite maior).
 */
export async function resolverUmaMidia(
  admin: SupabaseClient,
  canal: CanalDeMidia,
  pedido: PedidoDeMidia,
): Promise<VereditoDaMidia> {
  const { organizationId, mensagem } = pedido;
  const cron = pedido.modo === "cron";

  let resposta: { url: string | null; erro: boolean };
  try {
    resposta = await canal.baixarMidiaDaMensagem(
      pedido.nomeNoCanal,
      pedido.chatId,
      pedido.messageIdNoCanal,
      { tetoMs: TETO_DO_DOWNLOAD_MS },
    );
  } catch (err) {
    const falha = classificarFalhaDoCanal(err);
    if (cron && falha === "canal") throw err;
    // Limite por mensagem: sem ele, uma mídia que o canal recusa SEMPRE travaria a frente da fila.
    const contagem =
      cron && falha === "tempo"
        ? await contarNoBanco(
            admin,
            organizationId,
            mensagem.id,
            "timeouts_midia",
            LIMITE_DE_TIMEOUTS_NO_CRON,
          )
        : await contarNoBanco(
            admin,
            organizationId,
            mensagem.id,
            "tentativas_midia",
            LIMITE_DE_TENTATIVAS_DE_MIDIA,
          );
    if (contagem !== "pendente") return contagem;
    if (cron || falha === "tempo") return "pendente";
    throw err;
  }

  const { url, erro } = resposta;
  if (!url) {
    // `erro: true` é "indisponível, não tente de novo". Sem URL e sem erro o canal não
    // devolveu o arquivo agora (não é veredito): conta tentativa.
    if (erro) {
      const gravou = await aplicarNaMensagem(admin, organizationId, mensagem.id, "pendente", {
        media_status: "indisponivel",
      });
      return gravou ? "indisponivel" : "ja_resolvida";
    }
    return contarNoBanco(
      admin,
      organizationId,
      mensagem.id,
      "tentativas_midia",
      LIMITE_DE_TENTATIVAS_DE_MIDIA,
    );
  }

  // UMA função no banco marca `solicitada`, grava a URL e emite `media.persist_requested` na
  // mesma transação: não existe `solicitada` sem evento (queda entre os passos), e a chamada
  // repetida (resposta que se perdeu) devolve false sem emitir de novo. O patch preserva
  // `historico_importado`: é ele que impede a derivação paga.
  const { data: pedida, error: erroDoPedido } = await admin.rpc(
    "fn_historico_solicitar_midia" as never,
    { p_org: organizationId, p_id: mensagem.id, p_url: url } as never,
  );
  if (erroDoPedido) throw new Error(`historico_midia_solicitar: ${mensagemDeErro(erroDoPedido)}`);
  if (pedida !== true) return "ja_resolvida";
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

// ─── Orçamento de downloads e freio de disco ────────────────────────────────

/**
 * PONTO DE EXTENSÃO: o freio por espaço livre em disco. NÃO está implementado de propósito: a
 * issue pede "parar se o livre cair abaixo de X", mas o app não vê o disco de quem guarda o
 * arquivo (o `/app/.media` do WAHA e o Storage do Supabase moram noutra máquina), e a decisão
 * de COMO medir (endpoint do WAHA, métrica do host, sinal do provedor de Storage) e de QUAL
 * limite é do dono do produto. Quem implementar devolve `{ livre: false, motivo }` e as duas
 * portas de entrada (a rodada manual e o cron) param antes de gastar uma chamada de download.
 */
export type FreioDeDisco = () => Promise<{ livre: boolean; motivo?: string }>;

/** Hoje nada mede o disco: sempre livre. Trocar aqui (ou passar `freioDeDisco`) quando houver decisão. */
export const semFreioDeDisco: FreioDeDisco = async () => ({ livre: true });

export interface OrcamentoConcedido {
  concedidas: number;
  /** Por que não veio tudo: o teto do dia acabou ou o freio de disco segurou. */
  negadoPor: "teto_diario" | "disco" | null;
}

/**
 * Reserva `quantos` CHAMADAS de download ao WAHA no orçamento do dia (a instalação inteira),
 * ANTES de baixar. É atômico no banco: duas execuções simultâneas não passam do teto. A
 * rodada manual reserva 1 por download; o cron reserva o lote. Teto 0 = sem teto.
 */
export async function reservarOrcamentoDeDownloads(
  admin: SupabaseClient,
  quantos: number,
  opcoes: { limiteDia?: number; freioDeDisco?: FreioDeDisco } = {},
): Promise<OrcamentoConcedido> {
  if (quantos < 1) return { concedidas: 0, negadoPor: null };
  const freio = await (opcoes.freioDeDisco ?? semFreioDeDisco)();
  if (!freio.livre) return { concedidas: 0, negadoPor: "disco" };
  const { data, error } = await admin.rpc(
    "fn_historico_orcamento_reservar" as never,
    {
      p_quantos: quantos,
      p_teto: opcoes.limiteDia ?? tetoPorDiaDoAmbiente(),
    } as never,
  );
  if (error) throw new Error(`historico_midia_orcamento: ${mensagemDeErro(error)}`);
  const concedidas = typeof data === "number" ? data : 0;
  return { concedidas, negadoPor: concedidas < 1 ? "teto_diario" : null };
}

/** Devolve ao orçamento o que foi reservado e não chegou a ser baixado. */
export async function devolverOrcamentoDeDownloads(
  admin: SupabaseClient,
  quantos: number,
): Promise<void> {
  if (quantos < 1) return;
  const { error } = await admin.rpc(
    "fn_historico_orcamento_devolver" as never,
    {
      p_quantos: quantos,
    } as never,
  );
  if (error) {
    logger.warn("[historico-midia] devolução do orçamento falhou", {
      detail: mensagemDeErro(error),
    });
  }
}

/** Soma as mídias resolvidas ao canal (métricas da tela de conexões). Falha aqui não derruba ninguém. */
export async function somarMetricasDoCanal(
  admin: SupabaseClient,
  organizationId: string,
  sessionId: string,
  baixadas: number,
  indisponiveis: number,
): Promise<void> {
  if (baixadas < 1 && indisponiveis < 1) return;
  const { error } = await admin.rpc(
    "fn_historico_somar_midias" as never,
    {
      p_org: organizationId,
      p_session: sessionId,
      p_baixadas: baixadas,
      p_indisponiveis: indisponiveis,
    } as never,
  );
  if (error) {
    logger.warn("[historico-midia] soma das métricas falhou", { detail: mensagemDeErro(error) });
  }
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

/**
 * `HISTORICO_MIDIA_MAX_POR_DIA`: CHAMADAS de download ao WAHA por dia (dia em UTC), na
 * instalação inteira, somando a rodada manual e o cron. Vazio/inválido = 5000 (≈ 1,2 GB/dia no
 * Storage e outro tanto no `/app/.media` do WAHA, a ~250 KB); `0` tira o teto de propósito.
 */
export function tetoPorDiaDoAmbiente(valor = process.env.HISTORICO_MIDIA_MAX_POR_DIA): number {
  if (valor === undefined || valor.trim() === "") return TETO_PADRAO_POR_DIA;
  const n = Number(valor);
  if (!Number.isInteger(n) || n < 0) return TETO_PADRAO_POR_DIA;
  return Math.min(n, 1_000_000);
}

export interface ResultadoDaDrenagem {
  /** Linhas reservadas e examinadas nesta execução. */
  examinadas: number;
  baixadas: number;
  indisponiveis: number;
  pendentes: number;
  ja_resolvidas: number;
  chamadas: number;
  /** Chamadas de download reservadas no orçamento do dia por esta execução. */
  orcamento_concedido: number;
  parou:
    | "fila_vazia"
    | "lote"
    | "prazo"
    | "erro_do_canal"
    | "desligada"
    | "sem_canal"
    | "teto_diario"
    | "disco"
    | "desligada_pela_instalacao";
}

export interface OpcoesDaDrenagem {
  lote?: number;
  /** Teto de chamadas de download por dia da instalação; 0 = sem teto. Ausente = `HISTORICO_MIDIA_MAX_POR_DIA`. */
  limiteDia?: number;
  /** Ponto de extensão do freio por espaço livre (ver `FreioDeDisco`). Ausente = `semFreioDeDisco`. */
  freioDeDisco?: FreioDeDisco;
  /** Epoch ms: passado `prazo - MARGEM_PARA_CHAMADA_MS` não começa outra chamada ao canal. */
  prazo?: number;
  relogio?: () => number;
  /** Ausente = o canal da instalação; `null` = sem canal configurado (a drenagem espera). */
  canal?: CanalDeMidia | null;
}

/** Uma linha reservada: a mensagem, o nome da sessão no canal e o contato (já filtrado por organização no banco). */
interface MidiaReservada {
  id: string;
  organization_id: string;
  conversation_id: string;
  channel_session_id: string;
  contact_id: string | null;
  external_id: string;
  direction: string;
  metadata: Record<string, unknown> | null;
  waha_session_name: string;
  phone_number: string | null;
  source_metadata: Record<string, unknown> | null;
}

const VAZIA: ResultadoDaDrenagem = {
  examinadas: 0,
  baixadas: 0,
  indisponiveis: 0,
  pendentes: 0,
  ja_resolvidas: 0,
  chamadas: 0,
  orcamento_concedido: 0,
  parou: "fila_vazia",
};

/**
 * Drena as mídias `pendente` do histórico, uma execução do cron: no máximo `lote` downloads.
 *
 * As linhas vêm de `fn_historico_reservar_midias`, que filtra NO BANCO canal `WORKING` e
 * empresa `active`, entrega uma mídia de cada canal por vez (um canal parado ou uma empresa
 * com backfill enorme não deixa as outras sem baixar) e as RESERVA por 5 min com
 * `for update skip locked` (duas execuções do cron não baixam a mesma mídia).
 *
 * Para na primeira falha do CANAL (WAHA fora do ar, 429, 502...), sem gastar a tentativa de
 * ninguém; a recusa de UMA mídia (404, 500) conta a tentativa dela e a fila segue. Antes de
 * reservar confere o teto diário. Nunca lança por falha do canal; erro do banco sobe.
 */
export async function drenarMidiasPendentes(
  admin: SupabaseClient,
  opcoes: OpcoesDaDrenagem,
): Promise<ResultadoDaDrenagem> {
  let lote = opcoes.lote ?? loteDeMidiasDoAmbiente();
  if (lote <= 0) return { ...VAZIA, parou: "desligada" };
  // O interruptor da INSTALAÇÃO (freio manual de disco), lido do banco a cada execução: desligado,
  // nem o orçamento, nem a leitura das linhas, nem o canal são tocados.
  if (!(await midiaDoHistoricoLigada(admin)))
    return { ...VAZIA, parou: "desligada_pela_instalacao" };
  // Sem canal configurado não há de onde baixar: a marca fica e a drenagem espera.
  const canal = opcoes.canal === undefined ? getWahaClient() : opcoes.canal;
  if (!canal) return { ...VAZIA, parou: "sem_canal" };
  const relogio = opcoes.relogio ?? Date.now;
  const semTempo = () =>
    opcoes.prazo !== undefined && opcoes.prazo - relogio() < MARGEM_PARA_CHAMADA_MS;
  const r: ResultadoDaDrenagem = { ...VAZIA };

  // O orçamento é reservado ANTES de ler as linhas e do primeiro download, atomicamente no banco;
  // o que não for usado volta no fim.
  const orcamento = await reservarOrcamentoDeDownloads(admin, lote, {
    limiteDia: opcoes.limiteDia,
    freioDeDisco: opcoes.freioDeDisco,
  });
  r.orcamento_concedido = orcamento.concedidas;
  if (orcamento.concedidas < 1) return { ...r, parou: orcamento.negadoPor ?? "teto_diario" };
  lote = Math.min(lote, orcamento.concedidas);
  try {
    return await drenarComOrcamento(admin, canal, lote, r, semTempo);
  } finally {
    await devolverOrcamentoDeDownloads(admin, orcamento.concedidas - r.chamadas);
  }
}

async function drenarComOrcamento(
  admin: SupabaseClient,
  canal: CanalDeMidia,
  lote: number,
  r: ResultadoDaDrenagem,
  semTempo: () => boolean,
): Promise<ResultadoDaDrenagem> {
  const { data, error } = await admin.rpc(
    "fn_historico_reservar_midias" as never,
    {
      p_lote: lote,
      p_reserva_segundos: RESERVA_DA_MIDIA_SEGUNDOS,
    } as never,
  );
  if (error) throw new Error(`historico_midia_reserva: ${mensagemDeErro(error)}`);
  const reservadas = (data ?? []) as MidiaReservada[];
  if (reservadas.length === 0) return r;

  const porCanal = new Map<
    string,
    { organizationId: string; sessionId: string; baixadas: number; indisponiveis: number }
  >();
  const somar = (l: MidiaReservada, campo: "baixadas" | "indisponiveis") => {
    const chave = `${l.organization_id}:${l.channel_session_id}`;
    const atual = porCanal.get(chave) ?? {
      organizationId: l.organization_id,
      sessionId: l.channel_session_id,
      baixadas: 0,
      indisponiveis: 0,
    };
    atual[campo] += 1;
    porCanal.set(chave, atual);
  };

  r.parou = reservadas.length >= lote ? "lote" : "fila_vazia";
  for (const l of reservadas) {
    if (semTempo()) {
      // O que sobrou fica reservado até a reserva vencer; depois volta à fila sozinho.
      r.parou = "prazo";
      break;
    }
    r.examinadas += 1;
    const ids = idsNoCanalDaLinha(l, {
      phone_number: l.phone_number,
      source_metadata: l.source_metadata,
    });
    if (!ids) {
      // Sem chat não há como pedir o arquivo, hoje nem depois: não fica na frente da fila.
      const gravou = await aplicarNaMensagem(admin, l.organization_id, l.id, "pendente", {
        media_status: "indisponivel",
      });
      if (gravou) {
        r.indisponiveis += 1;
        somar(l, "indisponiveis");
      } else r.ja_resolvidas += 1;
      continue;
    }
    r.chamadas += 1;
    try {
      const v = await resolverUmaMidia(admin, canal, {
        organizationId: l.organization_id,
        conversationId: l.conversation_id,
        mensagem: { id: l.id },
        nomeNoCanal: l.waha_session_name,
        chatId: ids.chatId,
        messageIdNoCanal: ids.messageId,
        modo: "cron",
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

  for (const c of porCanal.values()) {
    await somarMetricasDoCanal(admin, c.organizationId, c.sessionId, c.baixadas, c.indisponiveis);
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
  /** O interruptor da instalação está desligado: nada foi lido nem marcado. */
  desligada?: boolean;
  organizacoes: number;
  marcadas: number;
  /** Organizações cujo backfill falhou nesta execução: o erro de uma não impede as outras. */
  erros: Array<{ organizationId: string; erro: string }>;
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
  const r: ResultadoDoBackfill = { organizacoes: 0, marcadas: 0, erros: [] };
  // Marcar backfill só enche a fila que a drenagem não vai esvaziar: o interruptor vale para os dois.
  if (!(await midiaDoHistoricoLigada(admin))) return { ...r, desligada: true };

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
    try {
      r.marcadas += await marcarBackfillDaOrganizacao(admin, org.id, cfg.janelaDias, agora, teto);
    } catch (err) {
      // Erro isolado por organização: a vizinha ainda marca, e a drenagem nem depende disto.
      r.erros.push({ organizationId: org.id, erro: mensagemDeErro(err) });
      logger.warn("[historico-midia] backfill falhou", {
        organizationId: org.id,
        detail: mensagemDeErro(err),
      });
    }
  }
  return r;
}

async function marcarBackfillDaOrganizacao(
  admin: SupabaseClient,
  organizationId: string,
  janelaDias: number,
  agora: Date,
  teto: number,
): Promise<number> {
  const { count, error: erroDaFila } = await admin
    .from("messages")
    .select("id", { count: "exact", head: true })
    .eq("organization_id", organizationId)
    .eq("metadata->>media_status", "pendente")
    .eq("metadata->>historico_importado", "true");
  if (erroDaFila) throw new Error(`historico_midia_fila: ${mensagemDeErro(erroDaFila)}`);
  if ((count ?? 0) >= FILA_CURTA) return 0;
  const desde = new Date(agora.getTime() - janelaDias * 86_400_000).toISOString();
  const { data: marcadas, error: erroDaMarca } = await admin.rpc(
    "fn_historico_marcar_midias_pendentes" as never,
    { p_org: organizationId, p_desde: desde, p_limite: teto } as never,
  );
  if (erroDaMarca) throw new Error(`historico_midia_marcar: ${mensagemDeErro(erroDaMarca)}`);
  return typeof marcadas === "number" ? marcadas : 0;
}
