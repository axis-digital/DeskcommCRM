-- manifest: **(Fork Axis) A importação do histórico ao parear passa a deixar imagem e áudio `pendente` para o cron baixar (#87).** `fn_importar_historico_wa` gravava imagem e áudio sem arquivo e sem marca: nada pedia a mídia depois, e a importação manual pulava essas linhas por usarem outra chave (`importada_do_historico`). Agora a linha de `image`/`audio` nasce com `metadata.historico_importado = "true"` e `media_status = "pendente"` (mantendo `importada_do_historico` e guardando `waha_chat_id`), o que a deixa elegível ao laço de mídia e faz o worker pular a derivação paga. O download NÃO acontece aqui: o cron `historico-import` drena as pendentes em lote pequeno. Para o backfill opt-in dos já importados entram `fn_historico_marcar_midias_pendentes` (marca um lote dentro da janela) e `fn_historico_somar_midias` (soma as métricas na última importação do canal), dois índices parciais pequenos (só linhas pendentes ou candidatas) e nenhuma coluna nova. Número 9909 na faixa do fork. Gates: `tests/invariants/historico-midia-pendente.test.ts` e `tests/invariants/importacao-de-historico-wa-nao-dispara-efeitos.test.ts`.
-- 9909 (fork Axis) — histórico importado com mídia pendente.
--
-- Por que a marca vem do banco e não do TypeScript: o lote que chega aqui sai de
-- `lib/waha/historico.ts` e não carrega a mídia (o WAHA só entrega o arquivo por
-- um pedido à parte). A função é o único ponto que sabe o `type` de cada linha ao
-- gravá-la, então é ela que declara "falta baixar". Ver o #87.
--
-- Duas marcas, uma intenção: `importada_do_historico` (0900) segue valendo para
-- quem já lia; `historico_importado` é a chave que o worker de mídia
-- (`workers/media-persist-worker.ts`) e as políticas de notificação leem para NÃO
-- derivar (transcrição, visão) nem avisar sobre mensagem de meses atrás. Sem as
-- duas juntas, pedir a persistência da mídia acordaria a derivação paga.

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
    v_tipo := coalesce(m.type, 'text');
    v_metadata := jsonb_build_object('raw_type', m.raw_type, 'importada_do_historico', true,
                                     'fromMe', m.direction = 'outbound');
    if v_tipo in ('image', 'audio') then
      v_metadata := v_metadata || jsonb_build_object(
        'historico_importado', 'true',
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

-- Índice parcial das PENDENTES (por canal, para a reserva da 9910 ler as mais novas de cada
-- canal sem varrer as dos outros): o cron lê "as mais novas pendentes" a cada minuto e
-- o portão do cron pergunta se existe alguma. Só entram linhas `pendente`, que são
-- poucas (a drenagem as esvazia): o índice nasce quase vazio.
create index if not exists messages_midia_historico_pendente_idx
  on public.messages (channel_session_id, sent_at desc)
  where (metadata ->> 'media_status') = 'pendente'
    and (metadata ->> 'historico_importado') = 'true';

-- Índice parcial dos CANDIDATOS ao backfill (histórico já importado, sem arquivo e
-- sem marca de mídia). Sai da lista à medida que o backfill marca `pendente`.
create index if not exists messages_midia_historico_candidata_idx
  on public.messages (organization_id, sent_at desc)
  where type in ('image', 'audio')
    and (metadata ->> 'importada_do_historico') = 'true'
    and media_url is null
    and media_storage_path is null
    and (metadata ->> 'media_status') is null;

-- Backfill: marca como `pendente` até `p_limite` linhas importadas da organização,
-- da mais nova para a mais antiga, dentro da janela (`sent_at >= p_desde`). Só
-- escreve a marca; quem baixa é o cron. O teto de 5000 por chamada é do banco, não
-- de quem chama.
create or replace function public.fn_historico_marcar_midias_pendentes(
  p_org uuid,
  p_desde timestamptz,
  p_limite int
) returns int
language plpgsql
security definer
set search_path = public
as $$
declare
  v_marcadas int := 0;
begin
  if p_org is null or p_desde is null or p_limite is null or p_limite < 1 then
    return 0;
  end if;
  with alvo as (
    select id
      from public.messages
     where organization_id = p_org
       and type in ('image', 'audio')
       and (metadata ->> 'importada_do_historico') = 'true'
       and media_url is null
       and media_storage_path is null
       and (metadata ->> 'media_status') is null
       and sent_at >= p_desde
     order by sent_at desc
     limit least(p_limite, 5000)
       for update skip locked
  )
  update public.messages m
     set metadata = m.metadata
           || jsonb_build_object('historico_importado', 'true', 'media_status', 'pendente')
    from alvo
   where m.id = alvo.id
     and m.organization_id = p_org;
  get diagnostics v_marcadas = row_count;
  return v_marcadas;
end;
$$;

revoke all on function public.fn_historico_marcar_midias_pendentes(uuid, timestamptz, int) from public, anon, authenticated;
grant execute on function public.fn_historico_marcar_midias_pendentes(uuid, timestamptz, int) to service_role;

-- Soma, de forma atômica, as mídias que o cron resolveu na ÚLTIMA importação do
-- canal que não está `rodando` (a rodada em andamento grava os próprios totais e
-- sobrescreveria a soma). Sem importação elegível, não faz nada: as métricas
-- ficam só na resposta e no log do cron.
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
  update public.importacoes_de_historico i
     set midias_baixadas = i.midias_baixadas + greatest(coalesce(p_baixadas, 0), 0),
         midias_indisponiveis = i.midias_indisponiveis + greatest(coalesce(p_indisponiveis, 0), 0)
   where i.id = (
     select x.id from public.importacoes_de_historico x
      where x.organization_id = p_org
        and x.channel_session_id = p_session
        and x.status <> 'rodando'
      order by x.created_at desc
      limit 1
   )
     and i.organization_id = p_org;
end;
$$;

revoke all on function public.fn_historico_somar_midias(uuid, uuid, int, int) from public, anon, authenticated;
grant execute on function public.fn_historico_somar_midias(uuid, uuid, int, int) to service_role;

notify pgrst, 'reload schema';
