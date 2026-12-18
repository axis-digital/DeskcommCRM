-- manifest: O pareamento enfileira o histórico no banco e o cron existente retoma as passagens após reinício, sem timers nem IDs de sessão retidos no processo

alter table public.importacoes_de_historico
  add column if not exists pareamento_estado jsonb not null default '{}'::jsonb;
alter table public.importacoes_de_historico
  drop constraint if exists importacoes_de_historico_origem_check;
alter table public.importacoes_de_historico
  add constraint importacoes_de_historico_origem_check check (origem in ('manual', 'queda', 'pareamento'));

-- O tipo novo não existia sob o CHECK anterior: não há duplicatas legadas a corrigir.
create unique index if not exists importacoes_de_historico_pareamento_ativo_idx
  on public.importacoes_de_historico(organization_id, channel_session_id)
  where origem = 'pareamento' and status in ('aguardando', 'rodando');

create or replace function public.fn_agendar_historico_do_pareamento(
  p_org uuid, p_sessao uuid, p_status text, p_dias integer
) returns boolean language plpgsql security definer set search_path = public as $fn$
declare
  v_id uuid;
  v_sessao public.channel_sessions;
  v_marca timestamptz;
begin
  if p_org is null or p_sessao is null or p_dias is null or p_dias <= 0
     or p_status is null or p_status not in ('SCAN_QR_CODE', 'WORKING') then return false; end if;
  perform pg_advisory_xact_lock(hashtextextended(p_org::text, 2282));
  v_id := public.fn_confirmar_identidade_canal(p_org, p_sessao, null);
  select * into strict v_sessao from public.channel_sessions
    where organization_id = p_org and id = v_id for update;
  if v_sessao.provider <> 'waha' then return false; end if;
  if p_status = 'SCAN_QR_CODE' then
    update public.channel_sessions
       set metadata = metadata || jsonb_build_object('historico_pareamento_em', now()), updated_at = now()
     where organization_id = p_org and id = v_id;
    return false;
  end if;
  begin
    -- Só a identidade canônica é autoridade; uma lápide pode conter dado antigo.
    v_marca := (v_sessao.metadata ->> 'historico_pareamento_em')::timestamptz;
  exception when invalid_datetime_format or datetime_field_overflow then
    v_marca := null;
  end;
  if v_marca is null then return false; end if;
  if v_marca < now() - interval '30 minutes'
     or coalesce(v_sessao.metadata -> 'guardar_historico', 'false'::jsonb) <> 'true'::jsonb then
    update public.channel_sessions set metadata = metadata - 'historico_pareamento_em'
      where organization_id = p_org and id in (p_sessao, v_id);
    return false;
  end if;
  if exists(select 1 from public.importacoes_de_historico
            where organization_id = p_org and channel_session_id = v_id
              and origem = 'pareamento' and status in ('aguardando', 'rodando')) then
    update public.channel_sessions set metadata = metadata - 'historico_pareamento_em'
      where organization_id = p_org and id in (p_sessao, v_id);
    return false;
  end if;
  insert into public.importacoes_de_historico
    (organization_id, channel_session_id, status, dias, desde, ate, escopo, origem,
     pareamento_estado, cursor)
  values
    (p_org, v_id, 'aguardando', null, now() - make_interval(days => least(p_dias, 3650)), now(),
     'todos', 'pareamento', jsonb_build_object('proxima_em', now() + interval '90 seconds',
       'passagens', 0, 'quietas', 0, 'erros', 0, 'gravadas_no_inicio', 0), '{}'::jsonb);
  -- O marcador só desaparece no MESMO commit que cria o trabalho durável.
  update public.channel_sessions set metadata = metadata - 'historico_pareamento_em'
    where organization_id = p_org and id in (p_sessao, v_id);
  return true;
end;
$fn$;

create or replace function public.fn_preparar_historico_do_pareamento(p_org uuid)
returns integer language plpgsql security definer set search_path = public as $fn$
declare
  v_job public.importacoes_de_historico;
  v_id uuid;
  v_total integer := 0;
begin
  if p_org is null then return 0; end if;
  perform pg_advisory_xact_lock(hashtextextended(p_org::text, 2282));
  -- O processo pode morrer entre salvar o fim da passagem e reagendá-la.
  -- A intenção fica no estado separado do cursor e a próxima batida a conclui.
  for v_job in select * from public.importacoes_de_historico
    where organization_id = p_org and origem = 'pareamento' and status in ('concluida', 'erro')
      and pareamento_estado -> 'passagem_em_andamento' = 'true'::jsonb
    order by created_at for update
  loop
    perform public.fn_finalizar_passagem_do_pareamento(p_org, v_job.id);
  end loop;
  for v_job in select * from public.importacoes_de_historico
    where organization_id = p_org and origem = 'pareamento' and status = 'aguardando'
      and coalesce((pareamento_estado ->> 'proxima_em')::timestamptz, created_at) <= now()
    order by created_at for update
  loop
    begin
      v_id := public.fn_confirmar_identidade_canal(p_org, v_job.channel_session_id, null);
    exception when others then
      if sqlerrm like '%channel_session_archived%' or sqlerrm like '%channel_identity_invalid%' then
        update public.importacoes_de_historico set status = 'cancelada', erro = 'canal_arquivado', updated_at = now()
          where organization_id = p_org and id = v_job.id;
        continue;
      end if;
      raise;
    end;
    if not exists(select 1 from public.channel_sessions where organization_id = p_org and id = v_id
         and archived_at is null and metadata -> 'guardar_historico' = 'true'::jsonb) then
      update public.importacoes_de_historico set status = 'cancelada', erro = 'acervo_desligado', updated_at = now()
        where organization_id = p_org and id = v_job.id;
      continue;
    end if;
    if exists(select 1 from public.importacoes_de_historico
              where organization_id = p_org and channel_session_id = v_id
                and status = 'rodando' and id <> v_job.id) then continue; end if;
    update public.importacoes_de_historico
       set channel_session_id = v_id, status = 'rodando', updated_at = now(),
           pareamento_estado = pareamento_estado || '{"passagem_em_andamento":true}'::jsonb
     where organization_id = p_org and id = v_job.id;
    v_total := v_total + 1;
  end loop;
  return v_total;
end;
$fn$;

create or replace function public.fn_finalizar_passagem_do_pareamento(p_org uuid, p_importacao uuid)
returns text language plpgsql security definer set search_path = public as $fn$
declare
  v_job public.importacoes_de_historico;
  v_passagens integer;
  v_quietas integer;
  v_erros integer;
  v_status text;
begin
  if p_org is null then raise exception 'historico_pareamento_nao_encontrado'; end if;
  perform pg_advisory_xact_lock(hashtextextended(p_org::text, 2282));
  select * into v_job from public.importacoes_de_historico
   where organization_id = p_org and id = p_importacao and origem = 'pareamento' for update;
  if not found then raise exception 'historico_pareamento_nao_encontrado'; end if;
  if v_job.status not in ('concluida', 'erro') then return v_job.status; end if;
  if v_job.pareamento_estado -> 'passagem_em_andamento' is distinct from 'true'::jsonb then
    return v_job.status;
  end if;
  v_passagens := coalesce((v_job.pareamento_estado ->> 'passagens')::integer, 0) + 1;
  v_erros := coalesce((v_job.pareamento_estado ->> 'erros')::integer, 0)
    + case when v_job.status = 'erro' then 1 else 0 end;
  v_quietas := case when v_job.status = 'concluida'
      and v_job.mensagens_gravadas = coalesce((v_job.pareamento_estado ->> 'gravadas_no_inicio')::integer, 0)
    then coalesce((v_job.pareamento_estado ->> 'quietas')::integer, 0) + 1 else 0 end;
  v_status := case when v_quietas >= 2 then 'concluida'
    when v_passagens >= 12 and v_job.status = 'erro' then 'erro'
    when v_passagens >= 12 then 'concluida' else 'aguardando' end;
  if v_status = 'aguardando' and exists (
    select 1 from public.importacoes_de_historico where organization_id = p_org
      and channel_session_id = v_job.channel_session_id and origem = 'pareamento'
      and status in ('aguardando', 'rodando') and id <> v_job.id
  ) then v_status := 'cancelada'; end if;
  update public.importacoes_de_historico
     set status = v_status,
         cursor = case when v_status = 'aguardando' and v_job.status = 'concluida' then '{}'::jsonb
           else cursor - 'trava_ate' end,
         pareamento_estado = jsonb_build_object('proxima_em', now() + interval '5 minutes',
           'passagens', v_passagens, 'quietas', v_quietas, 'erros', v_erros,
           'gravadas_no_inicio', case when v_job.status = 'erro'
             then coalesce((v_job.pareamento_estado ->> 'gravadas_no_inicio')::integer, 0)
             else mensagens_gravadas end,
           'passagem_em_andamento', false),
         updated_at = now()
   where organization_id = p_org and id = p_importacao;
  return v_status;
end;
$fn$;

revoke all on function public.fn_agendar_historico_do_pareamento(uuid, uuid, text, integer) from public, anon, authenticated;
grant execute on function public.fn_agendar_historico_do_pareamento(uuid, uuid, text, integer) to service_role;
revoke all on function public.fn_preparar_historico_do_pareamento(uuid) from public, anon, authenticated;
grant execute on function public.fn_preparar_historico_do_pareamento(uuid) to service_role;
revoke all on function public.fn_finalizar_passagem_do_pareamento(uuid, uuid) from public, anon, authenticated;
grant execute on function public.fn_finalizar_passagem_do_pareamento(uuid, uuid) to service_role;
notify pgrst, 'reload schema';
