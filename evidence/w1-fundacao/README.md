# W1 — prova pela tela

Spec: `tests/e2e/w1-leitura-da-interface.spec.ts` (Playwright, chromium, `next build` + `next start`, Supabase local, conta `e2e-admin`).

- Sidebar: item ativo = fundo neutro + barra de 2 px; sem anel após o clique; anel de 2 px no foco por teclado — claro e escuro. Fotos: `sidebar-ativo-light.png`, `sidebar-ativo-dark.png`, `sidebar-foco-teclado-light.png`, `sidebar-foco-teclado-dark.png`.
- Desempenho: nenhum percentual com ponto decimal (`evidence/w1-fundacao/desempenho.png`).
- Bug achado e corrigido nesta prova: `outline-hidden` (Tailwind 4) zera `--tw-outline-style`, e `focus-visible:outline-2` herdava `none` — o anel de foco sumia no teclado. Correção: `focus-visible:outline-solid` em `FOCO_DO_ITEM`.
- NÃO provado pela tela: botão do `ImpersonateBanner` (exige sessão de suporte; contraste 14,47:1 calculado, não medido na tela) e `<Dica>` (ainda sem uso em nenhuma tela).
- Banco: Supabase local já existente com os usuários e2e (não é um banco recém-criado do baseline).
