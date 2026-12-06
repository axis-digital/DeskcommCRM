-- manifest: **(Fork Axis) Segunda revisão do PR #88: a marca do histórico vai em todo tipo, o pedido de mídia é uma transação só, o teto conta downloads, o rodízio é justo e as métricas são do canal.** (1) `fn_importar_historico_wa` grava `historico_importado = "true"` em TODA linha importada (só `media_status` fica restrito a imagem e áudio), porque o aviso do navegador só cala por essa marca; (2) `fn_historico_solicitar_midia` troca o par "patch para solicitada" + `emit_event` por UMA função (uma transação: ou os dois, ou nenhum; chamada repetida não emite de novo); (3) `historico_midia_orcamento` + `fn_historico_orcamento_reservar/devolver` dão um orçamento diário de CHAMADAS de download ao WAHA, reservado atomicamente antes de baixar e compartilhado pela rodada manual e pelo cron (sai a contagem por eventos e o índice do `event_log` da 9910); (4) `historico_midia_canal` guarda o último atendimento de cada canal (a reserva atende primeiro quem esperou mais, então com mais canais que o lote ninguém fica sem vez) e as métricas por canal, independentes de haver importação manual (`fn_historico_somar_midias` passa a gravar nela). Número 9911 na faixa do fork. Gate: `tests/invariants/historico-midia-pendente.test.ts`.
-- 9911 (fork Axis) — forward-fix da 9909/9910 (ainda não mescladas).
--
-- Por que forward-fix e não editar a 9909/9910: a doutrina é nunca reescrever migration que
-- alguém pode ter aplicado; o apêndice do baseline carrega a definição final (a ÚLTIMA vale).

create or replace function public.fn_importar_historico_wa(
  p_org uuid,
  p_session uuid,
  p_mensagens jsonb
) returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  m record;
  v_contact uuid;
  v_conv uuid;
  v_inseridas int := 0;
  v_duplicadas int := 0;
  v_ignoradas int := 0;
  v_bare text;
  v_tipo text;
  v_metadata jsonb;
begin
  if not exists (
    select 1 from public.channel_sessions where id = p_session and organization_id = p_org
  ) then
    raise exception 'historico_sessao_fora_da_org' using errcode = '23503';
  end if;
  if jsonb_typeof(p_mensagens) is distinct from 'array' then
    raise exception 'historico_lote_invalido' using errcode = '22023';
  end if;

  perform set_config('deskcomm.importacao_historico', 'on', true);
  -- O unique de external_id é INITIALLY DEFERRED: sem isto o 23505 só estouraria
  -- no COMMIT e derrubaria o lote inteiro em vez de contar uma duplicada.
  set constraints public.messages_org_external_id_unique immediate;

  for m in
    select * from jsonb_to_recordset(p_mensagens) as x(
      chat_id text, kind text, phone text, lid text, notify text,
      external_id text, direction text, type text, body text, media_mime text,
      sent_at timestamptz, ack int, raw_type text, preview text
    )
  loop
    if m.external_id is null or m.sent_at is null
       or m.direction not in ('inbound', 'outbound')
       or m.kind not in ('phone', 'lid') then
      v_ignoradas := v_ignoradas + 1;
      continue;
    end if;

    v_contact := public.fn_upsert_wa_contact(p_org, m.kind, m.phone, m.lid, m.chat_id, m.notify);
    if v_contact is null then
      v_ignoradas := v_ignoradas + 1;
      continue;
    end if;

    select id into v_conv from public.conversations
     where organization_id = p_org and contact_id = v_contact
       and channel_session_id = p_session and is_group = false;
    if v_conv is null then
      insert into public.conversations
        (organization_id, contact_id, channel_session_id, channel, status, is_group,
         unread_count_for_assignee, metadata)
      values (p_org, v_contact, p_session, 'whatsapp', 'closed', false, 0,
              jsonb_build_object('importada_do_historico', true))
      on conflict (organization_id, contact_id, channel_session_id) where is_group = false
      do update set updated_at = public.conversations.updated_at
      returning id into v_conv;
    end if;

    -- `messages_org_external_id_unique` é DEFERRABLE, e `on conflict` não aceita
    -- constraint adiável como árbitro: a dedup é a consulta + a captura do 23505
    -- (corrida com o webhook gravando a mesma mensagem no mesmo instante).
    -- 0901: a MESMA mensagem chega com chats diferentes no id composto
    -- (`false_<lid>@lid_<id>` pelo webhook GOWS, `false_<fone>@c.us_<id>` pela
    -- listagem de chats), e o unique de external_id não as reconhece. A cauda
    -- após o último `_` é o id do WhatsApp (chatId não contém `_`); a busca fica
    -- na conversa e no instante da mensagem para usar
    -- `idx_messages_conversation_sent` em vez de varrer a organização.
    v_bare := regexp_replace(m.external_id, '^.*_', '');
    if exists (
      select 1 from public.messages where organization_id = p_org and external_id = m.external_id
    ) or exists (
      select 1 from public.messages
       where conversation_id = v_conv and organization_id = p_org
         and sent_at between m.sent_at - interval '1 minute' and m.sent_at + interval '1 minute'
         and regexp_replace(external_id, '^.*_', '') = v_bare
    ) then
      v_duplicadas := v_duplicadas + 1;
      continue;
    end if;

    -- 9909: imagem e áudio nascem `pendente`, com as DUAS marcas do histórico, e
    -- guardam o chat em que o canal conhece a mensagem (a saída grava só o id
    -- "bare", que sozinho não diz em que chat pedir o arquivo). O download é do
    -- cron, nunca desta transação.
    -- 9911: `historico_importado` vai em TODO tipo importado (texto, vídeo, figurinha...), não só
    -- em imagem e áudio: o GUC desliga os gatilhos SQL, mas NÃO chega no evento do Realtime, e o
    -- aviso do navegador (`lib/notifications/policy.ts`) só cala pela marca na linha. Sem ela, um
    -- texto antigo importado com o app aberto virava notificação de "Nova mensagem".
    v_tipo := coalesce(m.type, 'text');
    v_metadata := jsonb_build_object('raw_type', m.raw_type, 'importada_do_historico', true,
                                     'historico_importado', 'true',
                                     'fromMe', m.direction = 'outbound');
    if v_tipo in ('image', 'audio') then
      v_metadata := v_metadata || jsonb_build_object(
        'media_status', 'pendente',
        'waha_chat_id', m.chat_id);
    end if;

    begin
      insert into public.messages
        (organization_id, conversation_id, channel_session_id, contact_id, external_id,
         type, direction, status, ack, body, media_mime, sent_via, sent_at, delivered_at,
         metadata)
      values
        (p_org, v_conv, p_session, v_contact, m.external_id,
         v_tipo, m.direction,
         case when m.direction = 'inbound' then 'delivered' else 'sent' end,
         m.ack, m.body, m.media_mime, 'external_device', m.sent_at,
         case when m.direction = 'inbound' then m.sent_at end,
         v_metadata);
    exception when unique_violation then
      v_duplicadas := v_duplicadas + 1;
      continue;
    end;
    v_inseridas := v_inseridas + 1;

    update public.conversations set
      last_message_preview = case
        when last_message_at is null or m.sent_at >= last_message_at then m.preview
        else last_message_preview end,
      last_message_at = greatest(last_message_at, m.sent_at),
      last_inbound_at = case when m.direction = 'inbound'
        then greatest(last_inbound_at, m.sent_at) else last_inbound_at end,
      last_outbound_at = case when m.direction = 'outbound'
        then greatest(last_outbound_at, m.sent_at) else last_outbound_at end
    where id = v_conv and organization_id = p_org;

    update public.contacts set last_activity_at = greatest(last_activity_at, m.sent_at)
     where id = v_contact and organization_id = p_org;
  end loop;

  return jsonb_build_object(
    'inseridas', v_inseridas, 'duplicadas', v_duplicadas, 'ignoradas', v_ignoradas);
end;
$$;

revoke all on function public.fn_importar_historico_wa(uuid, uuid, jsonb) from public, anon, authenticated;
grant execute on function public.fn_importar_historico_wa(uuid, uuid, jsonb) to service_role;

-- (3) A contagem por eventos sai: contava o que foi PEDIDO à persistência, não o que foi baixado.
drop function if exists public.fn_historico_midias_do_dia();
drop index if exists public.event_log_midia_historico_idx;

-- Orçamento diário de CHAMADAS de download ao WAHA (a instalação inteira, dia em UTC). Quem vai
-- baixar reserva antes (`fn_historico_orcamento_reservar`), a trava de linha da própria tabela
-- serializa as execuções simultâneas, e o que não foi usado volta (`..._devolver`).
create table if not exists public.historico_midia_orcamento (
  dia date primary key,
  chamadas int not null default 0 check (chamadas >= 0),
  atualizado_em timestamptz not null default now()
);
alter table public.historico_midia_orcamento enable row level security;
revoke all on public.historico_midia_orcamento from public, anon, authenticated;
grant all on public.historico_midia_orcamento to service_role;

create or replace function public.fn_historico_orcamento_reservar(p_quantos int, p_teto int)
returns int
language plpgsql
security definer
set search_path = public
as $$
declare
  v_hoje date := (now() at time zone 'utc')::date;
  v_gasto int;
  v_conceder int;
begin
  if coalesce(p_quantos, 0) < 1 then
    return 0;
  end if;
  insert into public.historico_midia_orcamento (dia, chamadas)
  values (v_hoje, 0)
  on conflict (dia) do nothing;
  -- A trava de linha é o árbitro: a segunda execução espera a primeira gravar e então lê o saldo novo.
  select chamadas into v_gasto
    from public.historico_midia_orcamento where dia = v_hoje for update;
  if p_teto is null or p_teto <= 0 then
    v_conceder := p_quantos; -- sem teto, mas a conta segue (aparece no que foi gasto)
  else
    v_conceder := least(p_quantos, greatest(p_teto - v_gasto, 0));
  end if;
  update public.historico_midia_orcamento
     set chamadas = chamadas + v_conceder, atualizado_em = now()
   where dia = v_hoje;
  delete from public.historico_midia_orcamento where dia < v_hoje - 30;
  return v_conceder;
end;
$$;

revoke all on function public.fn_historico_orcamento_reservar(int, int) from public, anon, authenticated;
grant execute on function public.fn_historico_orcamento_reservar(int, int) to service_role;

create or replace function public.fn_historico_orcamento_devolver(p_quantos int)
returns void
language sql
security definer
set search_path = public
as $$
  update public.historico_midia_orcamento
     set chamadas = greatest(chamadas - greatest(coalesce(p_quantos, 0), 0), 0), atualizado_em = now()
   where dia = (now() at time zone 'utc')::date;
$$;

revoke all on function public.fn_historico_orcamento_devolver(int) from public, anon, authenticated;
grant execute on function public.fn_historico_orcamento_devolver(int) to service_role;

-- (4) Por canal: quando foi atendido pela última vez (rodízio) e quantas mídias baixou ou
-- desistiu (métricas visíveis na tela de conexões, com ou sem importação manual).
create table if not exists public.historico_midia_canal (
  channel_session_id uuid primary key references public.channel_sessions(id) on delete cascade,
  organization_id uuid not null references public.organizations(id) on delete cascade,
  atendida_em timestamptz,
  baixadas bigint not null default 0 check (baixadas >= 0),
  indisponiveis bigint not null default 0 check (indisponiveis >= 0),
  atualizado_em timestamptz not null default now()
);
create index if not exists historico_midia_canal_org_idx on public.historico_midia_canal (organization_id);
alter table public.historico_midia_canal enable row level security;
drop policy if exists tenant_isolation_historico_midia_canal_read on public.historico_midia_canal;
create policy tenant_isolation_historico_midia_canal_read on public.historico_midia_canal
  for select to authenticated using (organization_id in (select public.fn_user_org_ids()));
revoke all on public.historico_midia_canal from public, anon, authenticated;
grant select on public.historico_midia_canal to authenticated;
grant all on public.historico_midia_canal to service_role;

-- Soma as mídias resolvidas no canal (cron e rodada manual). Cria a linha do canal se não existe
-- e ignora canal que não é da organização.
create or replace function public.fn_historico_somar_midias(
  p_org uuid,
  p_session uuid,
  p_baixadas int,
  p_indisponiveis int
) returns void
language plpgsql
security definer
set search_path = public
as $$
begin
  if coalesce(p_baixadas, 0) <= 0 and coalesce(p_indisponiveis, 0) <= 0 then
    return;
  end if;
  if not exists (
    select 1 from public.channel_sessions where id = p_session and organization_id = p_org
  ) then
    return;
  end if;
  insert into public.historico_midia_canal (channel_session_id, organization_id, baixadas, indisponiveis)
  values (p_session, p_org, greatest(coalesce(p_baixadas, 0), 0), greatest(coalesce(p_indisponiveis, 0), 0))
  on conflict (channel_session_id) do update
    set baixadas = public.historico_midia_canal.baixadas + excluded.baixadas,
        indisponiveis = public.historico_midia_canal.indisponiveis + excluded.indisponiveis,
        atualizado_em = now();
end;
$$;

revoke all on function public.fn_historico_somar_midias(uuid, uuid, int, int) from public, anon, authenticated;
grant execute on function public.fn_historico_somar_midias(uuid, uuid, int, int) to service_role;

-- (2) Pedir a persistência de UMA mídia: marca `solicitada` + grava a URL + emite
-- `media.persist_requested` na MESMA transação. Condicionada ao estado `pendente`, então é
-- idempotente (a segunda chamada devolve false e não emite) e não regrava linha anonimizada.
-- Impossível ficar `solicitada` sem evento: se o `emit_event` falhar, o update volta junto.
create or replace function public.fn_historico_solicitar_midia(
  p_org uuid,
  p_id uuid,
  p_url text
) returns boolean
language plpgsql
security definer
set search_path = public
as $$
declare
  v_conversa uuid;
begin
  update public.messages m
     set metadata = (m.metadata - 'reservada_ate') || jsonb_build_object('media_status', 'solicitada'),
         media_url = p_url
   where m.id = p_id
     and m.organization_id = p_org
     and (m.metadata ->> 'media_status') = 'pendente'
     and (m.metadata ->> 'historico_importado') = 'true'
  returning m.conversation_id into v_conversa;
  if not found then
    return false;
  end if;
  perform public.emit_event(
    'media.persist_requested',
    'message',
    p_id,
    jsonb_build_object('message_id', p_id, 'conversation_id', v_conversa),
    jsonb_build_object('source', 'historico_importado'),
    p_org
  );
  return true;
end;
$$;

revoke all on function public.fn_historico_solicitar_midia(uuid, uuid, text) from public, anon, authenticated;
grant execute on function public.fn_historico_solicitar_midia(uuid, uuid, text) to service_role;

-- (4) A reserva da 9910 com rodízio: os canais elegíveis (WORKING, empresa ativa, com pendente
-- livre) entram por quem foi atendido há MAIS tempo (nunca atendido primeiro), então com mais
-- canais que o lote a vez gira e ninguém espera para sempre, mesmo com pendentes novas
-- chegando nos outros. Atender o canal grava `atendida_em`; canal elegível que não coube
-- no lote mantém a prioridade. Dentro do canal, as mais novas primeiro.
create or replace function public.fn_historico_reservar_midias(
  p_lote int,
  p_reserva_segundos int default 300
) returns table (
  id uuid,
  organization_id uuid,
  conversation_id uuid,
  channel_session_id uuid,
  contact_id uuid,
  external_id text,
  direction text,
  metadata jsonb,
  waha_session_name text,
  phone_number text,
  source_metadata jsonb
)
language plpgsql
security definer
set search_path = public
as $$
#variable_conflict use_column
declare
  v_lote int := least(greatest(coalesce(p_lote, 0), 0), 200);
begin
  if v_lote < 1 then
    return;
  end if;
  return query
  with sessoes as (
    select s.id as sessao_id, s.organization_id as org_id, r.atendida_em as atendida
      from public.channel_sessions s
      join public.organizations o on o.id = s.organization_id and o.status = 'active'
      left join public.historico_midia_canal r on r.channel_session_id = s.id
     where s.status = 'WORKING'
       and exists (
         select 1 from public.messages m
          where m.channel_session_id = s.id
            and m.organization_id = s.organization_id
            and (m.metadata ->> 'media_status') = 'pendente'
            and (m.metadata ->> 'historico_importado') = 'true'
            and coalesce((m.metadata ->> 'reservada_ate')::timestamptz, '-infinity'::timestamptz) < now())
     order by r.atendida_em asc nulls first, s.id
     limit v_lote
  ),
  candidatas as (
    select x.mid, x.sent_at, x.rn, sessoes.atendida
      from sessoes
     cross join lateral (
       select m.id as mid, m.sent_at,
              row_number() over (order by m.sent_at desc) as rn
         from public.messages m
        where m.channel_session_id = sessoes.sessao_id
          and m.organization_id = sessoes.org_id
          and (m.metadata ->> 'media_status') = 'pendente'
          and (m.metadata ->> 'historico_importado') = 'true'
          and coalesce((m.metadata ->> 'reservada_ate')::timestamptz, '-infinity'::timestamptz) < now()
        order by m.sent_at desc
        -- Folga: as linhas que outra execução está reservando agora (travadas) ocupariam
        -- o lote inteiro; o `skip locked` abaixo é quem decide, e o limite de `v_lote` vale lá.
        limit v_lote * 4
     ) x
  ),
  escolhidas as (
    select m.id
      from public.messages m
      join candidatas c on c.mid = m.id
     -- Repetido de propósito: o recheck do `for update` (READ COMMITTED) reavalia SÓ o que
     -- está neste nível, e uma reserva que outra execução gravou agora precisa barrar aqui.
     where (m.metadata ->> 'media_status') = 'pendente'
       and coalesce((m.metadata ->> 'reservada_ate')::timestamptz, '-infinity'::timestamptz) < now()
     order by c.rn, c.atendida asc nulls first, c.sent_at desc
     limit v_lote
       for update of m skip locked
  ),
  reservadas as (
    update public.messages m
       set metadata = m.metadata || jsonb_build_object(
             'reservada_ate', now() + make_interval(secs => greatest(coalesce(p_reserva_segundos, 300), 30)))
      from escolhidas e
     where m.id = e.id
    returning m.id, m.organization_id, m.conversation_id, m.channel_session_id, m.contact_id,
              m.external_id, m.direction, m.metadata, m.sent_at
  ),
  -- O rodízio NUNCA bloqueia uma execução vizinha: a linha do canal que ainda não existe é criada
  -- (`do nothing`), e a que existe é atualizada só se ninguém a estiver travando (`skip locked`);
  -- se a vizinha a está atualizando, ela já grava ~agora, e a prioridade fica a mesma.
  criadas as (
    insert into public.historico_midia_canal (channel_session_id, organization_id, atendida_em)
    select distinct r.channel_session_id, r.organization_id, now() from reservadas r
     -- `not exists`: com a linha já visível o insert nem é tentado (um `on conflict` esperaria a
     -- execução vizinha que está atualizando essa linha); o `on conflict` fica só para a corrida
     -- da PRIMEIRA criação do canal.
     where not exists (select 1 from public.historico_midia_canal h where h.channel_session_id = r.channel_session_id)
    on conflict (channel_session_id) do nothing
    returning 1
  ),
  atendidas as (
    update public.historico_midia_canal c
       set atendida_em = now(), atualizado_em = now()
      from (
        select h.channel_session_id
          from public.historico_midia_canal h
         where h.channel_session_id in (select r.channel_session_id from reservadas r)
           for update of h skip locked
      ) x
     where c.channel_session_id = x.channel_session_id
    returning 1
  )
  select r.id, r.organization_id, r.conversation_id, r.channel_session_id, r.contact_id,
         r.external_id, r.direction, r.metadata,
         s.waha_session_name, c.phone_number, c.source_metadata
    from reservadas r
    join public.channel_sessions s
      on s.id = r.channel_session_id and s.organization_id = r.organization_id
    left join public.contacts c
      on c.id = r.contact_id and c.organization_id = r.organization_id
   order by r.sent_at desc;
end;
$$;

revoke all on function public.fn_historico_reservar_midias(int, int) from public, anon, authenticated;
grant execute on function public.fn_historico_reservar_midias(int, int) to service_role;

-- Interruptor da INSTALAÇÃO para a mídia do histórico (decisão do dono do produto sobre o disco): o
-- app não mede o disco de quem guarda o arquivo, então a proteção é o teto diário de downloads mais
-- esta chave MANUAL, lida do banco a cada execução do cron (sem redeploy). `null` = a instalação não
-- opinou = ligada; `false` = o cron não drena nem marca backfill. Quem muda é o administrador da
-- instalação, em /admin/sistema, e a mudança grava `platform.historico_midia_updated` na auditoria.
alter table public.platform_settings
  add column if not exists historico_midia_ligada boolean;

comment on column public.platform_settings.historico_midia_ligada is
  'false = o cron historico-import NÃO baixa mídia do histórico importado nem marca backfill (a rodada manual segue sujeita só ao teto diário). null/true = ligada (default). Lida do banco a cada execução. É o freio manual de disco: o app não mede o espaço livre do WAHA nem do Storage.';

notify pgrst, 'reload schema';
