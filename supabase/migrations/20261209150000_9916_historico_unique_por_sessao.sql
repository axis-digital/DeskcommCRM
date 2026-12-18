-- manifest: Forward-fix do merge da upstream v1.142.0: a importação de histórico do WhatsApp (`fn_importar_historico_wa`) passa a usar o unique de `messages` por sessão (migration 9633: `messages_org_session_external_id_unique`) e a dedup por external_id fica na sessão importada. Sem isto o `set constraints` da 9914 aponta para a chave antiga, que a 9633 removeu, e toda importação falha com `constraint does not exist`.
-- Só o nome da constraint e o escopo da dedup mudam em relação à 9914; o resto do corpo é o dela.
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
  set constraints public.messages_org_session_external_id_unique immediate;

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

    -- `messages_org_session_external_id_unique` é DEFERRABLE, e `on conflict` não aceita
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
      select 1 from public.messages
       where organization_id = p_org and channel_session_id = v_session and external_id = m.external_id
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
