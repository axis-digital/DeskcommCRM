-- manifest: Identidade permanente do número resolve aliases no tenant antes da ingestão e da importação, impede rebatizar histórico, barra escrita em canal arquivado e não cria conversa ao deduplicar mensagem
-- Forward-fix da 9913: a restauração é uma operação de backend idempotente,
-- inclusive quando a importação ainda segura o id temporário do pareamento.

create or replace function public.fn_confirmar_identidade_canal(
  p_org uuid, p_sessao uuid, p_numero text default null
) returns uuid language plpgsql security definer set search_path = public as $fn$
declare
  alvo public.channel_sessions;
  origem public.channel_sessions;
  anterior public.channel_sessions;
  numero text := nullif(regexp_replace(coalesce(p_numero, ''), '\D', '', 'g'), '');
  proximo text;
  vistos uuid[] := '{}'::uuid[];
  atual uuid := p_sessao;
  recuperada uuid;
  quantidade integer;
begin
  if p_org is null or p_sessao is null then
    raise exception 'channel_identity_invalid' using errcode = '23503';
  end if;
  if p_numero is not null and (numero is null or numero !~ '^[1-9][0-9]{7,14}$') then
    raise exception 'channel_identity_invalid' using errcode = '22023';
  end if;
  -- Mesma trava da reserva/adoção. Transações de um tenant não disputam a de outro.
  perform pg_advisory_xact_lock(hashtextextended(p_org::text, 2282));
  loop
    if atual = any(vistos) or cardinality(vistos) >= 16 then
      raise exception 'channel_identity_invalid' using errcode = '23503';
    end if;
    vistos := array_append(vistos, atual);
    select * into alvo from public.channel_sessions
     where id = atual and organization_id = p_org for update;
    if not found then
      raise exception 'channel_identity_invalid' using errcode = '23503';
    end if;
    proximo := alvo.metadata ->> 'adotada_por';
    if proximo is null then exit; end if;
    if proximo !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' then
      raise exception 'channel_identity_invalid' using errcode = '23503';
    end if;
    atual := proximo::uuid;
  end loop;
  if alvo.archived_at is not null then
    raise exception 'channel_session_archived' using errcode = '55000';
  end if;
  if numero is null or alvo.provider <> 'waha' then return alvo.id; end if;
  if nullif(regexp_replace(coalesce(alvo.phone_number, ''), '\D', '', 'g'), '') is not null then
    if regexp_replace(alvo.phone_number, '\D', '', 'g') <> numero then
      raise exception 'channel_number_changed' using errcode = '23514';
    end if;
    return alvo.id;
  end if;
  if exists(select 1 from public.channel_sessions
             where organization_id = p_org and id <> alvo.id and archived_at is null
               and regexp_replace(coalesce(phone_number, ''), '\D', '', 'g') = numero) then
    raise exception 'channel_history_conflict' using errcode = '23505';
  end if;
  select count(*) into quantidade from public.channel_sessions
   where organization_id = p_org and provider = 'waha' and id <> alvo.id
     and archived_at is not null and metadata ->> 'adotada_por' is null
     and regexp_replace(coalesce(phone_number, ''), '\D', '', 'g') = numero;
  if quantidade > 1 then
    raise exception 'channel_history_conflict' using errcode = '23514';
  end if;
  if quantidade = 1 then
    origem := alvo;
    select * into anterior from public.channel_sessions
     where organization_id = p_org and provider = 'waha' and id <> alvo.id
       and archived_at is not null and metadata ->> 'adotada_por' is null
       and regexp_replace(coalesce(phone_number, ''), '\D', '', 'g') = numero
     for update;
    recuperada := public.fn_adotar_sessao_arquivada(p_org, alvo.id, anterior.phone_number);
    if recuperada is null then
      raise exception 'channel_history_conflict' using errcode = '23514';
    end if;
    update public.channel_sessions
       set metadata = metadata || jsonb_build_object(
             'identidade_config_pendente', true,
             'transporte_geracao_em', origem.created_at)
           || case when origem.metadata ? 'historico_pareamento_em'
                   then jsonb_build_object('historico_pareamento_em', origem.metadata -> 'historico_pareamento_em')
                   else '{}'::jsonb end,
           updated_at = now()
     where organization_id = p_org and id = recuperada;
    update public.channel_sessions set metadata = metadata - 'historico_pareamento_em'
     where organization_id = p_org and id = origem.id;
    return recuperada;
  end if;
  update public.channel_sessions set phone_number = numero, updated_at = now()
   where organization_id = p_org and id = alvo.id;
  return alvo.id;
end;
$fn$;
revoke all on function public.fn_confirmar_identidade_canal(uuid, uuid, text) from public, anon, authenticated;
grant execute on function public.fn_confirmar_identidade_canal(uuid, uuid, text) to service_role;

-- A validação final não depende de cache de webhook. FOR SHARE faz um
-- arquivamento concorrente esperar a escrita terminar, sem bloquear ACK/status
-- de mensagens históricas que não alteram o vínculo.
create or replace function public.fn_exigir_canal_ativo_no_vinculo()
returns trigger language plpgsql security definer set search_path = public as $fn$
declare
  canal public.channel_sessions;
begin
  if tg_op = 'UPDATE' and new.channel_session_id is not distinct from old.channel_session_id
     and new.organization_id is not distinct from old.organization_id then return new; end if;
  if new.channel_session_id is null then return new; end if;
  select * into canal from public.channel_sessions
   where id = new.channel_session_id and organization_id = new.organization_id for share;
  if not found then raise exception 'channel_identity_invalid' using errcode = '23503'; end if;
  if canal.archived_at is not null then
    raise exception 'channel_session_archived' using errcode = '55000';
  end if;
  -- Não compilar NEW.conversation_id para o tipo record de conversations.
  if tg_table_name = 'messages' then
    if not exists(
      select 1 from public.conversations c
       where c.id = new.conversation_id and c.organization_id = new.organization_id
         and c.channel_session_id = new.channel_session_id
    ) then raise exception 'channel_identity_invalid' using errcode = '23503'; end if;
  end if;
  return new;
end;
$fn$;
revoke all on function public.fn_exigir_canal_ativo_no_vinculo() from public, anon, authenticated;
grant execute on function public.fn_exigir_canal_ativo_no_vinculo() to service_role;
drop trigger if exists trg_canal_ativo_no_vinculo on public.conversations;
create trigger trg_canal_ativo_no_vinculo before insert or update of organization_id, channel_session_id
 on public.conversations for each row execute function public.fn_exigir_canal_ativo_no_vinculo();
drop trigger if exists trg_canal_ativo_no_vinculo on public.messages;
create trigger trg_canal_ativo_no_vinculo before insert or update of organization_id, channel_session_id
 on public.messages for each row execute function public.fn_exigir_canal_ativo_no_vinculo();

create or replace function public.fn_numero_com_historico_nao_muda()
returns trigger language plpgsql security definer set search_path = public as $fn$
begin
  if old.provider = 'waha' and nullif(old.phone_number, '') is not null
     and regexp_replace(coalesce(new.phone_number, ''), '\D', '', 'g')
         is distinct from regexp_replace(old.phone_number, '\D', '', 'g')
     and (exists(select 1 from public.conversations where organization_id = old.organization_id and channel_session_id = old.id)
       or exists(select 1 from public.messages where organization_id = old.organization_id and channel_session_id = old.id)) then
    raise exception 'channel_number_changed' using errcode = '23514';
  end if;
  return new;
end;
$fn$;
revoke all on function public.fn_numero_com_historico_nao_muda() from public, anon, authenticated;
grant execute on function public.fn_numero_com_historico_nao_muda() to service_role;
drop trigger if exists trg_numero_com_historico_nao_muda on public.channel_sessions;
create trigger trg_numero_com_historico_nao_muda before update of phone_number on public.channel_sessions
 for each row execute function public.fn_numero_com_historico_nao_muda();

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
  v_session uuid;
begin
  v_session := public.fn_confirmar_identidade_canal(p_org, p_session, null);
  if exists(select 1 from public.channel_sessions where organization_id=p_org and id=v_session
            and provider='waha' and phone_number is null) then
    raise exception 'channel_identity_pending' using errcode='55000';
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
       where organization_id = p_org and contact_id = v_contact and channel_session_id = v_session
         and sent_at between m.sent_at - interval '1 minute' and m.sent_at + interval '1 minute'
         and regexp_replace(external_id, '^.*_', '') = v_bare
    ) then
      v_duplicadas := v_duplicadas + 1;
      continue;
    end if;

    select id into v_conv from public.conversations
     where organization_id = p_org and contact_id = v_contact
       and channel_session_id = v_session and is_group = false;
    if v_conv is null then
      insert into public.conversations
        (organization_id, contact_id, channel_session_id, channel, status, is_group,
         unread_count_for_assignee, metadata)
      values (p_org, v_contact, v_session, 'whatsapp', 'closed', false, 0,
              jsonb_build_object('importada_do_historico', true))
      on conflict (organization_id, contact_id, channel_session_id) where is_group = false
      do update set updated_at = public.conversations.updated_at
      returning id into v_conv;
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
        (p_org, v_conv, v_session, v_contact, m.external_id,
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
notify pgrst, 'reload schema';
