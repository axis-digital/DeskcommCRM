# Evidência TDD — CRM → Atendimentos (issue #84)

Plano de origem: [CRM → Atendimentos](../plans/2026-12-01-crm-atendimentos.plan.md).

## Jornada de aceitação

A equipe classifica uma demanda de suporte, confirma sua retirada das três visões de vendas, encontra o mesmo registro pela porta CRM → Atendimentos, acompanha as etapas até resolução, reabre e restaura a classificação comercial. Uma segunda oportunidade do mesmo contato permanece comercial durante toda a jornada. A restauração não reinicia a cadência cancelada.

O segundo caso confere no celular os quatro motivos aprovados — Informação geral, Suporte, Financeiro e Outros — e a ausência de Indicação nessa taxonomia. Cancelar o formulário preserva a classificação anterior.

## Arquivos e garantias

| Garantia | Prova preparada | Estado |
| --- | --- | --- |
| Classificação pela UI preserva ID, contato, responsável, valor, etapa e status comercial | `tests/e2e/crm-atendimentos.spec.ts` | Escrita; jornada ainda não executada |
| Quadro, lista e calendário excluem o atendimento; consulta explícita o inclui | Mesma spec, com controles reais e consulta paginada da lista | Escrita; jornada ainda não executada |
| A demanda percorre quatro etapas, resolve e reabre sem duplicação | Mesma spec, com PATCH disparado pela UI e conferência da identidade da demanda | Escrita; jornada ainda não executada |
| Restaurar mantém cadência cancelada e outra oportunidade comercial intacta | Mesma spec, com inscrições/negócios sintéticos conferidos por ID | Escrita; jornada ainda não executada |
| Motivos no celular e cancelamento sem mutação | Segundo caso da spec | Escrita; jornada ainda não executada |
| O seed recusa Supabase remoto e apaga apenas seus registros | `scripts/seed-e2e-atendimentos.ts` | Guarda implementada; seed ainda não executado |
| Spec declarada no CI e usa o `test` canônico da suíte | `tests/unit/e2e-cobertura-completa.test.ts` e `tests/unit/e2e-specs-usam-o-test-da-suite.test.ts` | Passou: 2 arquivos / 10 testes estáticos |

## Validações realizadas

- `pnpm exec eslint scripts/seed-e2e-atendimentos.ts tests/e2e/crm-atendimentos.spec.ts`: passou, exit 0.
- `pnpm exec vitest run tests/unit/e2e-cobertura-completa.test.ts tests/unit/e2e-specs-usam-o-test-da-suite.test.ts --maxWorkers=1`: passou, 2 arquivos / 10 testes.
- A jornada usa fixtures exclusivas em Supabase local, com inscrições paradas em espera a 30 dias. Não usa canal, provedor de IA ou mensagem real.

## RED, GREEN e limites

Não há resultado RED/GREEN de E2E registrado nesta etapa: o app e o banco local da candidata ainda não foram provisionados. Não interpretar a escrita da spec ou o lint como prova do comportamento.

Execução prevista quando o ambiente estiver pronto: `pnpm exec playwright test tests/e2e/crm-atendimentos.spec.ts --reporter=list`. O runner exige `.env.e2e` gerado para Supabase local e app buildado com a mesma configuração. A suite também precisa do baseline da candidata aplicado.

As capturas de evidência só devem ser citadas/versionadas depois de uma execução real. A spec captura os estados Novo, Resolvido e o formulário de classificação no celular. Até esse momento, nenhuma captura ou cobertura de jornada é declarada como existente.
