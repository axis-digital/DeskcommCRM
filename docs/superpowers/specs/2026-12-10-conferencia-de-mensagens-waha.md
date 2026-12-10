# Conferência automática de mensagens do wa-ha

Aprovado pelo dono em 2026-12-10. Vai para `docs/superpowers/specs/` na branch da feature.
Destino: núcleo. Sem migration prevista.

## Problema
O webhook é o único caminho ao vivo. Se o app está fora (deploy, reinício) além dos
retries, ou o WAHA não entrega, a mensagem nunca chega ao CRM. A recuperação de queda
(`lib/channels/historico/quedas.ts`) só age quando a sessão sai de `WORKING`.

## Desenho
- Módulo `lib/channels/conferencia/` + rota `app/api/v1/cron/conferir-mensagens`.
- `docker/scheduler/entrypoint.sh`: a cada 1 min (janela de 15 min) e a cada 1 h (24 h).
- Por conexão WAHA `WORKING` de organização operante:
  1. `GET /api/{s}/chats/all/messages` com `filter.timestamp.gte/lte`, `limit/offset`,
     `downloadMedia=false` (método novo no `WahaClient`).
  2. Descarta: status/canais, reações, mensagem com menos de 30 s (webhook em voo).
  3. Lê os `external_id` da conexão na janela (filtrando `organization_id`) e compara
     só o código único (3º segmento): o formato do chat varia entre `@c.us` e `@lid`.
  4. Só para o que falta: busca a mensagem com `downloadMedia=true` (senão a mídia se
     perde) e entrega a `dispatchWahaEvent` como evento `message.any`.
- Mesmo pipeline do webhook: dedup por 23505, fila por conversa, grupos só os ligados.
- Mensagem com mais de 10 min: entra no CRM, mas sem despacho do agente de IA.
  Opt-out continua valendo.
- Audit só quando recuperou algo; log com contagem; erro de uma conexão não para as outras.

## Riscos a fechar com teste antes de implementar
1. Mensagem antiga não pode regredir `last_message_at`/prévia nem pausar o agente
   (`handleOutboundFromUserPhone`, "comandos pelo celular": mesma regra dos 10 min).
2. Conversa apagada ou contato anonimizado (LGPD) não pode ressuscitar.
3. Consumidores de `message.received` no `event_log` (automações, follow-up): conferir
   se algum responde ao cliente; se sim, aplicar a regra dos 10 min também.
4. Várias réplicas ou execução sobreposta: o unique de `messages` já segura.

## Aceite
- Mensagem gravada só no WAHA aparece no CRM em até ~1 min, com mídia.
- Rodar duas vezes não duplica nada.
- Atraso > 10 min não gera resposta do agente.
- Dois tenants: nenhuma mensagem cruza.
