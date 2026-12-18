---
impacto: nada_mudou
secao: corrigido
titulo: Mensagem que chega durante uma manutenção é reenviada pelo WhatsApp
---

Nas instalações em que o webhook é gravado na própria sessão
(`WAHA_SESSION_WEBHOOK`), o CRM agora pede ao WAHA que tente de novo a entrega
recusada. Antes, o que chegasse com o sistema fora do ar, como durante uma
atualização, podia nunca aparecer na conversa. Sessões já conectadas recebem o
ajuste sozinhas e reiniciam uma vez, sem pedir novo QR.

Com dois números da mesma empresa na mesma conversa, a reação do WhatsApp agora
é ligada à mensagem do número que a recebeu.
