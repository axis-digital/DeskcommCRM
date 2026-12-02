# CRM → Atendimentos não comerciais

Estado: planejamento; implementação e validação em staging autorizadas pelo dono. Produção depende de aprovação posterior.

## Resultado para quem atende

Classificar uma demanda como não comercial a retira do quadro padrão de vendas e a apresenta em **CRM → Atendimentos**, preservando ID, contato, responsável e histórico. A demanda continua acompanhada até resolução, com indicadores próprios.

- Motivos aprovados: **Informação geral, Suporte, Financeiro, Outros**. Indicação continua origem de captação.
- Etapas: **Novo → Em atendimento → Aguardando retorno → Resolvido**.
- Vendas e atendimento podem coexistir para um contato, em registros distintos quando forem demandas distintas.
- A classificação não inventa perda comercial, não clona o card, não apaga histórico e não provoca mensagens ao cliente.
- Destino: **núcleo**, por servir à operação comum de qualquer organização; sem configuração de nicho obrigatória.

## Critérios de aceite

| ID | Cenário e ação | Resultado e efeito proibido | Prova |
| --- | --- | --- | --- |
| AC-01 | Equipe classifica um negócio aberto com motivo aprovado | Mesmo ID aparece em Novo no Atendimento; sai do quadro padrão de vendas; contato/histórico/valor/responsável preservados; nota e auditoria; sem perda comercial | Unit/API + E2E visual |
| AC-02 | Equipe acompanha o atendimento, muda etapa e define próximo passo | Estado, responsável e próximo passo visíveis; espera/resolução explícitas; atividade e auditoria; nenhuma cadência comercial ou mudança de ganho/perda | Unit/API + banco + E2E |
| AC-03 | Equipe consulta não comerciais ou restaura classificação comercial | Consulta disponível no quadro e na fila; restauração explícita volta às vendas; cadências antigas não reiniciam | Unit + E2E |
| AC-04 | Viewer, suporte somente leitura ou outra organização tenta escrever/ler | RBAC, guarda de suporte e RLS impedem escrita indevida/vazamento; métricas comerciais excluem não comerciais em qualquer etapa | API + invariantes + regressão de métricas |
| AC-05 | Clone fresco e atualização com dados antigos | Migration/baseline idempotentes, classificações legadas preservadas, vazio explicativo e porta de menu funcionais; staging publicado com SHA/digests e capturas | Banco fresco/atualização + E2E local + staging |

## Sequência

1. Conferir upstream e a sincronização em andamento; definir base com o dono. Abrir issue no fork e concluir desenho técnico a partir das entidades existentes.
2. Criar testes de aceitação/regressão e confirmar RED; implementar serviço, persistência e rotas com isolamento e auditoria.
3. Implementar quadro, navegação, ficha/formulário e filtros; confirmar GREEN e validação visual.
4. Executar gates aplicáveis, revisão independente, release note e documentação/mapeamento. Abrir PR no fork.
5. Publicar candidata em staging, validar pelo caminho do usuário e guardar evidência/rollback. Entregar para homologação; não promover produção nesta sessão.

## Decisões técnicas a fechar pela inspeção

Reutilizar classificação não comercial e demanda existentes. Evitar segundo modelo concorrente de suporte; etapas de atendimento não podem sobrescrever a etapa comercial original. A persistência precisa de controle de concorrência, isolamento e compatibilidade com motivos livres já gravados. O quadro de vendas precisa de consulta explícita aos não comerciais.

## Living System Checklist (artefatos a preencher na implementação)

Entrada: classificação da ficha. Saída: quadro de Atendimento e retorno explícito para comercial. Registro: timeline do lead e api_audit_log. Porta: catálogo de navegação do CRM. Anti-morte: responsável/próximo passo/prazo visíveis na fila, sem reutilizar cobrança comercial. Continuidade: manter contato/conversa e contexto de posse. Laço de retorno: correção de motivo, etapa e restauração registradas; sem reativar cadências antigas. Mapa: novo artefato de arquitetura com estas arestas.

## Limites

Sem migração automática de históricos da Locktec, sem reclassificar clientes em lote, sem mudar canal de captação e sem enviar mensagens. Não alterar produção. Módulos e contratos existentes devem continuar operando sem ativação de recurso por organização.

## Desenho técnico após inspeção (revisão 1)

- Persistir categoria canônica em `crm_leads.nao_comercial_tipo` (nullable para compatibilidade). Motivo livre antigo continua preservado; categoria ausente aparece como Outros, sem reescrever o texto.
- Reutilizar `demandas` com origem exclusiva `crm_nao_comercial` e índice único parcial por `(organization_id, lead_id)`. Estados existentes: `aberta`, `em_atendimento`, `aguardando_cliente`, `resolvida`; `encerrada` pertence à coluna terminal, com o desfecho real visível.
- Classificar/criar demanda/cancelar inscrições comerciais deve ser uma operação atômica. Restaurar encerra o atendimento e deixa inscrições canceladas. Transições usam revisão esperada e emitem timeline/auditoria vinculadas apenas ao negócio afetado.
- Começar leitura por `crm_leads` sob a RLS da sessão, que tem escopo por dono. Só depois buscar demandas da origem exclusiva. Não consultar por contato e escolher uma demanda arbitrária. Dono do lead será a fonte de responsável na apresentação; uma edição explícita deve manter os registros coerentes.
- Demanda exige contato; negócios legados sem contato permanecem visíveis com aviso e não recebem contato fictício. Definir tratamento compatível na classificação e nas ações antes da implementação.

### Superfícies

| Superfície | Arquivos/pontos |
| --- | --- |
| Quadro de atendimento | `app/app/crm/atendimentos/`, serviço/contratos próprios em `lib/atendimentos/`, rotas em `app/api/v1/crm/atendimentos/` |
| Classificação e restauração | `components/kanban/ClassificacaoComercial.tsx`, `lib/leads/classificacao-comercial.ts`, rota existente de classificação |
| Vendas: quadro, calendário e lista | `lib/kanban/filters.ts`, `FilterBar.tsx`, `ListaDoFunil.tsx`, hook paginado, filtro da lista no servidor |
| Navegação e links estáveis | `lib/navigation/catalogo.ts`, hub CRM e `app/app/leads/[id]/page.tsx`; nova porta no hub/paleta e link contextual para evitar estourar sidebar |
| Garantias comerciais | consumidores de métricas, previsão e roteamento do negócio ativo, além do cancelamento de follow-ups |

### Armadilhas identificadas e respostas

1. O Kanban comercial escreve `stage_id` e pode encerrar ganho/perda; Atendimento usa transições próprias de demanda.
2. Lista é paginada: o filtro não comercial precisa entrar antes da paginação no banco.
3. Links de tarefas/avisos para `/app/leads/[id]` devem abrir a fila/ficha de Atendimento quando o registro for não comercial.
4. Opt-out continua encerrando a demanda pelo cliente; não mostrar isso como resolução bem-sucedida. Fechar apenas a conversa já não encerra a demanda nesta versão.
5. A atividade de demanda não pode cair em todas as oportunidades do mesmo contato. Próximo passo do atendimento não usa `lead_state`, que é por contato.

### Entrega e ambiente

A issue é `axis-digital/DeskcommCRM#84`. O worktree isolado é `/root/worktrees/deskcomm-crm-atendimentos`, branch `feat/crm-atendimentos-nao-comerciais`, iniciado em `origin/main` (`d18cb4a8fe`). Dependências instaladas com `pnpm install --offline --frozen-lockfile` sem modificar lockfile.

Há sincronização de upstream em outra sessão (`merge/upstream-2026-12-01`). A upstream possui 915 commits ausentes do fork no levantamento inicial. Em 02/12/2026, o dono aprovou usar a main atual do fork e manter a sincronização separada. A implementação segue nesta base; a candidata de staging preservará o código já instalado no staging mediante integração isolada da feature, sem reaplicar um baseline antigo por inteiro.

## Evidência preparatória

`pnpm exec vitest run lib/leads/elegibilidade-comercial.test.ts lib/leads/classificacao-comercial.test.ts components/kanban/classificacao-comercial-chama-a-rota.test.tsx --maxWorkers=1`: **3 arquivos / 30 testes passaram**. Trata-se da base existente, não de prova da melhoria ainda não implementada.

O MCP GitHub recusou abertura por falta de autenticação; a issue #84 foi aberta com `gh` autenticado, sem alteração de credenciais. O cache do pnpm exige execução fora da sandbox de filesystem; instalação offline e teste foram autorizados pela revisão automática.
