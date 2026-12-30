# Registro de releases do fork Axis

Complementa [`axis-fork.md`](axis-fork.md) (o que é nosso e como receber o upstream) e a doutrina de
[`doctrine/packaging.md`](doctrine/packaging.md). Aqui fica **o que está rodando em produção, com que
identidade, e como se promove e se desfaz**.

## Regra

O que roda em produção é um **artefato do CI**, identificado por **tag de release + digest**. Imagem
construída no host é exceção de emergência e é dívida (`CLAUDE.md`, "Deploy em produção"). O CI do fork
publica `app`, `worker` e `scheduler` no GHCR (privado) a cada push na `main`, e as releases `X.Y.Z` a
cada tag `v*`. Ele **não** publica tag por SHA: o que identifica uma imagem sem ambiguidade é a release
`X.Y.Z` e o digest; `latest`, `main` e `stable` se movem.

## Como conferir o que roda (comandos, não números)

```bash
# commit e versão que o container carrega
docker exec deskcommcrm-app-1 printenv APP_VERSION        # o sha de 7 dígitos é o que vale
# imagem exata de cada serviço
for c in app worker scheduler; do docker inspect deskcommcrm-$c-1 --format '{{.Name}} {{printf "%.19s" .Image}} {{.Config.Image}}'; done
# a imagem tem digest de registry? (vazio = construída no host)
docker image inspect deskcomm-app:axis --format '{{len .RepoDigests}} {{.RepoDigests}}'
# digest publicado de uma release
docker buildx imagetools inspect ghcr.io/axis-digital/deskcommcrm:X.Y.Z | grep -m1 '^Digest:'
# quanto a main andou desde o que roda
git rev-list --count <sha7>..origin/main
```

## Release 0 — o que rodava em 2026-11-05 (medido)

Linha de base, antes de qualquer promoção por digest. É um registro histórico: re-meça com os comandos acima.

| Item | Valor |
|---|---|
| Commit | `4483e76f0` (PR #40, 2026-10-28), tag `v1.94.1` |
| Origem das imagens | **Construídas no host** (tags locais `:axis`, `pull_policy: never`, 0 `RepoDigests`, sem labels `revision`/`version`) |
| Imagens locais (ID) | app `a41bba2f81a9`, worker `371c27e01e6d`, scheduler `27814747a9cb`, criadas em 2026-10-28 19:00 (+01:00) |
| `APP_VERSION` | `1.94.0-axis-4483e76` nos três serviços |
| Equivalente publicado pelo CI (mesmo commit, **outro build**) | `1.94.1` — app `sha256:407966240bd29953433cd8afd55b4d815ccfb548886f02c288e86e49390138fd`, worker `sha256:652f8a668f04e7619380d2fe52190922b3031de21c54134157eabae21b5b21c4`, scheduler `sha256:e3daafb921594f87a9e12d160e4680e44003c53ad560b1e7e001544e979df8e9` |
| Pontos de volta locais | `deskcomm-{app,worker,scheduler}:axis-prev`, `axis-rollback-AAAAMMDD` (`docker images 'deskcomm-*' \| grep rollback`) |

Observações da medição: o mesmo commit tem dois artefatos distintos (o do host e o do CI), então "mesma versão"
não implica "mesma imagem"; e o `APP_VERSION` do build do host (`1.94.0`) não coincide com a tag do commit
(`v1.94.1`).

## Promover uma release (procedimento)

Nada disto atualiza produção sozinho; cada passo é uma decisão humana. Foi exercitado em produção uma vez, em
2026-11-06 (seção "Promoção de 2026-11-06" abaixo); cada nova promoção deve ganhar a sua linha na tabela.

1. A release `vX.Y.Z` existe, está contida na `main` e o CI publicou as três imagens (`imagens-ok`).
2. **Dump lógico e restore de ensaio** do banco de produção (`axis-fork.md`, seção "Antes de atualizar a
   produção"; existe também o dump diário do host, descrito em `/root/SERVER_MAP.md` do servidor, em
   `/root/backups/deskcomm/diario/`).
3. **Staging na mesma release**, com o `supabase/baseline.sql` aplicado ao banco do staging: imagem nova sem schema
   novo é código à frente do banco. Conferir `/` = 200 e `/app` = 307.
4. Puxar **por digest** e guardar o ponto de volta:

   ```bash
   docker tag deskcomm-app:axis deskcomm-app:axis-rollback-AAAAMMDD     # idem worker e scheduler
   docker pull ghcr.io/axis-digital/deskcommcrm@sha256:<digest>          # idem worker e scheduler
   docker image inspect ghcr.io/axis-digital/deskcommcrm@sha256:<digest> --format '{{.RepoDigests}}'   # tem de listar o digest
   ```

5. Apontar o compose para a imagem puxada e recriar com **os mesmos arquivos de compose de sempre**
   (`docker-compose.prod.yml`, `docker-compose.single-server.yml`, `docker-compose.axis.yml`).
6. Conferir `APP_VERSION` nos três serviços, `/` = 200 e `/app` = 307, e **registrar a linha** na tabela
   "Releases promovidas" abaixo (versão, commit, os três digests, migrations aplicadas, data, ponto de volta).

**Rollback:** retornar as três imagens ao ponto de volta guardado no passo 4. Isso **não** desfaz o banco: se
a release trouxe migration, o retorno do schema é restaurar o dump do passo 2 (ou o diário do host).

## Releases promovidas

| Data | Release | Commit | Digests (app / worker / scheduler) | Migrations | Ponto de volta |
|---|---|---|---|---|---|
| 2026-11-05 | release 0 (host) | `4483e76f0` | — (sem digest; ver tabela acima) | — | `axis-rollback-20261028` |
| 2026-11-06 | `1.94.1` (CI, por digest) | `4483e76f0` | app `407966240bd2…`, worker `652f8a668f04…`, scheduler `e3daafb92159…` (completos na tabela "Release 0") | nenhuma (mesmo commit e mesmo schema) | `deskcomm-{app,worker,scheduler}:axis-rollback-20261106` e o dump `baseline-20261106-0203.dump` |
| 2026-11-30 | `main` (CI, por digest), `APP_VERSION=b15cf49` | `b15cf491c6` (PR #80) | app `0aa31b324d8b…`, worker `3d7752b82726…`, scheduler `e446f7052ec1…` (completos na seção "Promoção de 2026-11-30") | nenhuma (`supabase/migrations` e os arquivos de compose iguais entre `917a073` e `b15cf491c6`) | `deskcomm-{app,worker,scheduler}:axis-rollback-20261130` e o override anterior em `/root/backups/deskcomm/` |

| 2026-12-04 | `main` (CI, por digest), `APP_VERSION=f07718b` | `f07718bd4d` (PR #90, upstream v1.133.0) | app `7414a0a4a3f3…`, worker `b7d2b40db14d…`, scheduler `11c142e56dbd…` (completos na seção "Promoção de 2026-12-04") | 48 (via `baseline.sql`, `reaplicar_baseline` do kit) | `pins.immediately-before.yml` e o dump `predeploy-final.dump` em `/root/backups/deskcomm/main1204-20261204/` |

A tabela não tem linha da promoção que antecedeu a de 2026-11-30 (produção rodava `917a073`, o merge do upstream
de 26/11; app `90d089b6b085…`, worker `745873df0d68…`, scheduler `7c22887d8bc1…`, lidos do cabeçalho do override
que foi trocado). Ela foi feita sem registro aqui.

### Promoção de 2026-11-06 (produção)

Troca das imagens construídas no host pelas do CI da **mesma** release (`1.94.1`, commit `4483e76f0`), fixadas por
digest. Sem migration e sem mudança de código: só a identidade do artefato.

| Passo | Resultado medido |
|---|---|
| Ponto de volta | dump lógico do banco (`/root/backups/deskcomm/diario/`, `sha256` conferido), tags `deskcomm-{app,worker,scheduler}:axis-rollback-20261106` e cópia do `.env` |
| Composição | override `docker-compose.prod-ci.yml` somado a `docker-compose.prod.yml`, `docker-compose.single-server.yml` e `docker-compose.axis.yml`; a única diferença na composição resolvida foi `image` e `pull_policy` (rótulos do Traefik, redes e volumes iguais) |
| Execução | `docker compose ... up -d --no-deps app worker scheduler`, rodado pelo dono no host |
| Saúde | os três `healthy`, 0 reinícios; `APP_VERSION=1.94.1` (antes `1.94.0-axis-4483e76`); `/` 200, `/app` 307, `/api/v1/health` 200 com Supabase, Redis e WAHA ok; 0 erros de log |
| Identidade | a imagem em uso passou a ter `RepoDigests`; `system_version` mostra `off_release=false` e a revisão `4483e76f0…`; o heartbeat do agente chegou depois da troca |
| Persistência | `COMPOSE_EXTRA_FILES="docker-compose.axis.yml docker-compose.prod-ci.yml"` no `.env`, para que `up` feito pelo kit não volte às imagens `:axis` |

Confirmado pelo dono depois da troca (2026-11-06): a **inbox de produção funciona** com as imagens do CI.

O que **não** foi provado: as demais telas logadas, o envio de mensagem pelo WhatsApp (não consta que tenha sido
testado) e o comportamento sob tráfego (a troca foi de madrugada). `compare_failed=true` continua, porque o fork
não tem GitHub Release (ver a seção do `agent.sh`).

Dívidas conhecidas: o override `docker-compose.prod-ci.yml` existe só no host (não versionado) e se perde se o
diretório for recriado; o `.env` de produção ainda cita `APP_IMAGE` e `WORKER_IMAGE` do upstream (valores inertes,
o override os substitui).

**Para voltar:** retirar `docker-compose.prod-ci.yml` de `COMPOSE_EXTRA_FILES` (a cópia do `.env` anterior está em
`/root/backups/deskcomm/`) e subir `app worker scheduler` de novo com os mesmos arquivos de compose; as imagens
`deskcomm-*:axis` e `:axis-rollback-20261106` seguem no host. Esta troca não alterou o banco.

### Promoção de 2026-11-30 (produção)

Correção do balão duplicado "Celular" no inbox (PR #80, `fix(inbox): o eco do próprio envio não aparece como
segundo balão`), levada à produção **sem passar pelo staging**, por decisão do dono. A `main` estava 8 commits à
frente de produção (`917a073`), todos da transcrição de áudio por clique (PR #78, que já rodava no staging em
`31ff5f3`); essa funcionalidade subiu junto.

| Passo | Resultado medido |
|---|---|
| Entrada | PR #80 com 31 checks verdes (0 falhos), merge `b15cf491c6`; o CI publicou as três imagens e as etiquetas `org.opencontainers.image.revision` das três puxadas por digest dão `b15cf491c60c1c9352e90caa3f45866d13e7cd68` |
| Digests | app `sha256:0aa31b324d8bd552e5fbe155af2b6c235be7933f0014fd83fac83e8b9f2e0cb2`, worker `sha256:3d7752b8272629b81b9c758ea5f30ef9afb3c3e5ecdcb2a8c400a5e57a6d4d0f`, scheduler `sha256:e446f7052ec182c7c076dc6dbd650fa2b34623ec39fbf1796ef6dfe0c8c0fa29` |
| Ponto de volta | tags `deskcomm-{app,worker,scheduler}:axis-rollback-20261130` nas imagens em uso antes da troca; cópia do override em `/root/backups/deskcomm/docker-compose.prod-ci.yml.antes-20261130` e do `.env` em `/root/backups/deskcomm/env.antes-20261130`; sem migration, então o dump diário do host (`baseline-20261130-0130.dump`) não foi refeito |
| Composição | `docker compose --project-directory /root/projects/DeskcommCRM -p deskcommcrm`, com `docker-compose.prod.yml` e `docker-compose.single-server.yml` **do snapshot** `/root/orca/deployments/deskcomm-pr75-20261125/source-917a0738cd8c3d0ff58ae1f24db6078407dcc7ca/` mais `docker-compose.axis.yml` e `docker-compose.prod-ci.yml` de `/root/projects/DeskcommCRM`. Conferido com `config` antes de aplicar: só as três imagens nossas mudaram |
| Execução | `up -d --no-deps app worker scheduler` |
| Saúde | os três `healthy`, 0 reinícios; `APP_VERSION=b15cf49`; `/` 200, `/app` 307, `/api/v1/health` 200 com Supabase, Redis e WAHA ok; 0 linhas com `error`/`fatal` nos 2 minutos seguintes do log do `app` |

O que **não** foi provado: o envio de uma mensagem real em produção sem o balão "Celular" (a causa foi lida no
código e no print do inbox, sem repro ao vivo), os logs do `worker` e do `scheduler` depois da troca, e a
transcrição por clique em produção.

**Para voltar:** restaurar `/root/backups/deskcomm/docker-compose.prod-ci.yml.antes-20261130` sobre
`/root/projects/DeskcommCRM/docker-compose.prod-ci.yml` e repetir o `up -d --no-deps app worker scheduler` com os
mesmos arquivos de compose. Esta troca não alterou o banco.

Atenção para a próxima promoção: os arquivos-base do compose de produção vêm de um diretório de deployment
(`/root/orca/deployments/...`), não do clone. Se esse diretório for removido, o `up` deixa de resolver.

### Promoção de 2026-12-04 (produção)

Merge do upstream v1.133.0 (PR #90, `merge/upstream-2026-12-04`, substitui o #85) mais a correção do cabeçalho da
página do agente a 320 px (`579ba24521`, linha em [`axis-fork.md`](axis-fork.md)), levado à produção **sem passar
pelo staging**, por decisão do dono ("pode subir em produção"); o staging seguia em `4c41314` (v1.130.0). A produção
rodava `b15cf49`: **1249 commits atrás e 48 migrations novas**. Executada pelo agente (Claude) com o script
`/root/orca/deployments/deskcomm-main1204-20261204/deploy.sh`, adaptado do de 25/11.

| Passo | Resultado medido |
|---|---|
| Entrada | PR #90 com todos os checks obrigatórios verdes e merge `f07718bd4d91bfbc3062e86212c1a25aa66c22e0`; `ci`, `e2e`, `perf` e a publicação no GHCR da própria `main` em `success`. As etiquetas `org.opencontainers.image.revision` das três imagens puxadas dão esse SHA |
| Digests | app `sha256:7414a0a4a3f3fd97c7167b20e3032c8be90a947f9ad0211bf8380948dbad7f70`, worker `sha256:b7d2b40db14d1c870d22aa910f5cb116b41b45249323f8fc58e8b5eba91c7442`, scheduler `sha256:11c142e56dbda22e127f4c069613e5e4569b0565a05687e9b53e441b028a7818` |
| Ensaio (sem tocar produção) | dump lógico completo COM comentários (441 MB, 304 tabelas) restaurado num `supabase/postgres:17.6.1.136` efêmero e sem rede: só 10 erros `role "…" does not exist`, contagens centrais iguais (`messages` 1 linha a menos no restaurado, o sentido esperado); `reaplicar_baseline` do kit sem erro inesperado e contagens e integridade intactas |
| Ponto de volta | `/root/backups/deskcomm/main1204-20261204/`: `pins.immediately-before.yml` (pins anteriores), `predeploy-final.dump` (dump tirado com os escritores pausados) e `database-complete.dump` (do ensaio). **Não** foram criadas tags `axis-rollback-20261204`: as imagens anteriores seguem no host pelos digests da promoção de 2026-11-30 |
| Composição | `-p deskcommcrm`, `docker-compose.prod.yml` e `docker-compose.single-server.yml` **do snapshot do deploy novo** (`source-<sha>/`) mais `docker-compose.axis.yml` e `docker-compose.prod-ci.yml` com os pins novos; o rollback automático do script usa o snapshot do deploy que estava no ar, não o clone |
| Execução | página de manutenção, pausa de `scheduler`/`worker`/`app` e dos clientes do Supabase (`rest`, `realtime`, `studio`), dump pré-DDL, baseline, conferências, `up -d --no-deps app worker scheduler`, saúde pública. Manutenção de 19:48:48Z a 19:50:46Z (1min58s) |
| Conferências do schema | `tenant_tables_without_rls`, `stage_integrity_violations`, `lead_integrity_violations` e `invalid_indexes` = 0; diferença de contagens centrais antes/depois do baseline vazia |
| Saúde | os três `healthy`; `APP_VERSION=f07718b`; `/` 200, `/app` 307, `/api/v1/health` `healthy` com versão `f07718b`; 0 linhas com `error`/`fatal` nos 3 minutos seguintes nos logs de `app`, `worker` e `scheduler` |

O que **não** foi provado: login por navegador depois do deploy (só `curl`), envio de mensagem real pelo WhatsApp,
comportamento sob tráfego, e se o WAHA reenviou o que chegou durante os ~2 minutos de manutenção (os webhooks de
entrada ficaram recusados nesse intervalo). A v1.133.0 nunca passou pelo staging.

**Para voltar:** restaurar `pins.immediately-before.yml` sobre `/root/projects/DeskcommCRM/docker-compose.prod-ci.yml`
e repetir o `up -d --no-deps app worker scheduler` com os compose do snapshot
`/root/orca/deployments/deskcomm-pr75-20261125/source-917a0738cd8c3d0ff58ae1f24db6078407dcc7ca/`. O baseline só
avança: as imagens antigas sobre o schema novo **não foram testadas**; para voltar o banco, restaurar
`predeploy-final.dump` (`pg_restore`, manual e com a escrita parada).

Duas lições do ensaio: num Postgres efêmero de imagem Supabase, esperar o log `init process complete` e
`pg_cron scheduler started` antes do `pg_restore` (o `pg_isready` passa contra o servidor temporário do init, que
desliga e derruba o restore); e o `dc_before` do script de rollback precisa apontar para o snapshot do deploy **no ar**
(`config_files` do container), nunca para um checkout que esteja em outra branch ou sujo.

## Staging

O staging deve rodar a mesma release que se pretende promover. Medir com os mesmos comandos de "Como
conferir", trocando `deskcommcrm-*` por `deskcomm-staging-*`.

Em 2026-11-05, antes do ensaio abaixo, ele estava em `a3019b912` (PR #37), com imagens construídas no host e o
scheduler na imagem do upstream `1.74.0`, isto é, **fora da linha de produção**.

### Ensaio de promoção por digest no staging (2026-11-05)

Primeiro uso do procedimento acima, no staging. **A produção não foi tocada** e continua na release 0.

| Passo | Resultado medido |
|---|---|
| Ponto de volta | dump lógico do banco do staging (265 tabelas com dados) e tags `deskcomm-{app,worker}:staging-pre-ci-AAAAMMDD` |
| Imagens | as da release `1.94.1` pelos três digests da tabela "Release 0", via um override de compose que só existe no host (`docker-compose.staging-ci.yml`, não versionado) |
| Schema | `reaplicar_baseline` do próprio kit com o `supabase/baseline.sql` de `4483e76f0`: 1 passada, 0 erros; as colunas `runtime_confirmation` (migration 9024) e `force_requested` (9025) passaram a existir |
| Checkout | movido de `a3019b912` para `4483e76f0` |
| Saúde | `app`, `worker` e `scheduler` `healthy`; `APP_VERSION=1.94.1` nos três; `/` 200, `/app` 307, `/api/v1/health` 200 |
| Identidade de runtime | `GET /api/v1/system/version` (sessão de super-admin): `identity.status=confirmed`, `revision=4483e76f0…`, `customized=false`, três serviços com a mesma revisão, `agent_online=true` |
| Navegador (Chromium) | login, redirecionamento ao onboarding, onboarding, `/admin/sistema` (200): 0 erros de console e 0 respostas HTTP com status 400 ou mais |

O que **não** foi provado, e não deve ser tratado como provado:

- O painel de atualização (`/app/settings/atualizacao`) não foi renderizado: ele fica atrás do onboarding, que conecta
  WhatsApp e IA (efeitos externos). Só a API que o alimenta foi lida.
- Telas pós-onboarding (inbox, CRM) e envio pelo WhatsApp.
- O botão "Atualizar agora" nunca foi acionado: no staging o `agent.sh` roda por cron a cada 5 minutos e executaria um
  `update.sh` de verdade.
- O banco do staging tem 48 MB, contra 1,1 GB da produção; o tempo e a carga do baseline em produção não foram medidos.
- Na resposta da API, `compare_failed=true` e `official_latest_version` vazio: o staging não comparou com a última
  release oficial. Não foi verificado se a produção se comporta igual; conferir antes de promover.

Para repetir a leitura da identidade: com uma sessão de super-admin, `GET /api/v1/system/version` e conferir
`identity.status`, `identity.revision`, `identity.customized` e `runtime_services[*].revision`. Para voltar o staging
ao estado anterior, apague o override e suba os serviços sem ele (as imagens `:staging` e a `1.74.0` seguem no host).

### Promoção do staging para a `main` nova (2026-11-06)

Staging promovido para o commit `40c6faec7` (PR #62, sync da upstream v1.102.0) **por digest**, com as imagens que o
CI publicou para esse commit. **A produção não foi tocada** (`deskcommcrm-*` segue como estava; nenhum `update.sh`,
nenhum "Atualizar agora").

| Passo | Resultado medido |
|---|---|
| Imagens (labels `org.opencontainers.image.revision` = `40c6faec7dd8…`) | app `sha256:c5327964c9e14ea6bc689222f35e1e60d83e39d30a408e293b1e87287c2de9be`, worker `sha256:c5cb2bf5a521792a3dd41c0c6c675708b3f0f980a249efa0ab60b6650c91c9fd`, scheduler `sha256:559f630e76b8bb73cb0011dc0574ecf8bc00e4ad8dba2216c67a0fb1cd6186b4` |
| Ponto de volta | dump lógico do banco do staging (`pg_restore -l`: 265 entradas de dados; 47 MB no banco) em `/root/backups/deskcomm/staging/`; tags `deskcomm-{app,worker,scheduler}:staging-pre-sync-1106` (imagens da 1.94.1); override anterior em `docker-compose.staging-ci.yml.bak-20261106` |
| Composição | `docker-compose.staging-ci.yml` (só no host) reescrito com os três digests novos, somado a `prod`, `single-server` e `staging`; `config -q` OK |
| Schema | `reaplicar_baseline` do kit com o `supabase/baseline.sql` de `40c6faec7`: **1 passada, 0 linhas de erro** (nem as benignas); traz a 9903 |
| Checkout | `/root/projects/deskcomm-staging` movido de `4483e76f0` para `40c6faec7` (detached) |
| Execução | `up -d --no-deps app worker scheduler` com `-p deskcomm-staging` |
| Saúde | os três `healthy`, 0 reinícios; `APP_VERSION=40c6fae` nos três; `/` 200, `/app` 307, `/api/v1/health` 200 (Supabase, Redis e WAHA ok); `system_version.current_version=40c6faec7`; 0 linhas de log `error`/`fatal` no app |

Prova pela tela (Chromium via Playwright, 1440×900; medidas por `getBoundingClientRect`, `getComputedStyle`, contagem de
roles e captura de console/HTTP; evidência em `evidence/staging-sync-1106/`, dados brutos em `resultado.json` e
`resultado-2.json`). Contas: um usuário admin da organização já onboardada e o admin da plataforma do staging.

| Tela | Estado | Medido | Evidência |
|---|---|---|---|
| Ficha do negócio | **funciona** | 10 cards com nome acessível `Negócio: <título>` e 0 com `Lead: `; 10 botões `Ações do negócio`, 0 `Ações do lead`; a ficha abre (dialog 1152×900) com a seção "Dados do negócio". O "Negócio:" é o `aria-label` do card, não texto visível | `evidence/staging-sync-1106/01-ficha-do-negocio.png` |
| Admin | **funciona** | `/admin/dashboard` 200 (h1 "Dashboard", 19 itens de menu); `/admin/sistema` 200 (h1 "Recursos opcionais", 13 interruptores); 0 erros de console, 0 respostas ≥ 400 | `evidence/staging-sync-1106/02a-admin-dashboard.png`, `evidence/staging-sync-1106/02b-admin-sistema.png` |
| Editor de funil (`/app/settings/tenant/pipelines`) | **funciona** | título "Etapas do funil", 8 etapas com os nomes do funil Pedidos, 8 botões Arquivar, "Acrescentar etapa ao fim" e "Salvar estas escolhas" presentes; 0 erros. Não salvei nada | `evidence/staging-sync-1106/03-editor-de-funil.png` |
| Welcome (`/onboarding/welcome`) | **funciona** | com a organização ainda sem onboarding: título "Boas-vindas ao Axis CRM", 6 rótulos de etapa, botão "Continuar"; 0 erros. Com a organização já onboardada, a rota redireciona para `/app/inbox` (esperado) | `evidence/staging-sync-1106/04-welcome.png` |
| Cold Call | **funciona, mas só ligado** | módulo opcional, desligado por padrão: `/app/cold-call` devolve a tela 404 do app (desenho, #3933). Liguei o interruptor em `/admin/sistema` pela tela (`aria-checked` false→true, persistiu após reload): a página abre com h1 "Cold Call" e o botão "Criar funil de cold call", 0 erros. **Desliguei de novo**: o staging ficou como estava (`aria-checked=false`). Não criei funil nem importei lista. O link "Cold Call" não aparece no menu em nenhum dos dois estados medidos | `evidence/staging-sync-1106/05a-cold-call-desligado.png`, `evidence/staging-sync-1106/05b-admin-liga-cold-call.png`, `evidence/staging-sync-1106/05c-cold-call-ligado.png` |
| Pino de localização GOWS | **funciona** | um webhook `message` com o payload GOWS (`_data.Info`/`Message.locationMessage`, `location`, `body` vazio) para o token da sessão: HTTP 200, linha em `messages` com `type=location` e `metadata.location` (nome, endereço, lat/lon); na tela o cartão (260×58) com o texto do pino, `href=https://maps.google.com/?q=-19.9167,-43.9345`, `target=_blank`, e o mesmo pino na ficha do negócio | `evidence/staging-sync-1106/06-pino-de-localizacao-gows.png` |

O que **não** foi provado:

- O pino chegou por **webhook sintético** (sem assinatura, que o staging aceita porque `WAHA_WEBHOOK_REQUIRE_SIGNATURE=false`),
  não de um aparelho com engine GOWS: prova a ingestão e a renderização, não a entrega real do WAHA. A sessão do staging é NOWEB.
- Envio de mensagem pelo WhatsApp, o painel "Atualizar agora" e o comportamento sob tráfego.
- O fluxo completo do Cold Call (criar funil, importar lista, ligar).

Observações: o dossiê chama `GET /api/v1/proposals?lead_id=…` e recebe 404 porque a capacidade "propostas" está desligada
nesta organização; a seção `PropostasDoNegocio` se oculta nesse caso (desenho desde 2026-09-27, não vem deste sync).
Ficou no staging, por conta desta prova, o contato/negócio de teste "Prova Sync 0611" (+5531900001106) na organização principal.
`system_version` no staging mostra `off_release=true` e `compare_failed=true`, como antes (o fork não tem GitHub Release).

**Para voltar o staging:** apagar `docker-compose.staging-ci.yml` e subir `app worker scheduler` sem ele, ou apontar o
override para as imagens `deskcomm-*:staging-pre-sync-1106`; o schema só volta restaurando o dump acima.

### Promoção do staging para `877d31613` — `/docs/changelog` (2026-11-10)

Staging promovido para o commit `877d31613` (PR #66, página pública `/docs/changelog`) **por digest**, com as imagens que o
CI publicou para esse commit. **A produção não foi tocada** (`deskcommcrm-*` segue como estava; nenhum `update.sh`,
nenhum "Atualizar agora"). Mudança sem schema: o diff de `supabase/` entre `40c6faec7` e `877d31613` é vazio, então o
baseline **não** foi reaplicado.

| Passo | Resultado medido |
|---|---|
| Imagens (labels `org.opencontainers.image.revision` = `877d316137d0` nas três) | app `sha256:cea1d5b2187754a3a0933eb7f24458c26c3e458f5db6b7a3c374f48df8c006ab`, worker `sha256:bf815373a9e8e93e43c9bcd06c71b00bcb9236474c82f2cd56247ecdc0fd7bc2`, scheduler `sha256:4c337ac17d4e0b88a752e3d1863c9ac63e4f31e17cc9d8e896dd1bb902d5a9d3` (digests do índice multi-arquitetura; `RepoDigests` das três lista o digest pedido) |
| Ponto de volta | dump lógico do banco do staging (`pg_restore -l`: 273 entradas `TABLE DATA`; 51 MB no banco) em `/root/backups/deskcomm/staging/staging-pre-changelog-20261110-1525.dump`, com `.sha256`; tags `deskcomm-{app,worker,scheduler}:staging-pre-changelog-1110` (imagens do `40c6faec7`); override anterior em `docker-compose.staging-ci.yml.bak-20261110` |
| Composição | `docker-compose.staging-ci.yml` (só no host) reescrito com os três digests novos, somado a `prod`, `single-server` e `staging`; `config -q` OK |
| Checkout | `/root/projects/deskcomm-staging` movido de `40c6faec7` para `877d31613` (detached) |
| Execução | `up -d --no-deps app worker scheduler` com `-p deskcomm-staging` |
| Saúde | os três `healthy`, 0 reinícios; `APP_VERSION=877d316` nos três; `/` 200, `/app` 307, `/api/v1/health` 200; `/docs/changelog` 200 sem login, no contêiner e em `https://staging.deskcomm.axisaceleradora.com.br` |

Prova pela tela (Chromium via Playwright, sem login, 1440×900 e 400×800; medidas por `getComputedStyle`, contagem de
elementos e captura de console/HTTP; evidência em `evidence/staging-changelog-1110/`, dados brutos em `resultado.json`):

| Medida | Desktop (1440) | Celular (400) |
|---|---|---|
| Status e URL final | 200, sem redirecionamento | 200, sem redirecionamento |
| Título da aba e `h1` | `Changelog · Axis CRM` / `Changelog` | idem |
| Períodos (`h2`) | Novembro, Fim de outubro, Meio de outubro, Início de outubro | idem |
| Itens | 25 (14 `novo`, 9 `corrigido`, 2 `interface`) | idem |
| Rolagem horizontal | não (`scrollWidth` 1440 = `clientWidth` 1440) | não (400 = 400) |
| Erros de console / respostas ≥ 400 | 0 / 0 | 0 / 0 |

Capturas: `evidence/staging-changelog-1110/changelog-desktop.png` e `evidence/staging-changelog-1110/changelog-celular.png`. No HTML servido, o texto visível
não traz `github.com`, `digest`, `rollback`, `upstream`, `WAHA` nem número de PR (`#123`); o que casa com `#` e `staging` no
documento bruto são cores CSS em hexadecimal e a URL pública do staging dentro de `window.__PUBLIC_ENV__`.

O que **não** foi provado:

- A versão em espanhol: só se mediu que a rota responde 200 com o cookie `NEXT_LOCALE=es`; o texto não foi conferido na tela
  (o teste unitário cobre os rótulos, e o dicionário não foi revisado por falante nativo).
- O tema escuro da página.
- A produção: ela ainda não serve `/docs/changelog`. Promover é um passo à parte.
- Os demais fluxos do staging (inbox, CRM, envio pelo WhatsApp): esta mudança não os toca e não foram re-provados.

**Para voltar o staging:** apagar `docker-compose.staging-ci.yml` e subir `app worker scheduler` sem ele, ou apontar o
override para as imagens `deskcomm-*:staging-pre-changelog-1110` (ou restaurar `docker-compose.staging-ci.yml.bak-20261110`).
Como não há schema novo, o dump só é necessário se algo fora desta release tiver escrito no banco.

### Staging com o PR #72 (build no host) — aviso fora do horário (#70) + sync de 16/11 (2026-11-18)

Staging promovido para o commit `d9c2b9044` (PR #72, branch `daviguerreiroa/atendimento-aviso-de-fora-do-hor-rio-para-organi`,
empilhado no #71 = branch merge/upstream-2026-11-16). **A produção não foi tocada** e continua na release anterior.

| Passo | Resultado medido |
|---|---|
| Imagens | deskcomm-app:staging-pr72, deskcomm-worker:staging-pr72, deskcomm-scheduler:staging-pr72 com APP_VERSION=d9c2b90 nos três; build no host via docker-compose.staging-ci.yml reescrito com pull_policy never; cópia de backup em docker-compose.staging-ci.yml.bak-20261118; somado a prod, single-server e staging. Checkout `/root/projects/deskcomm-staging` movido de `877d31613` para `d9c2b9044` (detached). Execução: `up -d --no-deps app worker scheduler` com `-p deskcomm-staging` |
| Schema | `reaplicar_baseline` do kit com o `supabase/baseline.sql` de `d9c2b9044`: 1 passada, 0 linhas de erro (log em /root/backups/deskcomm/staging/baseline-apply-1118.log). Confirmado no banco: tabela `public.reservas_aviso_organizacao` existe; policy `tenant_isolation_reservas_aviso_organizacao_read` (SELECT) |
| Saúde | os três `healthy`, 0 reinícios; `/` 200, `/app` 307, `/api/v1/health` 200, `/docs/changelog` 200 em https://staging.deskcomm.axisaceleradora.com.br |

Prova pela tela (Chromium via Playwright, 1440x900, 0 erros de console, 0 respostas HTTP >= 400): login do dono; a org do staging NÃO tinha onboarding concluído e foi concluída com o mínimo (nome "Staging Prova 1118", termos aceitos, objetivo "Vender produtos", WhatsApp/agente/funil/teste/convites pulados). Ficha de um contato criado pela API: h1 visível. Configurações > Atendimento: cartão "Aviso de fora do horário" presente e desligado por padrão; ao ligar aparecem fuso (America/Sao_Paulo), janela (09:00-18:00) e texto; salvar e recarregar persiste (GET /api/v1/aviso-organizacao devolve enabled:true); auditoria no banco: duas linhas `settings.aviso_fora_do_horario_alterada`; depois o aviso foi DESLIGADO (enabled:false).

Dados gravados no staging por esta prova: 1 contato "Contato Prova Staging 1118"; org renomeada; onboarding concluído.

O que **não** foi provado:

- envio real do aviso (o staging não tem canal de WhatsApp)
- o e2e completo no staging: o staging não roda a suíte; o e2e do #71 estava vermelho em 6 partes quando ele subiu em `d9c2b9044` e ficou verde no CI com o conserto `3e08e4d42`
- ficha do contato em mais de uma largura **antes** do conserto: a prova inicial foi só a 1440 px; o título espremido aparece a ~1280 px

**Atualização no mesmo dia (`fe51e9745`):** o staging foi reconstruído no host com o conserto do e2e do #71 (`3e08e4d42`, via merge no #72): imagens `deskcomm-{app,worker,scheduler}:staging-pr72b`, `APP_VERSION=fe51e97` nos três, sem mudança de `supabase/` (baseline não reaplicado), os três `healthy` e 0 reinícios, `/` 200, `/app` 307, `/api/v1/health` 200. Ficha do contato medida em 800, 1024, 1280 e 1440 px: o título fica com 224 px (2 linhas para um nome de 26 caracteres), `h1` visível nas quatro, e o grupo de botões quebra em 5, 3, 2 e 2 linhas. O ponto de volta para o build anterior (`d9c2b9044`) é `docker-compose.staging-ci.yml.bak-20261118b` com as tags `staging-pr72`.

**Para voltar o staging:** restaurar `docker-compose.staging-ci.yml.bak-20261118` e subir app worker scheduler; tags `deskcomm-{app,worker,scheduler}:staging-pre-sync1116`; checkout de volta a `877d31613`; banco: `pg_restore` do dump `/root/backups/deskcomm/staging/staging-pre-sync1116-20261118-1118.dump`.

## O `agent.sh` do host (classificação medida em 2026-11-05)

`hostgator-setup-kit/agent.sh` roda por cron a cada 5 minutos, em produção e no staging. Ele **não** é só um verificador
de saúde nem um atualizador automático: tem três funções.

| Função | O que faz | Quem aciona |
|---|---|---|
| Heartbeat | envia ao app versão, revisão e confirmação de runtime (alimenta `system_version`) | o cron |
| Executor | roda `update.sh --to <tag>` | **só um pedido humano** (`update_requested`, vindo do botão "Atualizar agora") |
| Rollback automático | se o app ficar fora do ar logo depois de uma atualização, roda `update.sh --to <versão anterior> --force` | o próprio agente, só depois de uma atualização |

Ele nunca atualiza sozinho. O botão só é oferecido quando há release anunciada.

**Por que a atualização está dormente neste fork.** O agente descobre a última release na API de Releases do GitHub do
`origin` (`ultima_release_estavel`, em `_common.sh`). O fork tem tags, mas **nenhuma Release publicada**
(`gh api repos/axis-digital/DeskcommCRM/releases/latest` devolve 404). Nada é anunciado, e `system_version` mostra
`latest_version` vazio e `compare_failed=true` em produção e no staging. Isso não é defeito das imagens do CI.
`off_release=true` em produção é esperado: as imagens construídas no host não são a release oficial.

**Risco.** O `update.sh` foi escrito para instalações que seguem o upstream. Esta produção é customizada: o `.env` carrega
`APP_IMAGE` do upstream (valor inerte) e o `docker-compose.axis.yml` força `deskcomm-app:axis` com `pull_policy: never`.
Inferência, **não testada**: um `update.sh` em produção regravaria o `.env` e moveria checkout e banco, mas a imagem em
execução continuaria a `:axis` local. O agente recusa execuções "incompletas ou personalizadas"; essa guarda foi lida, não
exercitada.

**Regras até a promoção por digest existir:**

1. Manter o cron do `agent.sh` como heartbeat (ele alimenta a identidade de runtime).
2. **Não publicar uma Release no GitHub do fork**: o agente passaria a anunciar a atualização e a tela a oferecer o botão.
3. Ninguém aciona "Atualizar agora" em produção nem no staging.
4. Depois da primeira promoção por digest, reavaliar se o `agent.sh` pode ser o executor oficial.

Comandos para re-medir: `gh api repos/axis-digital/DeskcommCRM/releases/latest` (404 = sem Release) e, no banco,
`select latest_version, compare_failed, off_release, agent_last_seen_at from public.system_version`.

## Produção `2443e97a68` — upstream v1.143.0 e conferência de mensagens (2026-12-10)

Deploy autorizado pelo dono e executado a partir de
`/root/orca/deployments/deskcomm-main1210-2443e97a68/deploy.sh`. CI, E2E, perf e publicação das
imagens desse SHA estavam verdes; ensaio anterior `REHEARSAL_OK`; preflight revalidado.
O caminho do compose anterior no script foi corrigido para a pasta `main1209` antes de iniciar.

- Manutenção: **20:52:24–20:54:24 UTC** (17:52:24–17:54:24 em Fortaleza), 120 segundos; `DEPLOY_OK`.
- App, worker e scheduler: revision `2443e97a687387369627ba82f566cc45820583b4`, todos `healthy`, sem reinícios.
- Backup fresco: `/root/backups/deskcomm/main1210-2443e97a68/predeploy-final.dump` (432 MiB).
  Baseline aplicado, contagens centrais preservadas, quatro verificações de integridade em zero e três triggers presentes.
- Saúde pública: versão `1.143.0`, Supabase/Redis/WAHA `ok`; `/` 200 e `/app` 307.
  Login provado por Chromium em 1440 e 400 px: botão Entrar visível, sem erro de página, HTTP ≥400 ou overflow.
  Capturas versionadas: `evidence/deploy-conferencia-20261210/login-desktop.png` e
  `evidence/deploy-conferencia-20261210/login-celular.png`. Resultado bruto `smoke.json` na pasta operacional do deploy.
- O checkout limpo `/root/worktrees/deskcomm-agente-main` foi alinhado ao SHA implantado.

**Pendência identificada na primeira rodada:** a nova conferência automática retorna `PGRST201`:
o PostgREST considera `organizations(status)` ambíguo na consulta de `channel_sessions`.
A operação permanece saudável, mas essa rotina ainda não recupera mensagens.
A consulta `organizations:organization_id(status)` foi provada por leitura com `limit=0` (HTTP 200,
contra HTTP 300 da consulta anterior), sem recuperar conteúdo de mensagens.
Hotfix preparado localmente em `fix/conferencia-relacao-organizacao`; publicar, mesclar e promover
são os próximos passos. Não há alteração de schema nesse hotfix.

## Produção `17c19817ad` — upstream v1.148.0 e revisão dos atendimentos não comerciais (2026-12-14)

Deploy autorizado pelo dono e executado a partir de
`/root/orca/deployments/deskcomm-main1214-17c19817ad/deploy.sh`. Antes: `e4fc8dc71a` (v1.143.0) nos
três serviços. A v1.144.0 (PR #105) tinha sido ensaiada em 11/12, sem registro de execução; este
deploy leva a produção da v1.143.0 direto à v1.148.0, com 31 migrations novas.

Entrou: PR #105 (upstream v1.144.0), PR #106 (página de Conversões em seções), PR #107 (upstream
v1.148.0) e PR #108 (correções da revisão dos atendimentos não comerciais, migration 9912).

- Manutenção: **17:28:22–17:30:52 UTC** (14:28:22–14:30:52 em Fortaleza), 150 segundos; `DEPLOY_OK`.
- App, worker e scheduler: revision `17c19817ada3a32fc24ccf4a1acbcd92e00348ef`, todos `healthy`.
- Imagens: app `sha256:9e3bd9c9b191bca1f581c1b1f91aca0f06c6a3759a0ae37402c7663295aad596`,
  worker `sha256:6ae47380b80af8ff0f557704816a3181358eb862bd8626d855532ee8ebd17901`,
  scheduler `sha256:ea772f982929b5e0b94af5b6d5ddc2df388e228c5e5b7d2ec84f98e649928f8a`.
- CI da `main`: a primeira execução falhou em `invariants-majors (15)`, no teste de desempenho
  `metricas-cortam-pela-janela` (42 ms contra 38 ms). Os jobs que falharam foram reexecutados e o
  ensaio só rodou com o CI verde.
- Ensaio em cópia da produção (Postgres sem rede): `REHEARSAL_OK`, restore sem erro, contagens
  centrais iguais, integridade em zero, nenhum módulo suspenso, objetos da 9912 e da v1.148.0 presentes.
- Backup fresco: `/root/backups/deskcomm/main1214-17c19817ad/predeploy-final.dump`.
  Contagens centrais preservadas depois do baseline.
- Saúde pública: versão `1.148.0`, Supabase/Redis/WAHA `ok`; `/` 200 e `/app` 307. Nos três minutos
  seguintes, nenhum `error` ou `PGRST201` no app e nenhum `FALHOU` no scheduler. Sem prova de tela
  e sem acompanhamento da primeira hora.
- A primeira chamada pública de saúde estourou 20 s; a tentativa seguinte passou.

**Como voltar as imagens:** os pins anteriores estão em `pins.immediately-before.yml`, na pasta do
backup, e o compose anterior em `/root/orca/deployments/deskcomm-card-conexao-20261211/`. A imagem
antiga rodando sobre o schema novo **não foi ensaiada**, nem a restauração do dump sobre a produção.

**Pendências do kit de deploy:**

- O `deploy.sh` volta os pins a partir de `pins.immediately-before.yml`, mas não grava esse arquivo:
  uma falha no meio do deploy não voltaria as imagens sozinha. O arquivo foi copiado de
  `pins.before.yml` depois do deploy (o preflight tinha conferido que eram os pins em uso). O próximo
  kit precisa gravá-lo antes de parar o CRM.
- O baseline ainda precisa de uma segunda passada: a 1ª suspende o módulo financeiro por posse de
  `channel_comments`. A correção é chamar `fn_normalizar_posse_do_public()` imediatamente antes de
  `fn_reaplicar_modulos_instalados()` no `baseline.sql` (PR próprio, com `pnpm test:db`).

## Produção `c9b141a8b9` — upstream v1.174.1, chaves de IA por organização e agente do host (2026-12-30)

Deploy autorizado pelo dono ("atualize agora") e executado a partir de
`/root/orca/deployments/deskcomm-main1230-c9b141a8b9/deploy.sh`. Antes: `17c19817ad` (v1.148.0) nos
três serviços. O salto são 2.282 commits e 56 migrations novas, o maior até aqui (o de 04/12 tinha
1.249 commits e 48 migrations).

Entrou: PR #110 (o baseline não suspende mais o módulo financeiro por posse de tabela nova) e PR #112
(upstream v1.174.1). O PR #109 foi só documentação.

- Manutenção: **17:31:42–17:33:38 UTC** (14:31:42–14:33:38 em Fortaleza), 116 segundos; `DEPLOY_OK`.
- App, worker e scheduler: revision `c9b141a8b985902a34bac26274e44c572f23e0c3`, todos `healthy`, com
  base upstream `1.174.1` (`42d07dd031`).
- Imagens: app `sha256:48a2f8596f2a2ca8c73a1f73a92a7fee0da1de7c27eeb3a2ccadb966c1181f9e`,
  worker `sha256:a63ea7fa5ba66f187165af5a0a1c069ef715ee45d2d085efc771e8ab6330efcd`,
  scheduler `sha256:26c19246366c9ca018283028b77725a2f5a1a3b2d262beb3552e59a17c7a2602`.
- CI da `main`: `ci`, `e2e` e `Publicar imagem Docker (GHCR)` em `success` para este SHA (24/12). As
  imagens só foram fixadas depois de conferir `org.opencontainers.image.revision` igual ao SHA e
  arquitetura `amd64`.
- Preflight: o compose da v1.174.1 é idêntico ao da v1.148.0 (só mudam imagens e schema) e o
  `manutencao.sh` também. O compose novo resolveu com o `.env` atual, sem variável obrigatória nova.
- Ensaio, duas vezes, em cópia da produção (Postgres sem rede; dump de 411 MB em 31 s): restore sem
  erro (cerca de 96 s), baseline em 32–34 s, **sem segunda passada** (o PR #110 resolveu a posse de
  `channel_comments`), contagens centrais iguais, integridade em zero, nenhum módulo suspenso.
- Forma do schema, antes e depois: tabelas 262 → 265, funções 798 → 829 e triggers 301 → 308. Em
  produção a forma ficou **idêntica** à do ensaio (o `deploy.sh` compara).
- Backup fresco: `/root/backups/deskcomm/main1230-c9b141a8b9/predeploy-final.dump` (430 MB).
  Contagens centrais preservadas depois do baseline.
- Saúde pública: versão `1.174.1`; `/` 200 e `/app` 307. A primeira chamada pública de saúde estourou
  20 s e a seguinte passou (igual a 14/12). Nenhum erro no app, no worker e no scheduler. O Realtime do
  Supabase tem ruído só às 17:31 e às 17:33 (parada e partida) e zero depois das 17:34. As mensagens
  de WhatsApp voltaram a fluir às 17:33. Sem prova de tela (login não testado) e sem acompanhamento
  da primeira hora.

**Como voltar:** os pins anteriores estão em `pins.immediately-before.yml`, na pasta do backup, e o
`deploy.sh` os grava **antes** de parar o CRM (a pendência do kit de 14/12 está resolvida). O compose
anterior é o snapshot `/root/orca/deployments/deskcomm-main1214-17c19817ad/`. O banco volta pelo
`predeploy-final.dump`. O `deploy.sh` só roda com `DEPLOY_CONFIRMADO=sim`.

**As chaves de IA da instalação saíram do `.env`.** `ANTHROPIC_API_KEY` e `OPENROUTER_API_KEY` foram
esvaziadas (as outras três variáveis de IA já estavam vazias) e `app` e `worker` foram recriados às
17:30:35 UTC (14 s), antes do deploy. Regra do dono: cada organização cadastra a sua chave em IA ›
Credenciais. Nos 30 dias anteriores só a Axis usou a chave da instalação: 39 chamadas pelo
OpenRouter, todas `transcricao_de_audio` com erro 402 e custo zero. As demais organizações não tinham
chave própria nem chamadas. A medida vem de `llm_calls`; consumo fora dessa tabela não foi medido.

**Transcrição de áudio (achado).** Quem ouve o áudio é uma escada
(`lib/messaging/media/escada-de-transcricao.ts`). O login do ChatGPT (`openai-assinatura`) é invisível
ao resolvedor de chaves e não transcreve áudio; sem chave OpenAI ou OpenRouter própria, o áudio
falha. A opção por organização "Serviço compatível com OpenAI" existe desde a v1.158.0 e depende da
coluna `ai_purpose_bindings.languages`, que este deploy criou. O áudio só é transcrito sozinho em
conversa sob agente de IA; fora disso fica `skipped` até alguém clicar em Transcrever. A configuração
da Axis (OpenRouter, modelo gratuito `fish-audio/transcribe-2-pro:free`) é feita pela tela e está
pendente.

**O rodapé "Versão" e o agente do host.** O cron `*/5 * * * *` executa o `agent.sh` de
`/root/worktrees/deskcomm-agente-main`. Esse worktree **tinha sido removido**: o último batimento foi
em 29/12 às 20:55:04 UTC e o cron, que descarta a saída, falhou em silêncio por cerca de 21 horas. O
banco ficou em `v1.148.0` e o rodapé mostrava "Execução não confirmada" (a regra em
`lib/system/runtime-identity.ts` só confirma uma observação com menos de 15 minutos). Correção: o
worktree foi recriado em HEAD destacado em `c9b141a8b9` e o `agent.sh` rodou uma vez; o cron voltou a
bater sozinho (17:45:05 UTC), `system_version` ficou em `v1.174.1` com 0 problemas e a identidade em
`confirmed`. A causa da remoção do worktree não foi apurada.

**Fragilidade:** o cron depende de um worktree git que alguém pode remover, e quando o kit mudar na
`main` o worktree precisa ser atualizado à mão. Duas saídas a avaliar: apontar o cron para o
`agent.sh` do snapshot do deploy (`source-<sha>/hostgator-setup-kit/`), que não é worktree, ou alertar
quando `agent_last_seen_at` passar de 15 minutos.

**Pendências:**

- Prova de tela: login e rodapé no navegador.
- Configurar a transcrição da Axis pela tela e testar com um áudio novo.
- Decidir por quanto tempo manter o dump de `main1230-c9b141a8b9` (disco em 87%).
- Verificar se o WAHA reenvia os webhooks recebidos durante os 116 s de manutenção (não verificado).
