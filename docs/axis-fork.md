# Fork Axis do DeskcommCRM

Branch de produção: `main` do fork (`origin/main`); não existe branch `axis` (`git branch -a --list '*axis*'`
devolve vazio) e a `main` **não** espelha o upstream. Todo PR é aberto só no fork (`gh pr create -R axis-digital/DeskcommCRM`,
ver `CLAUDE.md`). Remotes: `origin` = `axis-digital/DeskcommCRM` (fork), `upstream` = `melgarafael/DeskcommCRM`.

**A ponta da `main` não é o que roda em produção.** O que roda é um artefato do CI (`app`, `worker` e
`scheduler` do GHCR), fixado **por digest** em `docker-compose.prod-ci.yml` no host, e ele carrega o commit em
`APP_VERSION` (imagem `:axis` construída no host é exceção de emergência; o procedimento e o registro das
promoções estão em [`axis-releases.md`](axis-releases.md)). Antes de qualquer sync ou deploy, meça a distância:

```bash
docker exec deskcommcrm-app-1 printenv APP_VERSION                  # <sha7> (imagem do CI; as antigas :axis davam 1.x.y-axis-<sha7>): o sha é o que vale
git rev-list --count <sha7>..origin/main                            # commits que o próximo deploy leva
git diff --name-only --diff-filter=A <sha7> origin/main -- supabase/migrations | wc -l   # migrations novas
```

## O que é nosso (e só isso diverge do upstream)

| Arquivo | Para quê |
|---|---|
| `app/axis-theme.css` | Tokens do design system Axis (claro/navy, raios, sombras, fontes). Não editar `globals.css`. |
| `app/layout.tsx` | 1 import do tema + 3 fontes (`--font-axis-*`) + `preload:false` nas antigas. |
| `app/fonts/inter-variable-latin.woff2` | Inter (OFL), registrada no README de fontes. |
| `docker-compose.axis.yml`, `Caddyfile.axis` | Override de deploy (Traefik do servidor, WAHA externo, imagens locais `:axis`). |
| `lib/waha/client.ts` (+ testes) | WAHA compartilhado (`93c239063`), proxy por sessão (`WAHA_SESSION_PROXY`) e listagem de chats/mensagens. |
| `lib/waha/gows.ts` (+ `gows.test.ts`) e 5 pontos em `lib/waha/ingest.ts` (`resolveMessageType`, `notifyNameOf`, `bodyOf`, `telefoneAlternativoDe`/`telefoneDoJid`, guarda do outbound) | Leitura do payload GOWS (`_data.Info`/`_data.Message`): telefone do `@lid` em `SenderAlt`/`RecipientAlt` (sem isso nasce contato duplicado só-LID), `PushName` e texto de template de empresa. A direção exige `fromMe` e `Info.IsFromMe` concordando — na dúvida, sem telefone (senão o número do operador vira o do cliente). Lacuna conhecida: autor de grupo GOWS fica só com o LID. O upstream só mede NOWEB. |
| `lib/waha/historico.ts` (+ teste), 1 chamada em `lib/waha/ingest.ts` | Importa o histórico ao parear (QR → WORKING), `WAHA_HISTORY_IMPORT_DAYS`. A parte de histórico em `ingest.ts` é `export` de 4 helpers e a chamada em `handleSessionStatus` (o resto do diff do arquivo é a linha GOWS acima). |
| `supabase/migrations/…_0900_axis_importacao_de_historico_wa.sql` (+ apêndice no `baseline.sql`, linha no MANIFEST, `tests/invariants/importacao-de-historico-wa-nao-dispara-efeitos.test.ts`) | RPC de importação e `WHEN` em 3 gatilhos de `messages`. **No merge do upstream:** se ele recriar `trg_messages_emit_event`, `trg_demanda_abre_no_inbound` ou `trg_reply_inbound_revision`, reaplicar o `WHEN` (rodar `pnpm test:db` com o teste acima pega a regressão). Número 0900 fora da sequência do upstream. A `…_0901_axis_dedup_historico_pela_cauda_do_id.sql` (+ apêndice) redefine a mesma função: dedup também pela cauda do id na mesma conversa (`@lid` do webhook × `@c.us` da listagem). Os dois apêndices ficam antes da VARREDURA, 0900 e depois 0901. |
| `hostgator-setup-kit/_common.sh`, `install.sh` | `COMPOSE_EXTRA_FILES` (overrides locais acrescentados em todo `docker compose` do kit). |
| `scripts/axis-sync-upstream.sh` | Sync com o upstream (ver abaixo). |
| `docs/brand/axis/` | Logo e símbolo oficiais (SVG + PNG prontos para subir em `/admin/marca`). |
| `scripts/versao-base-da-upstream.sh`, passo "Resolver APP_VERSION" do `publish-image.yml`, segunda busca de tags em `hostgator-setup-kit/_runtime.sh` (`collect_runtime_confirmation`) | Versão base no rodapé (ver seção abaixo). **No merge do upstream:** se ela reescrever o passo "Resolver APP_VERSION" ou a busca de tags do `_runtime.sh`, reaplicar o ramo do fork. |
| `components/shell/VersionFooter.tsx` (+ caso no `VersionFooter.test.tsx`) | O rodapé mostra só "Versão X.Y.Z", sem "· Personalizada" (decisão do dono, 07/12/2026). A tela de Atualização continua dizendo "Personalizada", e a rota de atualização continua recusando trocar a imagem (409). **No merge do upstream:** se ela mexer no `titulo` do rodapé, manter sem o sufixo. |
| `components/ai/AgentEditor.tsx` (cabeçalho, 2 linhas de classe) | `flex-wrap` + `min-w-0` para o título e «Descartar»/«Salvar» caberem a 320 px (o spec `guardrails-cabem-na-tela.spec.ts` da upstream v1.133.0 reprova sem isso). **No merge do upstream:** se ela mexer nesse cabeçalho, manter o `flex-wrap`; se ela mesma corrigir, descartar a nossa e remover esta linha. |
| `lib/metrics/valores-do-periodo.ts` (+ `lib/metrics/funil.ts`), bloco "#4191, não comercial ANTIGO" em `lib/metrics/funil-da-organizacao.ts`, frase da régua em `lib/mcp/tools/relatorios.ts` (+ testes) | O negócio **não comercial** ganho NÃO é venda: fica fora de `valores_do_periodo`, da conversão, da origem e dos dias (a upstream o soma). O bloco que acha o não comercial antigo (`idsNaoComerciais`, `lerPaginadoEmLotes`) vive no módulo compartilhado pela rota e pela ferramenta MCP `crm_get_funnel_report`, para as duas darem o mesmo número. **No merge do upstream:** se `funil-da-organizacao.ts` for refatorado, reaplicar o bloco; se `relatorios.ts` mudar a frase de `fora_da_conta`, manter "não soma em nenhum deles". Divergência de produto, a confirmar com o dono. |
| `hooks/inbox/useEnvioDaConversa.ts` (+ teste) | Hook do composer do dossiê do funil. A REGRA mora em `lib/inbox/travas-do-composer.ts` (upstream) e o hook só a chama, com o relógio `useAgoraDaTela`. **No merge do upstream:** se `travasDoComposer` mudar de assinatura, ajustar a chamada aqui; nunca copiar a regra de volta. |
| `components/kanban/SeletorDeFunil.tsx`, cabeçalho de `app/app/pipelines/[id]/_client.tsx` | Troca de funil em pílulas/seletor, com «Todos os funis» apontando para `/app/kanban/funis` (no fork `/app/kanban` sempre abre um quadro), inclusive no funil arquivado. O layout de celular/768 px (#6466, #6562) é da upstream. **No merge do upstream:** manter `SeletorDeFunil` no lugar do `Select`; `is_default` é opcional no tipo de `funis`. |
| `lib/ui/icons.ts` | Catálogo de ícones em Lucide (`axisIcon`) e marcas em SVG (`brandIcon`, paths Phosphor `fill`). **No merge do upstream:** ícone novo que ela importe do Phosphor vira uma linha aqui (`export const X = axisIcon(YLucide, "X")`); `lucide-react` direto é barrado pelo ESLint. |
| `lib/nuvemshop/sync/contato-do-pedido.ts` | Contato do pedido da Nuvemshop. O CPF é normalizado pelo perfil do país da organização (`perfilDaOrganizacao`), como no cadastro e na importação (#5285). |
| `app/onboarding/welcome/_form.tsx`, `app/onboarding/funil/_client.tsx` | Perfil do negócio (`CamposDoPerfil`, `semObjetivo`) e funis extras (`extras` no FormData) por cima da UI nova da upstream (`Field`, `CheckboxField`, `OnboardingActions`). O aceite dos termos mantém `id="aceite_termos"` (usado pelos e2e). |
| `docs/testing/user-journey-map.md` | Jornadas do fork usam a faixa alta `J99xx` (hoje `J9901`, `J9902`) para não colidir com a numeração da upstream (`J1`…`J80`), que o teste `numero-de-jornada-e-unico` vigia. |
| `lib/email/admins-da-organizacao.ts` (movido de `lib/cobranca/emails.ts`), `lib/channels/aviso-de-queda-por-email.ts` (+ teste), passo no fim de `app/api/v1/cron/channel-health/route.ts`, texto do aviso `FAILED` em `lib/channels/health.ts` | E-mail aos administradores quando a queda crítica de uma conexão passa de 30 min, um por episódio (marcador `channel.queda_avisada_por_email` no `api_audit_log`). `emailsDe`/`emailsDosAdmins` saíram de `lib/cobranca/` (módulo opcional) para o núcleo, porque o núcleo não importa módulo opcional. **No merge do upstream:** se ela mexer em `lib/cobranca/emails.ts`, manter os dois imports de `@/lib/email/admins-da-organizacao`; se o cron `channel-health` ganhar passo, atualizar `PASSOS_DEPOIS_DO_PORTAO`. |

## Receber atualização do upstream

**Antes de mesclar, leia o que mudou** no changelog público do produto:
<https://www.deskcomm.com.br/changelog> (uma entrada por versão; o script mostra qual é a mais
nova no upstream). Procure migrations, variáveis novas e mudanças no WAHA.

```bash
scripts/axis-sync-upstream.sh              # fetch, conta atrás/à frente, cria merge/upstream-AAAA-MM-DD
                                           # a partir de origin/main, mescla upstream/main, roda typecheck + test:unit
scripts/axis-sync-upstream.sh --ref v1.133.0   # mesmo fluxo, mas traz uma tag (release) em vez da main
```

Prefira `--ref <tag>`: a `main` da upstream anda dezenas de commits por dia, e a tag é o ponto que
a upstream de fato publicou. Para reaproveitar as resoluções do sync anterior, treine o rerere com
o merge dele antes de rodar o script:
`bash /usr/share/doc/git/contrib/rerere-train.sh <merge-anterior>^..<merge-anterior>`.

O script exige árvore limpa, nunca faz rebase/reset/force e **não** mescla em `main`, não dá push
de `main` e não faz deploy (a antiga opção `--push-main` foi removida: ela empurrava o upstream para a
`main` do fork). Em conflito ele para e lista os arquivos com os pontos do fork que costumam
conflitar. Sem conflito, ele imprime o próximo passo:

```bash
pnpm test:db                                   # se o upstream trouxe migration (sem rede: CONFERENCIA_KIT_RELEASE=vX.Y.Z)
git push -u origin merge/upstream-AAAA-MM-DD
gh pr create -R axis-digital/DeskcommCRM --base main --head merge/upstream-AAAA-MM-DD
# depois do merge do PR e do "Antes de atualizar a produção" abaixo:
# promoção por digest das imagens que o CI publica para a main (app, worker e scheduler): axis-releases.md, "Promover uma release"
```

Não há GitHub Action para isso de propósito: o fork herdaria os workflows do upstream.

## Antes de atualizar a produção

O deploy leva o banco junto: migrations chegam pelo `baseline.sql` no `update.sh`. Antes de subir qualquer
imagem nova, **o dump lógico e o restore têm de ter sido provados**, não presumidos.

O backup do host (timers `axis-backup-*`, `systemctl list-timers | grep axis-backup`) copia arquivos, e o
diretório de dados do Postgres do Deskcomm (`.runtime/supabase/volumes/db/data`, bind mount) está dentro dele
com o banco em uso. Isso não substitui um dump lógico.

```bash
# 1. dump lógico (somente leitura; permissão 600)
umask 077; OUT=/root/backups/deskcomm/baseline-logico-$(date +%Y%m%d-%H%M).dump
docker exec deskcommcrm-supabase-db-1 pg_dump -U postgres -d postgres -Fc --no-comments > "$OUT"
docker exec -i deskcommcrm-supabase-db-1 pg_restore --list < "$OUT" | grep -c ' TABLE DATA '   # tem de ser > 0

# 2. restore de ensaio num Postgres EFÊMERO da MESMA major da produção (select version() em prod), sem rede
docker run -d --name deskcomm-restore-ensaio --network none -e POSTGRES_PASSWORD="$(openssl rand -hex 16)" supabase/postgres:<tag da mesma major>
docker exec deskcomm-restore-ensaio psql -U supabase_admin -d postgres -c "create database restore_test"
docker exec -i deskcomm-restore-ensaio pg_restore -U supabase_admin -d restore_test --no-comments < "$OUT"

# 3. veredito pela CONFERÊNCIA DO RESULTADO (como o restore.sh do kit), não pelo exit code do pg_restore:
#    contagem por tabela em produção x restaurado; as centrais têm de ser idênticas.
docker rm -f deskcomm-restore-ensaio
```

Esperado no ensaio: erros de `role "..." does not exist` (donos e grants de papéis que só existem em
produção, ex.: `supabase_realtime_admin`, `supabase_functions_admin`, `dlt_nuvemshop_ro`) e nenhum outro tipo.
Tabelas com escrita contínua (`messages`, `event_log`, `api_audit_log`, `webhook_events_log`) diferem pela
deriva entre o dump e a contagem, com o restaurado **menor** que a produção; diferença para o outro lado ou
em tabela central é defeito. Um PG de major diferente da produção não é prova de restore.

Pontos de atenção no merge:

- **`supabase/baseline.sql`:** o apêndice da 0900 fica **antes** do bloco
  `-- ---- VARREDURA anon:` (o upstream exige que nenhuma função seja criada depois dele —
  `tests/unit/varredura-anon-e-o-ultimo-bloco.test.ts`). Apêndices novos do upstream entram antes
  da varredura também, então a 0900 vai para logo antes dela.
- **`hostgator-setup-kit/_common.sh` e `install.sh`:** o fork acrescenta `COMPOSE_EXTRA_FILES` em
  `dc()`/`dc_files()`, sempre DEPOIS dos overlays do kit (inclusive o da CA do Supabase).
- **`lib/waha/client.ts`:** a criação de sessão parte de `configDeCriacao()` (webhook por sessão e
  proxy); o que o upstream acrescentar ao `config` entra por cima dela.
- `git diff ORIG_HEAD -- app/globals.css`: se houver token novo, definir o valor Axis dele em
  `app/axis-theme.css` nos DOIS temas.
- `pnpm typecheck` pode estourar a heap padrão do Node; o script usa
  `NODE_OPTIONS=--max-old-space-size=8192`.

## Versão base no rodapé

O agente da VPS (`hostgator-setup-kit/_runtime.sh`) só confirma a execução quando o
`APP_VERSION` da imagem é semver **e** a tag `vX.Y.Z` existe **e** é ancestral da revisão da
imagem. A imagem do fork carregava o SHA curto e o fork não tinha tags, então o rodapé ficava em
"Versão ainda não confirmada".

Agora, sem passo manual:

1. A cada push na `main`, `scripts/versao-base-da-upstream.sh` acha a última release da upstream
   contida no commit (grafo de commits em clone `tree:0`, cerca de 4 s).
2. O `publish-image.yml` grava essa versão no `APP_VERSION` das imagens do fork. Tag build e
   upstream não mudam. Sem release alcançável, cai no SHA curto com aviso no log.
3. O `_runtime.sh` do fork busca as tags no `origin` **e** na upstream oficial
   (`DESKCOMM_UPSTREAM_TAGS_URL`), no mesmo namespace isolado. A conferência de ancestralidade
   não muda.

**Por que não há tag no fork:** o `GITHUB_TOKEN` não cria referência num commit cujos workflows
diferem da `main` (403, falta a permissão `workflows`, que esse token nunca recebe), e os
workflows do fork sempre diferem dos da upstream. Um token pessoal ou de app criaria a tag, mas
dispararia o build de tag e publicaria a upstream pura como `:X.Y.Z` no GHCR do fork. Medido em
07/12/2026 (PR #94). **No merge do upstream:** se ela mexer em `collect_runtime_confirmation`,
manter a segunda busca.

**O cron do agente precisa rodar de um checkout da `main`:** é o `_runtime.sh` desse checkout
que vale. Num checkout em branch de feature, a segunda busca não existe e o rodapé volta a
"ainda não confirmada".

Resultado esperado: "Versão 1.133.0 · Personalizada". No próximo sync que trouxer uma release
nova da upstream, o rodapé avança sozinho no deploy seguinte. Os três serviços (app, worker,
scheduler) precisam vir do mesmo build: revisão ou versão diferente entre eles vira `divergent`.

Conferir:

```bash
git ls-remote --tags https://github.com/melgarafael/DeskcommCRM.git 'v1.133.0'   # a tag base existe na upstream
docker inspect --format '{{range .Config.Env}}{{println .}}{{end}}' <imagem> | grep APP_VERSION
```

## Marca em runtime (não é código)

Nome, cor e logo vêm do banco (`/admin/marca`) com `.env` como semente: `APP_NAME`,
`APP_ACCENT_HEX`. O accent passa pela derivação de contraste de `lib/branding`.

**Use `APP_ACCENT_HEX=#C03800`** (o `accent-strong` do design system, branco sobre ele = 5,5:1):
a derivação o mantém. Com o `#F04801` puro ela escurece o botão até `#913214` (marrom). No tema
escuro a própria derivação clareia o accent (`#F96B40`, texto escuro no botão).

Tokens do tema seguem a seção "Cor e contraste" do design system (escalas 50–950, texto em
níveis, `line-control` nas bordas de campo). Exceções registradas em `app/axis-theme.css`:
`text-subtle` fica em ≥4,5:1 (o `ink-subtle` do DS é só 3:1) e `danger` no escuro compartilha o
matiz do accent, como o DS declara.

## Histórico do WhatsApp ao parear

Precisa de DOIS lados ligados: o WAHA recebendo o sync completo
(`WAHA_GOWS_DEVICE_REQUIRE_FULL_SYNC=true` e
`WAHA_GOWS_DEVICE_HISTORY_SYNC_FULL_SYNC_DAYS_LIMIT=365` em `/root/configs/wa-ha/.env`) e o
CRM importando (`WAHA_HISTORY_IMPORT_DAYS=365` no `.env`). O WhatsApp só entrega o histórico
num pareamento NOVO: desconectar e ler o QR de novo. A importação roda em rodadas de 5 min
(até ~1 h) e para quando duas seguidas não acham nada; acompanhar por
`docker logs deskcommcrm-app-1 | grep waha.historico`. Mensagens importadas não acionam agente,
automação nem roteamento; conversa nova entra encerrada.
