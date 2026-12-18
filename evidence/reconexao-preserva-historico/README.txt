Reconexão com histórico — evidência de QA

PASS em 05/12/2026: 1 teste Playwright, 14,7 segundos, build de produção.
Spec: tests/e2e/reconexao-preserva-historico.spec.ts (incluída no CI, parte 3).
Ambiente descartável: Supabase API55721/DB55722, Redis HTTP55780, app5371.

Fluxo executado pela tela:
1. Excluir canal com conversa/mensagem, roteador/agente, ritmo e grupo.
2. Criar conexão nova com histórico ligado antes do QR.
3. Bloquear polling, entregar webhook HMAC e reprocessar mensagem pendente pelo cron.
4. Conferir os mesmos IDs de conversa/mensagem e histórico junto da nova mensagem.
5. Excluir novamente e restaurar o canal anterior, com store/grupos antes do start.

As quatro imagens mostram criação, recuperação, inbox e restauração explícita.
reconexao-validada.json registra IDs sintéticos e configuração aplicada.
proveniencia.json identifica fontes e hashes medidos nesta execução.

O navegador, aplicativo e banco são reais. O receptor HTTP controlado simula
a identidade WhatsApp. Não houve leitura física do QR, pareamento com celular
nem envio/recebimento na rede WhatsApp. O contrato de criação/leitura/start/config
também foi medido na imagem real devlikeapro/waha:latest-2026.7.2, sem aparelho
pareado: waha-real-contract.json.

Reprodução em ambiente local: pnpm e2e:env, pnpm e2e:build e
pnpm playwright test tests/e2e/reconexao-preserva-historico.spec.ts --workers=1.
Requer Supabase/Redis locais e WAHA_API_BASE_URL local livre para o receptor.
A bancada desta sessão usa /tmp/deskcomm-whatsapp-qa/launch.py, que injeta
somente configuração sintética; não imprimir arquivos de ambiente.
