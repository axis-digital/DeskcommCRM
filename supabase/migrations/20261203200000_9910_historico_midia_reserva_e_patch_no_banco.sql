-- manifest: **(Fork Axis) A drenagem da mídia do histórico reserva as linhas no banco, escreve por patch e respeita um teto diário (revisão do PR #88).** Quatro funções só para `service_role`: `fn_historico_reservar_midias` (lê as pendentes DO BANCO, só de canal `WORKING` e empresa `active`, uma por canal de cada vez, e as reserva por 5 min com `for update skip locked`, então um canal parado não trava as outras empresas e duas execuções do cron não baixam a mesma mídia), `fn_historico_aplicar_midia` e `fn_historico_contar_tentativa` (patch `metadata || patch` guardado pelo estado esperado: linha anonimizada ou já resolvida durante o download não é regravada) e `fn_historico_midias_do_dia` (volume pedido nas últimas 24 h, para o teto diário). Um índice parcial em `event_log` só para os pedidos do histórico. Nenhuma coluna nova. Número 9910 na faixa do fork. Gate: `tests/invariants/historico-midia-pendente.test.ts`.
-- 9910 (fork Axis) — reserva, patch e teto diário da mídia do histórico.
--
-- Por que o banco e não o TypeScript: a leitura global com filtro em memória deixava o
-- canal parado "na frente" (as 50 mais novas de um canal em SCAN_QR esvaziavam o lote de
-- todas as empresas), e ler-modificar-escrever o `metadata` ressuscitava o que a LGPD
-- apagou durante um download de 15 s. As quatro funções fecham isso onde há a transação.

-- Os pedidos de persistência do histórico, para o teto diário contar sem varrer o event_log.
create index if not exists event_log_midia_historico_idx
  on public.event_log (created_at desc)
  where event_type = 'media.persist_requested'
    and (metadata ->> 'source') = 'historico_importado';

-- Quantos pedidos de mídia do histórico saíram nas últimas 24 h (a instalação inteira).
create or replace function public.fn_historico_midias_do_dia() returns int
language sql
stable
security definer
set search_path = public
as $$
  select count(*)::int
    from public.event_log
   where event_type = 'media.persist_requested'
     and (metadata ->> 'source') = 'historico_importado'
     and created_at > now() - interval '24 hours';
$$;

revoke all on function public.fn_historico_midias_do_dia() from public, anon, authenticated;
grant execute on function public.fn_historico_midias_do_dia() to service_role;

-- Reserva até `p_lote` mídias `pendente`, as mais novas de cada canal, uma de cada canal
-- por vez (round-robin): só canal `WORKING` de empresa `active`. A reserva é
-- `metadata.reservada_ate` (padrão 5 min); passada, a linha volta à fila sozinha, então
-- o processo que morreu no meio não prende a mídia. `for update skip locked` faz duas
-- execuções simultâneas receberem linhas diferentes.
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
    select s.id as sessao_id, s.organization_id as org_id
      from public.channel_sessions s
      join public.organizations o on o.id = s.organization_id and o.status = 'active'
     where s.status = 'WORKING'
  ),
  candidatas as (
    select x.mid, x.sent_at, x.rn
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
     order by c.rn, c.sent_at desc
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

-- Aplica o veredito numa mídia do histórico por PATCH (`metadata || patch`), só se a linha
-- ainda estiver no estado esperado (`p_de`, padrão `pendente`) e ainda for do histórico:
-- linha anonimizada (metadata zerado), já solicitada ou já guardada não é regravada.
-- Solta a reserva. `p_limpar_url` desfaz o `media_url` (rollback de um pedido que não saiu).
create or replace function public.fn_historico_aplicar_midia(
  p_org uuid,
  p_id uuid,
  p_de text,
  p_patch jsonb,
  p_media_url text default null,
  p_limpar_url boolean default false
) returns boolean
language plpgsql
security definer
set search_path = public
as $$
declare
  v_n int;
begin
  update public.messages m
     set metadata = (m.metadata - 'reservada_ate') || coalesce(p_patch, '{}'::jsonb),
         media_url = case
           when coalesce(p_limpar_url, false) then null
           when p_media_url is not null then p_media_url
           else m.media_url end
   where m.id = p_id
     and m.organization_id = p_org
     and (m.metadata ->> 'media_status') = coalesce(p_de, 'pendente')
     and (m.metadata ->> 'historico_importado') = 'true';
  get diagnostics v_n = row_count;
  return v_n > 0;
end;
$$;

revoke all on function public.fn_historico_aplicar_midia(uuid, uuid, text, jsonb, text, boolean) from public, anon, authenticated;
grant execute on function public.fn_historico_aplicar_midia(uuid, uuid, text, jsonb, text, boolean) to service_role;

-- Conta UMA tentativa sem veredito (`tentativas_midia`) ou UM tempo esgotado
-- (`timeouts_midia`) e, ao chegar em `p_limite`, vira `indisponivel`. Atômico e guardado
-- pelo estado `pendente`. Devolve o status que a linha ficou, ou null se nada casou.
create or replace function public.fn_historico_contar_tentativa(
  p_org uuid,
  p_id uuid,
  p_chave text,
  p_limite int
) returns text
language plpgsql
security definer
set search_path = public
as $$
declare
  v_status text;
begin
  if p_chave is null or p_chave not in ('tentativas_midia', 'timeouts_midia') then
    raise exception 'historico_midia_chave_invalida' using errcode = '22023';
  end if;
  update public.messages m
     set metadata = (m.metadata - 'reservada_ate')
           || jsonb_build_object(p_chave, coalesce((m.metadata ->> p_chave)::int, 0) + 1)
           || case
                when coalesce((m.metadata ->> p_chave)::int, 0) + 1 >= greatest(coalesce(p_limite, 3), 1)
                  then jsonb_build_object('media_status', 'indisponivel')
                else '{}'::jsonb end
   where m.id = p_id
     and m.organization_id = p_org
     and (m.metadata ->> 'media_status') = 'pendente'
     and (m.metadata ->> 'historico_importado') = 'true'
  returning m.metadata ->> 'media_status' into v_status;
  return v_status;
end;
$$;

revoke all on function public.fn_historico_contar_tentativa(uuid, uuid, text, int) from public, anon, authenticated;
grant execute on function public.fn_historico_contar_tentativa(uuid, uuid, text, int) to service_role;

notify pgrst, 'reload schema';
