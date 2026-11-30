import { semAssinatura } from "@/lib/messaging/assinatura";
import type { Message } from "@/lib/types/messaging";

/**
 * Quanto tempo uma linha do CRM "em voo" continua explicando um eco.
 *
 * O eco do WhatsApp chega segundos depois do envio. Uma linha `queued` parada
 * há horas (canal sem conexão, esperando a fila) não é um envio acontecendo
 * agora, e não pode esconder uma mensagem de verdade digitada no celular que
 * por acaso tenha o mesmo texto.
 */
const JANELA_DO_ECO_MS = 2 * 60_000;

const STATUS_EM_VOO: ReadonlySet<string> = new Set(["queued", "sending"]);

const texto = (m: Message): string => (m.body ?? "").trim();

/**
 * O que o eco diz, sem a linha de assinatura. Com a assinatura ligada, o canal
 * devolve o que SAIU (`*Nome*\ntexto`) e `messages.body` do envio guarda só
 * `texto` — comparar cru deixaria o eco passar como "mensagem diferente".
 */
const textoDoEco = (m: Message): string => semAssinatura(texto(m)).trim();

const instante = (m: Message): number => {
  const t = Date.parse(m.created_at);
  return Number.isNaN(t) ? 0 : t;
};

/** Saída que o CRM mandou (composer, IA, regra, integração) e que ainda não terminou. */
function ehEnvioNossoEmVoo(m: Message): boolean {
  if (m.direction !== "outbound" || m.sent_via === "external_device") return false;
  if (m.metadata?._optimistic === true) return true;
  // O id do canal ainda não foi carimbado: é o intervalo em que a ingestão não
  // consegue ligar o eco a esta linha (`ehEcoDeEnvioNosso`, na ingestão do canal).
  return m.external_id == null && STATUS_EM_VOO.has(m.status);
}

const ehSaidaDoCelular = (m: Message): boolean =>
  m.direction === "outbound" && m.sent_via === "external_device";

/**
 * Tira do fio a cópia "Celular" que é, na verdade, o eco do envio do CRM.
 *
 * Por que isto é regra de TELA: a ingestão grava o eco como `external_device`
 * de propósito — na dúvida ela guarda, porque perder a mensagem que o dono
 * digitou no celular é pior que mostrá-la duas vezes (#108) — e o handler de
 * envio apaga o eco quando o canal responde
 * (`removerEcoDoProprioEnvio`, `app/api/v1/messages/_handler.ts`). O que sobra é
 * o intervalo entre as duas coisas, em que o Realtime já pôs a cópia na tela.
 *
 * O que esta função NÃO faz: apagar nada, nem decidir sobre pausa da IA. Ela só
 * deixa de desenhar uma saída `external_device` quando existe um envio NOSSO em
 * voo do mesmo tipo e do mesmo texto, perto no tempo — e cada envio em voo
 * explica no máximo UM eco. Terminado o envio, a condição some e a linha, se
 * ainda existir (era mensagem de verdade do aparelho), aparece sozinha.
 *
 * Devolve a MESMA lista quando nada sai, para o `useMemo` do fio não invalidar
 * tudo que depende dela a cada evento.
 */
export function semEcoDoProprioEnvio(messages: readonly Message[]): Message[] {
  const emVoo = messages.filter(ehEnvioNossoEmVoo);
  if (emVoo.length === 0) return messages as Message[];

  const disponiveis = [...emVoo];
  const escondidas = new Set<string>();

  for (const m of messages) {
    if (!ehSaidaDoCelular(m)) continue;
    const i = disponiveis.findIndex(
      (envio) =>
        envio.type === m.type &&
        (texto(envio) === texto(m) || texto(envio) === textoDoEco(m)) &&
        Math.abs(instante(envio) - instante(m)) <= JANELA_DO_ECO_MS,
    );
    if (i === -1) continue;
    disponiveis.splice(i, 1);
    escondidas.add(m.id);
  }

  if (escondidas.size === 0) return messages as Message[];
  return messages.filter((m) => !escondidas.has(m.id));
}
