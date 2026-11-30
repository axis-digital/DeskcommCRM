# O dossiê do negócio diz de onde o contato veio — evidência

Entrega: issue #69 / PR #77. Jornada **J4.45** em
[`docs/testing/user-journey-map.md`](../../docs/testing/user-journey-map.md).

Capturas geradas por `tests/e2e/dossie-origem-do-contato.spec.ts` (executado em
2026-11-26, ambiente fresco do `baseline.sql`, sem WAHA, Redis nem chave de IA).
Cada cenário grava duas imagens: `-aba-dados` é só a seção Contato do dossiê, com
a aba Dados aberta; `-tela` é a página inteira com o dossiê aberto sobre o quadro.
As medidas por ferramenta de cada captura estão em `medicoes.txt`, e o trace do
cenário 1 em `1-utm-e-campanha-trace.zip`.

## Cenário 1 — UTM e campanha longa (1280×800)

- `1-utm-e-campanha-aba-dados.png` — aba Dados mostra Origem "instagram" (do `utm_source`) e a campanha longa cortada com reticências dentro do painel.
- `1-utm-e-campanha-tela.png` — página inteira com o mesmo dossiê aberto: nem o dossiê nem a página rolam na horizontal.

## Cenário 1 no celular (390×844)

- `1-utm-e-campanha-390px-aba-dados.png` — a 390px, Origem e Campanha seguem na mesma linha do rótulo, com 249 px de valor e reticências na campanha.
- `1-utm-e-campanha-390px-tela.png` — tela do celular com o dossiê aberto, sem rolagem horizontal da página.

## Cenário 2 — só `source` (1280×800)

- `2-so-source-aba-dados.png` — contato com `source=whatsapp` e metadata vazio: Origem "whatsapp" e nenhuma linha de Campanha.
- `2-so-source-tela.png` — página inteira do mesmo caso.

## Cenário 3 — sem origem nenhuma (1280×800)

- `3-sem-origem-aba-dados.png` — `source` vazio e metadata vazio: só Nome, Telefone e E-mail, sem Origem, sem Campanha e sem `dd` vazio.
- `3-sem-origem-tela.png` — página inteira do mesmo caso.

## Cenário 4 — agenda do celular (1280×800)

- `4-agenda-do-celular-aba-dados.png` — `source=whatsapp_agenda` aparece como "Agenda do celular", por extenso, e não como o código.
- `4-agenda-do-celular-tela.png` — página inteira do mesmo caso.
