# Auditoria de UI/UX — Conexões, Desempenho, Dossiê e padrões transversais

Data: 01/12/2026 · Branch: `daviguerreiroa/otimizacao-ui` · Método: skill `ui-ux-pro-max`
(guias de UX, gráficos e densidade de dashboard) + leitura do código + 3 capturas da produção
(organização Locktec, sessão de suporte).

**O que NÃO foi medido:** não houve login na produção nem navegação por Playwright. As telas
fora das três capturas foram auditadas pelo código (medição de densidade de texto abaixo), não
pela tela. Os achados visuais de "todas as telas" são padrões transversais confirmados no código;
cada tela ainda precisa de uma captura antes de entrar numa fatia.

> As capturas 2 e 3 são *full-page* costuradas: a barra lateral e o compositor da conversa
> aparecem repetidos por causa da costura, não de defeito. Não entram como achado.

---

## 0. Resumo — o que mais rende, em ordem

| # | Mudança | Onde | Esforço | Ganho |
|---|---|---|---|---|
| 1 | Componente único `<Dica>` (ícone ⓘ + balão) e regra do que vai para ele | `components/ui/dica.tsx` | 2–3 h | Base de todo o resto |
| 2 | Card do número em Conexões: 12 blocos de texto viram linhas de configuração com ⓘ | `ConnectionsClient.tsx` e filhos | 1–2 dias | Card cai de ~600 px para ~280 px de altura |
| 3 | Porcentagem em pt-BR (`21.3%` → `21,3%`) | `lib/metrics/atrito.ts:419` | 30 min | Defeito real, visível hoje |
| 4 | Desempenho: faixa de KPIs no topo + funil com conversão entre etapas + perdas em barras | `app/app/metrics/_components/*` | 3–5 dias | Leitura em 5 s em vez de rolar 3 telas |
| 5 | Dossiê: cabeçalho fixo, seções em cartões, campos em modo leitura | `components/kanban/LeadDossier.tsx` | 2–3 dias | Hierarquia clara entre "quem", "o quê" e "o que aconteceu" |

---

## 1. Achados transversais (valem para todas as telas)

### 1.1 Texto explicativo demais, e sempre visível

Medido: **829 strings de interface com 70 caracteres ou mais** em `app/` e `components/`
(sem testes). Ranking das áreas:

| Área | Strings ≥ 70 caracteres |
|---|---|
| `app/app/ai` (Agentes, Follow-ups, Casos) | 152 |
| `app/app/settings` | 100 |
| `components/connections` | 55 |
| `components/inbox` | 46 |
| `app/app/webhooks` | 44 |
| `components/agenda` | 28 |
| `app/app/integracao-dados` | 24 |
| `app/app/prospecting` | 21 |

Comando para remedir: `grep -rhoE 't\("[^"]{70,}"\)' app components --include=*.tsx --exclude=*.test.tsx | wc -l`

**Regra proposta para decidir o destino de cada texto** (a mesma para todas as telas):

| O texto é… | Vai para | Exemplo |
|---|---|---|
| Explicação de um conceito ("o que é isto") | `<Dica>` ⓘ ao lado do rótulo | "Novos canais começam em modo de teste…" |
| Estado atual ("está assim agora") | Badge ou valor na própria linha | "Nenhum número autorizado" → badge `0 autorizados` |
| Consequência de uma ação destrutiva | **Diálogo de confirmação, no momento da ação** — nunca só numa dica | "Desligar pode apagar o que o canal já guardou" |
| Repetição do que o controle já diz | Remover | "Ligado: cada conversa nova abre um card" embaixo de um switch que já diz isso |
| Erro ou falha | Continua visível, perto do campo | "Não foi possível salvar" |

A terceira linha importa: a doutrina do produto exige **falha visível**, e um aviso de perda de
dados escondido num hover é um aviso que ninguém lê. Hoje `ChannelAcervo.tsx` não tem diálogo de
confirmação: o aviso é só um parágrafo de 11 px. Se o parágrafo sair, o diálogo precisa entrar no
mesmo PR.

### 1.2 Componente `<Dica>` — especificação

Já existe o padrão em `components/connections/ParaIntegrar.tsx` (ícone `Info` + Radix Tooltip,
`delayDuration={150}`). Generalizar:

```tsx
// components/ui/dica.tsx
<Dica rotulo={t("Sobre o modo de teste")}>
  {t("Novos canais começam em modo de teste…")}
</Dica>
```

- Gatilho: `<button>` de 24×24 px com área de toque de 44×44 px (`after:` invisível), ícone
  `Info` 16 px, `aria-label` obrigatório (prop `rotulo`).
- Desktop: abre no hover **e no foco do teclado** (Radix Tooltip já faz).
- Toque: hover não existe no celular. Usar `Popover` que abre no toque, ou o padrão
  "Tooltip no ponteiro fino, Popover no grosso" (`@media (pointer: coarse)`).
- Conteúdo: até ~240 caracteres, `max-w-xs` (a base do `TooltipContent` já limita, ver o
  comentário de `components/ui/tooltip.tsx`). Texto maior que isso é documentação: link
  "Saiba mais" para `/app/ajuda`.
- Visual: o `TooltipContent` atual usa `bg-primary` (laranja da marca). Para dica de leitura
  longa, usar superfície neutra (`bg-popover text-popover-foreground border`): texto corrido
  sobre laranja cansa e briga com os CTAs, que também são laranja.
- i18n: o conteúdo continua passando por `t()`; nada muda no dicionário.

### 1.3 Texto pequeno demais

Medido: **339 ocorrências de `text-[10px]` ou `text-[11px]`** fora de testes. O guia de
acessibilidade pede 12 px como piso para texto de leitura. A maior parte desses textos é
justamente o explicativo do item 1.1: ao virar `<Dica>`, some junto. O que sobrar sobe para
`text-xs` (12 px).

Comando: `grep -rn "text-\[1[01]px\]" app components --include=*.tsx --exclude=*.test.tsx | wc -l`

### 1.4 Barra lateral

- **Item ativo com dois sinais**: borda roxa (anel de foco) + fundo marrom (ativo), visível nas
  três capturas. Parece `focus` que ficou preso depois do clique. Proposta: ativo = fundo
  `bg-muted` + barra de 2 px na cor de destaque à esquerda; anel só em `focus-visible`.
- **Rodapé permanente "Versão ainda não confirmada / Execução não confirmada"**: duas linhas
  fixas em toda tela, sem ação possível. Trocar por um ponto de status (verde/âmbar) com
  `<Dica>` que traz o detalhe.
- O item "Meta Ads" fica cortado pelo rodapé fixo em 1920×1080 (captura 1). O bloco de rolagem
  precisa terminar acima de "Configurações".

### 1.5 Banner de suporte

O botão "Sair do suporte" (canto direito do banner amarelo) tem texto claro sobre amarelo: a
captura mostra o rótulo quase ilegível. É a única saída da sessão de suporte, então precisa de
contraste 4.5:1: fundo escuro sólido com texto claro, ou texto escuro com borda escura.

---

## 2. Conexões — `/app/connections` (captura 1)

### 2.1 Diagnóstico

- O card do número ocupa **uma coluna de ~500 px numa tela de 1920 px**: dois terços da
  largura ficam vazios, e o card fica alto (~600 px) porque empilha tudo.
- Dentro do card há **12 blocos de texto** antes dos botões. Quatro deles são explicação de
  controle que o próprio controle já explica.
- **6 botões de ação com o mesmo peso visual** (Renomear, Reconectar, Proteção de envio, Pausar,
  Grupos, Excluir). Nada indica qual é o mais usado.
- Barra superior com 4 botões, dois deles sobre pausa ("Pausar todas" e "Agendar pausa").
- O bloco "Para integrar" ocupa a largura inteira, com um aviso amarelo, para uma informação
  que só interessa a quem vai integrar outro sistema.

### 2.2 Proposta — mapa texto → destino

| Hoje (texto na tela) | Arquivo | Proposta |
|---|---|---|
| "Novos canais começam em modo de teste, sem respostas automáticas até…" | `ConnectionsClient.tsx:538` | `<Dica>` ao lado de "1 número conectado" |
| Bloco "Para integrar" + aviso amarelo | `ParaIntegrar.tsx` | Botão secundário "Para integrar" (ícone de plugue) na barra superior que abre um `Popover`/`Sheet` com os dados e o aviso dentro |
| "Configurar responsáveis por número" (link solto) | `ConnectionsClient.tsx:570` | Vira a linha "Responsáveis" dentro de cada card (ver abaixo) |
| "Verificado 01/12/2026, 15:35:40" | `ConnectionsClient.tsx:695` | `<Dica>` no badge "Conectado": "Verificado há 3 min" |
| Badge "IA em modo de teste" + "Nenhum número autorizado — a IA não responde ninguém neste canal." + botão "Configurar acesso da IA" | `ChannelAiAccess.tsx:73` | Uma linha: `IA` · badge âmbar `Teste · 0 autorizados` · botão `Configurar` |
| Switch "Conversas novas criam negócio no funil" + "Ligado: cada conversa nova neste número abre um card no funil." | `NegocioDaConversa.tsx:79` | Switch + `<Dica>`; parágrafo some |
| "Contatos novos entram no funil padrão (Funil de vendas)" + botão "Funil de entrada" | `FunilDeEntradaDoNumero.tsx:70` | Uma linha: `Funil de entrada` · `Funil de vendas ▾` |
| Switch "Guardar o histórico anterior à vinculação" + "Acervo desligado: …" + "Ligar ou desligar reinicia a conexão… pode apagar…" | `ChannelAcervo.tsx:71-74` | Switch + `<Dica>` com a primeira frase. **A frase "pode apagar" vai para um `AlertDialog` ao desligar** (hoje não existe) |
| Bloco "Trazer conversas antigas para o atendimento" | `ChannelHistorico.tsx:167` | Seção recolhida "Avançado" no fim do card |
| "Usa todos os atendentes elegíveis da organização." | `ConnectionsClient.tsx:716` | Linha `Responsáveis` · `Todos` · link `Alterar` |

### 2.3 Proposta — layout

```
┌──────────────────────────────────────────────────────────────┐
│ ☎ 558581225635                         ● Conectado ⓘ   ⋯     │
├──────────────────────────────────────────────────────────────┤
│ IA                 [Teste · 0 autorizados]       Configurar  │
│ Cria negócio       [■■ ligado]                          ⓘ    │
│ Funil de entrada   Funil de vendas ▾                         │
│ Histórico          [□ desligado]                        ⓘ    │
│ Responsáveis       Todos                            Alterar  │
│ ▸ Avançado (trazer conversas antigas)                        │
├──────────────────────────────────────────────────────────────┤
│ [⏸ Pausar]  [↻ Reconectar]                                   │
└──────────────────────────────────────────────────────────────┘
```

- Cards em grade: `grid gap-4 lg:grid-cols-2 2xl:grid-cols-3`.
- Linhas de configuração: grade de duas colunas (`grid-cols-[9rem_1fr_auto]`), rótulo à
  esquerda, valor ou controle no meio, ação ou ⓘ à direita. Mesmo componente para todas as
  abas (QR, API Oficial, Provedor parceiro).
- Ações: **Pausar** e **Reconectar** visíveis (Reconectar só ganha destaque quando o estado não
  é "Conectado"); **Renomear, Grupos, Proteção de envio e Excluir** vão para o menu `⋯`. Excluir
  fica por último no menu, em vermelho, com o diálogo que já existe.
- Barra superior: "Conectar novo WhatsApp" continua o único botão primário. "Atualizar saúde"
  vira botão de ícone com tooltip. "Pausar todas" e "Agendar pausa" viram um botão dividido
  (`Pausar todas ▾` → `Agendar pausa…`).

---

## 3. Desempenho — `/app/metrics` (captura 2)

### 3.1 Diagnóstico

- **Nenhum gráfico até o funil**, que fica na terceira tela de rolagem. A página é uma lista
  vertical de cartões de texto: Atrito (4 cartões) → Perdas (3 tabelas) → Previsão → Meta →
  Funil → Atendentes → Canais → Série temporal. O único gráfico de verdade (`SeriePanel`,
  Recharts) é o último da página.
- **Toda medida tem uma nota explicativa embaixo**, sempre visível ("Sobre as demandas
  encerradas no período.", "Confiança perdida na automação.", "O p90 é a experiência de quem
  espera mais — a mediana a esconde."). Isso é o item 1.1 em sua forma mais densa.
- **Defeito de localidade:** porcentagens saem com ponto (`21.3%`, `0.0%`, `100.0%`, `2.2%`,
  `17.4%`). A causa é `toFixed(1)` em `lib/metrics/atrito.ts:419`. Correção:
  `new Intl.NumberFormat(locale, { style: "percent", maximumFractionDigits: 1 })`. O mesmo vale
  para `case "media"` na linha 423.
- **Sem período ajustável e sem comparação**: "últimos 30 dias" é fixo e nenhum número mostra
  se melhorou ou piorou. Um KPI sem referência não diz se é bom.
- **Dados que pedem ação aparecem como números neutros:**
  - Perdas › Por categoria: uma linha só, "Sem categoria 36". É 100% das perdas sem categoria.
  - Perdas › Por etapa de saída: "Etapa desconhecida 31" de 36.
  - Valor por moeda: `BRL · 36 negócios · R$ 0,00`: os negócios perdidos não têm valor.
  - Previsão: "Sem chance definida na etapa — falta calibrar · 549 negócios".
  Os quatro são **lacuna de cadastro**, não resultado. Hoje têm o mesmo peso visual de um dado.

### 3.2 Restrição de doutrina que o redesenho precisa respeitar

`AtritoPanel.tsx` declara (doutrina §3.3): **eficiência e dano ficam no mesmo cartão, lado a
lado**; o tipo `Par` torna impossível mostrar uma eficiência sozinha. E o Atrito fica **acima**
do funil (§3.6). Portanto:

- Uma faixa de KPIs no topo **não pode** mostrar "15 negócios ganhos" sozinho. Cada bloco da
  faixa é um `Par`: o número de eficiência grande e o dano principal logo abaixo, no mesmo bloco.
- O Atrito continua sendo a primeira seção depois da faixa.

### 3.3 Proposta — layout

```
[Período: 7d | 30d | 90d | personalizado]  [vs. período anterior ☑]  [Atendente ▾]  [Exportar]

┌ Conversão ────────┐┌ Automação ────────┐┌ Custo humano ─────┐┌ Contenção ────────┐
│ 15 ganhos  ▲ 3    ││ 0,0% pelo agente  ││ 0 encerradas      ││ 0 enviadas p/ IA  │
│ ▁▂▃▅▃▆ (série)    ││ ▁▁▁▁▁▁            ││                   ││                   │
│ ─────────────     ││ ─────────────     ││ ─────────────     ││ ─────────────     │
│ ⚠ 21,3% morreram  ││ 100% respostas    ││ 17,4% esperas     ││ — vetos           │
│   no silêncio  ⓘ  ││   fora do sistema ││   > 4h         ⓘ  ││                ⓘ  │
└───────────────────┘└───────────────────┘└───────────────────┘└───────────────────┘

┌ ⚠ Lacunas de cadastro (3) ─────────────────────────────────────────────────────────┐
│ 36 perdas sem categoria · Configurar   │ 549 negócios sem chance por etapa · Calibrar │
│ 31 perdas sem etapa de saída           │                                              │
└────────────────────────────────────────────────────────────────────────────────────┘

┌ Funil (8 col) ─────────────────────────┐┌ Meta do mês (4 col) ──────────────┐
│ Entrada        ██████████████ 105      ││ R$ 0 de R$ —  [Definir a meta]    │
│                    ↓ 48%               ││ bullet: realizado × meta × ritmo  │
│ Contato inicial ███████ 50             │└───────────────────────────────────┘
│                    ↓ 0%  ← maior queda │
│ Pedido novo     ▏ 0                    │
└────────────────────────────────────────┘
┌ Perdas por motivo (6 col) ─────────────┐┌ Série temporal (6 col) ───────────┐
│ Falta de interação ███████████ 11      ││ (o SeriePanel atual, subido)      │
│ Outros             █████████ 9         ││                                   │
│ Administrativo     ████████ 8          ││                                   │
└────────────────────────────────────────┘└───────────────────────────────────┘
┌ Atrito — detalhe (largura inteira, recolhível) ───────────────────────────────────┐
┌ Performance por atendente (tabela ordenável com barras inline) ────────────────────┐
┌ Por canal ─────────────────────────────────────────────────────────────────────────┐
```

### 3.4 Proposta — forma de cada gráfico

Escolhas da base de gráficos da skill (`--domain chart`), filtradas pelo que o Recharts (já
instalado, `recharts@^3.11`) desenha:

| Dado | Hoje | Proposta | Por quê |
|---|---|---|---|
| Os 4 pares de Atrito | Número + lista de texto | Bloco KPI: número grande, delta vs. período anterior, *sparkline* de 30 pontos, dano principal embaixo | Leitura em 1 s; a série mostra tendência sem outro gráfico |
| Danos em % (silêncio, fora do sistema, esperas >4h, repetição) | Texto à direita | Barra horizontal fina (0–100%) com o valor escrito ao lado; cor âmbar/vermelha **com texto**, nunca só cor | Comparar proporções a olho |
| Funil | Barras finas de 8 px sem conversão | Barras horizontais com a **conversão entre etapas** (`↓ 48%`) e a maior queda destacada | Guia "Funnel / Flow": mostrar % entre etapas e destacar a maior queda |
| Meta do mês | Texto | *Bullet chart*: realizado, meta e ritmo esperado para o dia do mês | Guia "Performance vs Target (Compact)" |
| Perdas por motivo | Tabela | Barras horizontais ordenadas (Pareto) | Ordenação mostra o motivo dominante sem ler a tabela |
| Perdas por categoria e por etapa | Tabelas | Viram barras quando houver mais de uma categoria; com uma só ("Sem categoria"), o cartão vira **lacuna de cadastro** | Um gráfico de uma barra não informa nada |
| Performance por atendente | Tabela | Mantém a tabela; células de ganhos e 1ª resposta com barra inline; cabeçalhos ordenáveis | Tabela é a forma certa para comparar pessoas em várias medidas |

Regras de gráfico para todos (guia da skill, acessibilidade):

- Todo valor também escrito em texto; cor nunca sozinha.
- Tooltip no hover **e no foco do teclado**; cada gráfico com uma tabela equivalente acessível
  (`sr-only` ou "Ver como tabela").
- Paleta: as cores vêm dos tokens de `app/globals.css`; nada de hex no componente. Hoje só
  existe `--color-accent` (usado pelo `SeriePanel`); **não há tokens de série de gráfico**. A
  fatia 5 cria `--chart-1…5` em `:root`/`[data-theme]` e a ponte no `@theme inline`, derivados
  do acento da organização (a marca é white-label), validados para contraste nos temas claro e
  escuro.
- `"—"` continua significando "sem dado" (a legenda atual vira `<Dica>` no cabeçalho do
  Atrito).

---

## 4. Dossiê do cliente — gaveta do negócio no funil (captura 3)

### 4.1 Diagnóstico

- **Seções separadas só por uma linha fina e um título de 12 px em maiúsculas cinzas**
  (`SecaoDoDossie.tsx:146-148`). "Contato", "Dados do negócio", "Tarefas", "Linha do tempo"
  têm o mesmo peso de um rótulo de campo; o olho não acha onde uma área começa.
- **Recipientes inconsistentes**: "Comercial" e "Abrir conversa no Inbox" são cartões com
  borda; "Contato" e "Dados do negócio" são faixas sem fundo; "Campos do funil" é um subtítulo
  com outro estilo no meio de "Dados do negócio".
- **Cabeçalho redundante**: a barra de etapas mostra "Etapa de leads de entrada (0 dias) ›
  Contato inicial ›…" e, logo abaixo, um `select` com "Etapa de leads de entrada". A mesma
  informação duas vezes, com dois controles para a mesma ação.
- **Formulário sempre em modo de edição**: 12 campos com borda (Título, Descrição, Valor,
  Fechamento, Recorrente, Duração, Tags, Serviços, Tipo de contrato, Motos, Carros,
  Bicicletas, Promoção, Funil de origem). A maioria está vazia, e campo vazio com borda pesa
  tanto quanto campo preenchido.
- **Ações como links soltos de 12 px**: "Editar contato", "Ver ficha completa do contato",
  "Desvincular contato", "Adicionar participante", "+ telefone", "Editar campos". Destrutiva
  ("Desvincular") com o mesmo peso das outras.
- **Sinal de recolher `+`/`−` de 10 px** (`SecaoDoDossie.tsx:158`) — pequeno demais para clicar e
  para ver.
- O botão "Salvar" fica no fim de um formulário longo; quem edita o Título no topo precisa rolar
  para salvar.

### 4.2 Proposta — estrutura

```
┌ CABEÇALHO FIXO (sticky) ─────────────────────────────────────┐
│ +5585992704101                                   ⤢ Expandir  │
│ R$ 0,00 · ● Etapa de leads de entrada · 0 dias               │
│ [Entrada]›[Contato inicial]›[…]     (barra de etapas: único  │
│                                      controle de etapa)      │
│ 👤 Sem responsável ▾     Score 62% ⓘ     [⋯]                 │
└──────────────────────────────────────────────────────────────┘
[ Resumo ]  [ Dados ]  [ Atividade ]          ← navegação por âncora

┌ 👤 Contato ──────────────────────────────────────── ▾ ┐
│ (D) Daniel                                            │
│ ☎ +5585992704101  [WhatsApp]   ✉ —                    │
│ Pessoas relacionadas: nenhuma  [+ Adicionar]          │
│                                   [Editar] [⋯]        │
└───────────────────────────────────────────────────────┘
┌ 📋 Negócio ───────────────────────────── [Editar] ▾ ┐
│ Valor        R$ 0,00       Fechamento   —            │
│ Recorrente   R$ 0,00/mês   Duração      sem prazo    │
│ Tags         —                                       │
│ Campos do funil (4 vazios)  ▸                        │
└──────────────────────────────────────────────────────┘
┌ ✓ Tarefas (0) ─────────────── [+ Nova] ┐ ┌ $ Vendas (0) ──── [+] ┐
└────────────────────────────────────────┘ └──────────────────────┘
┌ 🕒 Linha do tempo ──────────────────────────────────── ▾ ┐
│ Hoje                                                     │
│  ⟳ Sugestão de retomada venceu sem decisão · 11:00       │
│ 16 nov                                                   │
│  ❄ Negócio esfriou · Parado há muito tempo               │
└──────────────────────────────────────────────────────────┘
```

### 4.3 Proposta — regras

1. **Cada seção é um cartão** (`rounded-lg border bg-card p-4`, `gap-3` entre cartões), não uma
   faixa com linha. "Comercial" e "Abrir conversa" entram no mesmo sistema.
2. **Título de seção**: 14 px, peso 600, cor de texto principal, ícone de 16 px à esquerda,
   contador quando a seção é lista ("Tarefas (0)"), chevron de 16 px à direita no lugar de
   `+`/`−`. O `aria-expanded` atual continua.
3. **Cabeçalho fixo** com título, valor, etapa e responsável: ao rolar até a linha do tempo, o
   atendente continua vendo de quem é o negócio e onde está.
4. **Um controle de etapa só**: a `BarraDeEtapas` fica; o `EtapaNoDossie` (select) sai do
   cabeçalho da gaveta. A barra precisa mostrar a etapa atual inteira (hoje o texto da etapa
   seguinte é cortado).
5. **Modo leitura por padrão** para "Dados do negócio": lista de definição em duas colunas;
   "Editar" troca o cartão para formulário, com Salvar/Cancelar fixos no rodapé do cartão. Campos
   personalizados vazios ficam recolhidos em "Campos do funil (4 vazios)".
6. **Ações secundárias em menu `⋯`**: "Ver ficha completa", "Desvincular contato" (por último,
   vermelho). "Editar" e "WhatsApp" ficam visíveis.
7. **Tarefas e Vendas lado a lado** quando vazias (cartões curtos); viram largura inteira quando
   têm itens.
8. **Linha do tempo agrupada por dia**, com ícone por tipo de evento.
9. Na variante página (`variante === "pagina"`), as duas colunas atuais continuam: a esquerda
   com Contato + Negócio + Vendas, a direita com Tarefas + Linha do tempo + Propostas.

### 4.4 Restrições do código

- A ordem das seções é testada: `tests/unit/dossie-atalho-conversa.test.tsx` lê a posição do
  bloco da conversa antes da linha do tempo, e `components/kanban/dossie-expandir.test.tsx`,
  `components/kanban/LeadDossier.test.tsx` e `tests/unit/etapa-pelo-dossie.test.tsx` conferem a
  composição e o controle de etapa. Reordenar exige atualizar esses testes no mesmo PR.
- `SecaoDoDossie` expõe `data-secao` e `data-recolhida` para os testes de tela. O redesenho
  mantém os dois atributos.
- Gaveta e página inteira montam **os mesmos blocos** (#4151). A mudança é no `SecaoDoDossie` e
  nos blocos, nunca numa segunda cópia da composição.

---

## 5. Plano em fatias (um PR cada)

Cada fatia segue a Definição de Pronto do `CLAUDE.md`: `pnpm gov:verify`, prova em tela com
Playwright e evidência em `evidence/<entrega>/`, fragmento em `.changes/`
(`capacidade_nova` ou `nada_mudou`) e destino declarado (núcleo).

| Fatia | Conteúdo | Tempo estimado |
|---|---|---|
| 1 | `fix`: porcentagem e média em pt-BR em `formatarMedida` + teste | 30 min |
| 2 | `feat`: `components/ui/dica.tsx` + teste de teclado e toque; contraste do botão "Sair do suporte"; item ativo da barra lateral | meio dia |
| 3 | Conexões: linhas de configuração, menu `⋯`, `AlertDialog` do acervo, "Para integrar" em popover, grade de cards | 1–2 dias |
| 4 | Desempenho A: seletor de período + comparação (precisa de parâmetro novo nas rotas de métricas), faixa de KPIs em `Par`, lacunas de cadastro | 2–3 dias |
| 5 | Desempenho B: funil com conversão, perdas em barras, meta em *bullet*, série subida, notas → `<Dica>` | 1–2 dias |
| 6 | Dossiê: `SecaoDoDossie` em cartão, cabeçalho fixo, select de etapa fora, modo leitura | 2–3 dias |
| 7 | Varredura das áreas do item 1.1 (`ai`, `settings`, `inbox`, `webhooks`) com a mesma regra de destino | 1 dia por área |

A fatia 4 é a única que mexe em contrato de API (período configurável). As outras são só de
tela.

---

## 6. Recomendação da skill que NÃO foi aplicada

O `--design-system` da skill sugeriu paleta azul (`#2563EB`) e a fonte Plus Jakarta Sans. Não
entra: o produto é white-label, a cor vem de `platform_branding` / `organizations.settings.branding`
e a fonte é decisão de marca. As recomendações acima usam só os tokens que já existem em
`app/globals.css`.
