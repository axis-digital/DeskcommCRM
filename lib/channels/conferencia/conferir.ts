/**
 * CONFERÊNCIA: o que o WAHA tem e o CRM não.
 *
 * O webhook é o caminho ao vivo. Quando ele se perde (app fora além das
 * retentativas, deploy, entrega que o WAHA não fez), esta varredura acha a
 * mensagem e a entrega pela MESMA porta do webhook — nada de INSERT próprio.
 */
import { chatIdFromWaMessageId } from "@/lib/waha/message-id";
import { ehEnderecavel, ehReacao, parseChatId, type WahaPayload } from "@/lib/waha/ingest";

/** Acima disto a mensagem entra no CRM sem o agente responder. */
export const PRAZO_DO_AGENTE_MS = 10 * 60_000;
/** Mais nova que isto ainda pode estar chegando pelo webhook. */
export const IDADE_MINIMA_MS = 30_000;
const PAGINA = 200;
const TETO_DE_PAGINAS = 50;
const MEMORIA_MS = 25 * 3_600_000;

export interface DepsDaConferencia {
  listar(p: { desde: number; ate: number; limit: number; offset: number }): Promise<unknown[]>;
  /** A mensagem inteira, com a mídia baixada. */
  obter(chatId: string, messageId: string): Promise<unknown>;
  /** `external_id` das mensagens da conexão com `sent_at` a partir de `desde` (epoch s). */
  idsGravados(desde: number): Promise<string[]>;
  gruposLigados(): Promise<Set<string>>;
  processar(
    payload: WahaPayload,
    atrasada: boolean,
  ): Promise<"processado" | "tentar_de_novo" | "desistiu">;
}

export interface ResultadoDaConferencia {
  lidas: number;
  recuperadas: number;
  falhas: number;
}

/**
 * Ids já entregues à ingestão. O que ela decide IGNORAR (número interno, aparelho
 * ignorado) nunca vira linha em `messages` e voltaria a cada minuto, repetindo
 * o aviso de ignorada. Vive no processo: reiniciar custa uma tentativa a mais.
 */
export function memoriaDeTentativas() {
  const vistos = new Map<string, number>();
  return {
    tem: (id: string, agora: number) => (vistos.get(id) ?? 0) > agora,
    guardar(id: string, agora: number) {
      for (const [k, ate] of vistos) {
        if (ate > agora) break; // inserção em ordem: o primeiro vivo encerra a limpeza
        vistos.delete(k);
      }
      vistos.set(id, agora + MEMORIA_MS);
    },
  };
}

interface Candidata {
  payload: WahaPayload & { id: string };
  chatId: string;
  momento: number;
}

function candidata(bruta: unknown, agora: number, grupos: Set<string>): Candidata | null {
  const p = bruta as (WahaPayload & Record<string, unknown>) | null;
  if (!p?.id || typeof p.timestamp !== "number" || ehReacao(p)) return null;
  const momento = p.timestamp * 1000;
  if (agora - momento < IDADE_MINIMA_MS) return null;
  if (!p.body && !p.hasMedia && !p.location && !p.vCards) return null;
  const chatId = (p.fromMe ? p.to : p.from) ?? chatIdFromWaMessageId(p.id) ?? "";
  if (chatId.endsWith("@g.us")) {
    if (!grupos.has(chatId)) return null;
  } else if (!ehEnderecavel(parseChatId(chatId))) return null;
  return { payload: p as Candidata["payload"], chatId, momento };
}

/**
 * O código único da mensagem, sem o chat. A recebida é gravada com o id inteiro e
 * o envio com a cauda, e o mesmo chat aparece como `@c.us`, `@s.whatsapp.net` ou
 * `@lid`: comparar o id inteiro duplicaria mensagem.
 */
const codigo = (id: string): string => id.split("_")[2] ?? id;
/** Folga na leitura do CRM: o `sent_at` de um envio nosso é o relógio do CRM. */
const FOLGA_S = 3600;

export async function conferirSessao(
  deps: DepsDaConferencia,
  opcoes: { janelaMs: number; agora: number; memoria: ReturnType<typeof memoriaDeTentativas> },
): Promise<ResultadoDaConferencia> {
  const { janelaMs, agora, memoria } = opcoes;
  const desde = Math.floor((agora - janelaMs) / 1000);
  const ate = Math.floor(agora / 1000);
  const grupos = await deps.gruposLigados();
  const resultado: ResultadoDaConferencia = { lidas: 0, recuperadas: 0, falhas: 0 };
  const faltando: Candidata[] = [];
  const gravadas = new Set((await deps.idsGravados(desde - FOLGA_S)).map(codigo));

  for (let pagina = 0; pagina < TETO_DE_PAGINAS; pagina++) {
    const lote = await deps.listar({ desde, ate, limit: PAGINA, offset: pagina * PAGINA });
    resultado.lidas += lote.length;
    const candidatas = lote
      .map((m) => candidata(m, agora, grupos))
      .filter((c): c is Candidata => c !== null && !memoria.tem(c.payload.id, agora));
    faltando.push(...candidatas.filter((c) => !gravadas.has(codigo(c.payload.id))));
    if (lote.length < PAGINA) break;
  }

  faltando.sort((a, b) => a.momento - b.momento);
  for (const c of faltando) {
    try {
      const inteira = (await deps.obter(c.chatId, c.payload.id)) as WahaPayload | null;
      const desfecho = await deps.processar(
        inteira ?? c.payload,
        agora - c.momento > PRAZO_DO_AGENTE_MS,
      );
      if (desfecho === "tentar_de_novo") {
        resultado.falhas += 1;
        continue;
      }
      memoria.guardar(c.payload.id, agora);
      if (desfecho === "processado") resultado.recuperadas += 1;
      else resultado.falhas += 1;
    } catch {
      resultado.falhas += 1;
    }
  }
  return resultado;
}
