# Reconectar o mesmo número com histórico e configurações

Destino: **núcleo**. A identidade permanente do atendimento atende qualquer organização;
não depende de extensão. A correção está na worktree `fix/whatsapp-persistencia-reconexao`,
base `f07718bd4d` (avançada por fast-forward para `56fbf8a4c0` em 2026-12-07), isolada do trabalho original. Não foi aplicada em produção.

## Aceite medido

Excluir pela Central arquiva o canal; conectar o mesmo número na mesma organização
recupera a linha original antes de ingerir mensagens. Conversas e mensagens mantêm seus
IDs, junto de agente, roteador, ritmo, grupos e opções anteriores. A opção explícita
de guardar histórico é aplicada antes do QR; omiti-la preserva a política herdada.

Webhook, replay e importação resolvem a mesma identidade transacionalmente. Conflitos,
troca de aparelho por outro número, alias inválido e transporte substituído são recusados
sem criar atendimento paralelo. Reconexão forçada renova a geração antes do logout.
O pareamento grava intenção, espera e cursor no banco: reiniciar o aplicativo não perde
o trabalho. Arquivamento e escrita concorrentes são coordenados por locks no banco.

## RED e GREEN

- Identidade do evento: os casos de nome técnico substituído e geração anterior falharam
  antes da guarda e passaram depois (`lib/waha/identidade-da-sessao.test.ts`).
- Reconexão forçada: o caso da geração falhou com 1 falha/51 passes antes da correção;
  depois, 64 testes dos dois arquivos passaram. Registros locais:
  `/tmp/deskcomm-whatsapp-force-red.log` e `/tmp/deskcomm-whatsapp-force-green.log`.
- A suíte de banco exercita isolamento, privilégios, adoção com histórico existente,
  concorrência, aliases, troca de número, fila e reaplicação do baseline sobre dados.
  Resultado final: **55 testes, 6 arquivos**, inclusive instalação e atualização.
- Cobertura dos novos helpers de identidade/fila: **94,11% statements, 91,81% branches,
  100% functions, 96,66% lines** (`/tmp/deskcomm-whatsapp-coverage-delivery.log`).

Os registros RED/GREEN são arquivos de execução desta sessão; não existem commits TDD
intermediários. O trabalho herdado foi preservado, sem produzir commits artificiais.

O replay de uma lápide também foi reproduzido em RED no helper (1 falha/24 passes) e
no navegador (arquivo permanecia em `error`). Depois da correção, o helper e o fluxo
com cron passaram; a mensagem pendente aparece na mesma conversa. Registros locais:
`/tmp/deskcomm-whatsapp-alias-replay-red.log`,
`/tmp/deskcomm-whatsapp-alias-replay-green.log`,
`/tmp/deskcomm-whatsapp-qa-alias-replay-red.log` e
`/tmp/deskcomm-whatsapp-qa-alias-replay-green.log`.

## Verificação geral

A suíte integral terminou com 4.425 arquivos aprovados, 2 ignorados e 5 arquivos
com 6 falhas (51.998 testes aprovados). As falhas eram dublês antigos sem a nova RPC
de identidade, requests sem `nextUrl` e uma cerca que incluía o schema gerado como
acesso de runtime. Corrigidos os cinco arquivos, a reexecução conjunta passou:
**22 testes em 5 arquivos**. Não foi feita outra execução integral após esses ajustes.

Os arquivos afetados rodaram em conjunto: **396 testes em 22 arquivos aprovados**;
a listagem com sessão, suspensão e token passou em **105 testes em 4 arquivos**.
Typecheck e build de produção passaram. ESLint dos arquivos alterados passou sem
erros/avisos; a execução geral anterior teve 0 erros e 901 avisos fora dessa seleção.
Os gates de canal/papel, fragmento de release e teste shell do gerador E2E passaram.
Logs locais: `/tmp/deskcomm-whatsapp-unit-final.log`,
`/tmp/deskcomm-whatsapp-full-failures-confirmed-green.log`,
`/tmp/deskcomm-whatsapp-affected-final.log` e `/tmp/deskcomm-whatsapp-listagem-final.log`.

## Reprodução

```bash
pnpm vitest run lib/waha/identidade-da-sessao.test.ts lib/waha/desfecho-identidade.test.ts lib/channels/historico/pareamento.test.ts lib/channels/criacao-e-restauracao-na-rota.test.ts
CONFERENCIA_KIT_RELEASE=v1.63.0 pnpm test:db tests/invariants/identidade-do-numero-reconectado.test.ts tests/invariants/historico-do-pareamento-duravel.test.ts tests/invariants/importacao-de-historico-wa-nao-dispara-efeitos.test.ts tests/invariants/hardening-definer-varredura.test.ts tests/invariants/importacoes-de-historico-rls.test.ts tests/invariants/historico-importado-nao-dispara.test.ts
pnpm e2e:env
pnpm e2e:build
pnpm playwright test tests/e2e/reconexao-preserva-historico.spec.ts --workers=1
```

O invariante reaplica o baseline completo sobre os dados criados. Migrations 9913–9915
também estão no baseline; funções ficam antes da varredura de privilégios e fora da
janela LGPD. Os tipos foram gerados pelo Supabase CLI 2.122.0 a partir do banco aplicado,
incluindo o módulo opcional de ouvidoria, para preservar tabelas já tipadas.

## Prova visual e limites

**PASS em 05/12/2026, 14,7 s**, app de produção, navegador e Supabase reais.
[Evidências](../../evidence/reconexao-preserva-historico/README.txt): quatro screenshots
e recibo com os mesmos IDs antes/depois: `evidence/reconexao-preserva-historico/01-canal-com-historico.png` (canal com histórico), `evidence/reconexao-preserva-historico/02-mesmo-numero-recuperado.png` (mesmo número recuperado), `evidence/reconexao-preserva-historico/03-historico-e-nova-mensagem-juntos.png` (histórico e nova mensagem juntos) e `evidence/reconexao-preserva-historico/04-restauracao-explicita-configuracoes.png` (restauração explícita). O polling é bloqueado durante a primeira
mensagem, provando recuperação pelo webhook sem depender da tela.

A identidade do aparelho é simulada pelo receptor HTTP com estado. O contrato de
configuração/start foi confirmado também com WAHA real, sem aparelho pareado. Esta
prova não confirma pareamento físico nem entrega pela rede WhatsApp. Não há chamada
de agente de IA nesta jornada. Duplicatas históricas já existentes não são mescladas.

## Living System Checklist

| Pergunta                    | Artefato concreto                                                                                           |
| --------------------------- | ----------------------------------------------------------------------------------------------------------- |
| Entrada e consumidor        | Central → webhook/replay → `fn_confirmar_identidade_canal` → ingestão/inbox; cron → importação → inbox      |
| Continuidade e visibilidade | Conversa original preserva contexto; Central mostra recuperação, conflito e estado da importação            |
| Registro                    | `channel.reactivated` e `channel.historico_import_started` em audit; desfecho do webhook no arquivo durável |
| Próximo passo e porta       | Central de Conexões existente: restaurar número anterior, tentar novamente ou cancelar importação           |
| Configuração                | Política antes do QR, configurações herdadas, confirmação de store/grupos antes de aceitar eventos          |
| Laço de retorno             | Falha mantém configuração pendente e evento elegível a retry/replay; cursor/espera retomam no cron          |
| Mapa                        | `docs/architecture/reconexao-do-numero.architecture.json`, com arestas de confirmação e retomada            |

Hash das fontes e evidências: `evidence/reconexao-preserva-historico/proveniencia.json`.

## Integração com a main (2026-12-07)

A branch não tinha commits próprios: o WIP foi guardado, a branch avançou por fast-forward
de `f07718bd4d` para `56fbf8a4c0` (PRs #91, #92 e #93) e o WIP voltou sem conflito. Só
`supabase/baseline.sql` e `.github/workflows/e2e.yml` mudaram dos dois lados, e os dois
mesclaram sozinhos. Nenhum arquivo de Conexões mudou na `main` nesse intervalo.

Depois da integração:

- `pnpm test:db` com os 6 invariantes listados acima: verde.
- 24 arquivos unitários afetados: 402 testes aprovados.
- **Suíte integral `pnpm test:unit`: 4.431 arquivos aprovados, 2 ignorados; 52.017 testes, exit 0.**
- Typecheck, `lint:channels`, `lint:role-rank`, `release:conferir` e ESLint dos arquivos alterados: exit 0.
- Migrations 9913–9915 sem colisão: a upstream está em 9666 e nenhum PR aberto dela as reserva.

O e2e não foi repetido localmente depois da integração; ele roda na parte 3 do CI.

