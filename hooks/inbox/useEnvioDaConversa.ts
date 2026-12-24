"use client";

import { useAuth } from "@/hooks/auth/AuthProvider";
import { useT } from "@/hooks/i18n/useT";
import type { ConversationWithContact } from "@/hooks/inbox/useConversationsRealtime";
import { useAgoraDaTela } from "@/hooks/system/useAgoraDaTela";
import { travasDoComposer } from "@/lib/inbox/travas-do-composer";

/**
 * POR QUE O COMPOSER NÃO PODE ENVIAR AGORA, para quem monta o composer FORA do
 * `InboxLayout` — hoje o dossiê do funil (`ConversaEmbutida`).
 *
 * Fork Axis. A regra em si mora em `lib/inbox/travas-do-composer.ts` (upstream):
 * a Inbox e o chat flutuante chamam essa função, e este hook chama a MESMA, só
 * acrescentando o que um hook sabe e a função pura não — o relógio da janela
 * (que vence com a tela aberta) e o usuário logado. Uma cópia da regra aqui é o
 * que o próprio `travasDoComposer` proíbe: a correção entra numa tela e o dossiê
 * deixa sair o que a Inbox barra.
 *
 * O dossiê não aplica a trava "assumir antes de responder" nem sabe se a pessoa
 * participa do atendimento; por isso `bloquearAteAssumir` fica indefinido (trava
 * desligada) e esses dois campos das travas não são devolvidos.
 */
export function useEnvioDaConversa(conversa: ConversationWithContact | null) {
  const t = useT();
  // `useAuth` e não `useUser`: é a leitura que o `InboxLayout` sempre fez, e os
  // testes da Inbox mockam esta.
  const { user } = useAuth();
  // O mesmo relógio da Inbox (#6512): anda a cada 30 s, e a janela que vence com
  // a tela aberta fecha o envio sem recarregar.
  const agora = useAgoraDaTela();

  const somenteLeitura = user.support?.access_mode === "support_readonly";
  const travas = travasDoComposer(conversa, {
    agora,
    t,
    usuarioId: user.id ?? null,
    suporteSomenteLeitura: somenteLeitura,
    bloquearAteAssumir: undefined,
    participaDoAtendimento: false,
  });

  return {
    motivoDaJanela: travas.janelaFechada,
    blockedReason: travas.blockedReason,
    fechada: travas.disabled,
    somenteLeitura,
  };
}
