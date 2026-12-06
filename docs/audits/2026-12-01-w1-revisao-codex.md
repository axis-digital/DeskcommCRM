# Revisão W1 — 1º de dezembro de 2026

A revisão retomou o trabalho existente nesta worktree. A formatação usa o idioma da interface para razões e médias; `Dica` usa Tooltip para ponteiro fino e Popover para toque; o botão do banner usa texto claro sobre fundo escuro; e o item ativo da barra lateral usa fundo neutro e faixa de 2 px.

A cascata Axis do tema escuro sobrescrevia o fundo neutro do item ativo. A regra foi removida para que o componente controle a aparência nos dois temas. O botão do banner usa `#fffbeb` sobre `#461901`, contraste calculado de 14,47:1; no hover, sobre `#78350f`, 8,75:1.

Os testes focados de Dica e formatação passaram: 2 arquivos, 58 testes. `release:conferir` passou. A auditoria de entrada citada na tarefa (`docs/audits/2026-12-01-auditoria-ui-ux.md`) não existe nesta worktree.

Não foi produzida prova visual em navegador com instalação fresca e banco semeado; foco, toque, responsividade, cascata real e banner devem ser verificados em tela. Os resultados completos dos gates constam no relatório de entrega ao coordenador.
