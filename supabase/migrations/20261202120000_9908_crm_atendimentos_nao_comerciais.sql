-- manifest: CRM → Atendimentos: categoria do atendimento não comercial e demanda exclusiva por negócio, com classificar/restaurar/atualizar atômicos (lead + demanda + cancelamento de cadência) só para service_role.
-- O negócio classificado como não comercial continua sendo o MESMO registro (id, contato,
-- responsável, valor, etapa e status intactos). A demanda `crm_nao_comercial` é a fila de
-- acompanhamento dele: no máximo uma por negócio, sem escrita direta pela sessão.

-- ── Categoria (vocabulário fechado, mas nullable: legado e integrações antigas ficam sem) ──
-- A 9414 já criou as três colunas do não comercial; repetir com `if not exists`
-- mantém este arquivo aplicável sobre um banco que só recebeu o baseline antigo.
alter table public.crm_leads
  add column if not exists nao_comercial_em timestamptz,
  add column if not exists nao_comercial_motivo text,
  add column if not exists nao_comercial_por uuid;
alter table public.crm_leads
  add column if not exists nao_comercial_tipo text;

do $x$ begin
  alter table public.crm_leads drop constraint if exists crm_leads_nao_comercial_tipo_valido;
  alter table public.crm_leads
    add constraint crm_leads_nao_comercial_tipo_valido check (
      nao_comercial_tipo is null
      or nao_comercial_tipo in ('informacao_geral', 'suporte', 'financeiro', 'outros')
    );
  alter table public.crm_leads drop constraint if exists crm_leads_nao_comercial_tipo_coerente;
  alter table public.crm_leads
    add constraint crm_leads_nao_comercial_tipo_coerente check (
      nao_comercial_tipo is null or nao_comercial_em is not null
    );
end $x$;

comment on column public.crm_leads.nao_comercial_tipo is
  'Motivo do atendimento não comercial (informacao_geral, suporte, financeiro, outros). null = legado sem categoria, exibido como Outros. Indicação NÃO é categoria: é origem de captação.';

-- ── Demanda exclusiva do CRM: origem e desfecho novos, um registro por negócio ──
do $x$ begin
  alter table public.demandas drop constraint if exists demandas_origem_check;
  alter table public.demandas
    add constraint demandas_origem_check check (
      origem in ('inbound', 'handoff', 'followup', 'manual', 'derivada', 'crm_nao_comercial')
    );
  alter table public.demandas drop constraint if exists demandas_desfecho_check;
  alter table public.demandas
    add constraint demandas_desfecho_check check (desfecho in (
      'resolvida', 'convertida', 'nao_procede', 'encerrada_pelo_cliente', 'perdida',
      'expirada_sem_resposta', 'reclassificada_comercial'
    ));
end $x$;

-- Antes do índice único: nenhuma linha anterior usa a origem nova, mas o apêndice do
-- baseline roda em bancos que já podem ter recebido a migration.
create unique index if not exists uq_demandas_crm_nao_comercial_lead
  on public.demandas (organization_id, lead_id)
  where origem = 'crm_nao_comercial';

-- O vínculo é provado no banco: contato e negócio da MESMA organização, e o contato
-- da demanda é o do negócio. FK sozinha não confere organização.
create or replace function public.fn_demanda_crm_vinculo()
returns trigger language plpgsql set search_path = public as $fn$
begin
  if new.origem <> 'crm_nao_comercial' then
    return new;
  end if;
  -- ON DELETE SET NULL do negócio (retenção/LGPD) precisa continuar possível.
  if tg_op = 'UPDATE' and new.lead_id is null then
    return new;
  end if;
  if new.lead_id is null
     or not exists (select 1 from public.crm_leads l
                     where l.id = new.lead_id and l.organization_id = new.organization_id)
     or not exists (select 1 from public.contacts c
                     where c.id = new.contact_id and c.organization_id = new.organization_id)
     -- Na criação o contato é o do negócio. Depois, a fusão de contatos repõe os dois
     -- lados em passos separados; só a organização continua sendo exigida.
     or (tg_op = 'INSERT' and not exists (select 1 from public.crm_leads l
                     where l.id = new.lead_id and l.contact_id is not distinct from new.contact_id))
  then
    raise exception 'atendimento_vinculo_invalido' using errcode = '23514';
  end if;
  return new;
end; $fn$;
revoke execute on function public.fn_demanda_crm_vinculo() from public, anon, authenticated;

drop trigger if exists trg_demanda_crm_vinculo on public.demandas;
create trigger trg_demanda_crm_vinculo
  before insert or update of contact_id, lead_id, origem on public.demandas
  for each row execute function public.fn_demanda_crm_vinculo();

-- A sessão LÊ (a policy tenant já existente) mas não escreve a demanda do CRM: toda
-- mudança passa pelas RPCs abaixo, que validam revisão, papel e cadência numa transação.
-- Policies RESTRITIVAS somam-se à permissiva e não alteram as demais origens.
drop policy if exists demandas_crm_nao_comercial_sem_insert on public.demandas;
create policy demandas_crm_nao_comercial_sem_insert on public.demandas
  as restrictive for insert to authenticated
  with check (origem <> 'crm_nao_comercial');
drop policy if exists demandas_crm_nao_comercial_sem_update on public.demandas;
create policy demandas_crm_nao_comercial_sem_update on public.demandas
  as restrictive for update to authenticated
  using (origem <> 'crm_nao_comercial') with check (origem <> 'crm_nao_comercial');
drop policy if exists demandas_crm_nao_comercial_sem_delete on public.demandas;
create policy demandas_crm_nao_comercial_sem_delete on public.demandas
  as restrictive for delete to authenticated
  using (origem <> 'crm_nao_comercial');

-- ── Classificar: lead + demanda + cadência numa transação ──
create or replace function public.fn_crm_atendimento_classificar(
  p_org uuid, p_lead uuid, p_motivo text, p_tipo text, p_actor uuid, p_expected_status text
) returns jsonb language plpgsql security definer set search_path = public as $fn$
declare
  l public.crm_leads;
  d public.demandas;
  dono uuid;
begin
  if p_tipo is not null and p_tipo not in ('informacao_geral', 'suporte', 'financeiro', 'outros') then
    raise exception 'atendimento_tipo_invalido' using errcode = '22023';
  end if;
  if p_motivo is null or length(btrim(p_motivo)) = 0 then
    raise exception 'atendimento_motivo_obrigatorio' using errcode = '22023';
  end if;
  select * into l from public.crm_leads where id = p_lead and organization_id = p_org;
  if not found then
    raise exception 'atendimento_not_found' using errcode = 'P0002';
  end if;
  if l.contact_id is not null then
    perform public.fn_service_lock(p_org, l.contact_id);
  end if;
  select * into l from public.crm_leads where id = p_lead and organization_id = p_org for update;
  select * into d from public.demandas
   where organization_id = p_org and lead_id = p_lead and origem = 'crm_nao_comercial';

  if l.nao_comercial_em is not null then
    return jsonb_build_object('lead', to_jsonb(l), 'demanda', case when d.id is null then null else to_jsonb(d) end, 'ja_estava', true);
  end if;
  if l.status is distinct from p_expected_status then
    raise exception 'atendimento_stale' using errcode = 'PT409';
  end if;

  update public.crm_leads
     set nao_comercial_em = clock_timestamp(),
         nao_comercial_motivo = btrim(p_motivo),
         nao_comercial_por = p_actor,
         nao_comercial_tipo = p_tipo
   where id = p_lead and organization_id = p_org
   returning * into l;

  -- Cadência é por contato, mas o vínculo ao negócio é o que decide: a outra
  -- oportunidade do mesmo contato continua sendo cobrada.
  update public.followup_enrollments
     set status = 'cancelled',
         cancel_reason = 'Negócio classificado como não comercial',
         completed_at = now(), next_eval_at = null, claimed_until = null
   where organization_id = p_org and lead_id = p_lead
     and status in ('active', 'waiting_reply', 'dormente', 'paused_handoff', 'paused_manual', 'coletando');

  -- Legado sem contato não ganha demanda fictícia: segue visível, sem registro.
  if l.contact_id is not null then
    dono := case when l.owner_kind = 'user' then l.owner_user_id else null end;
    dono := coalesce(dono, p_actor);
    if d.id is null then
      insert into public.demandas
        (organization_id, contact_id, lead_id, aberta_em, origem, assunto, estado,
         dono_kind, dono_user_id, proximo_passo)
      values (p_org, l.contact_id, p_lead, clock_timestamp(), 'crm_nao_comercial', btrim(p_motivo), 'aberta',
              'humano', dono, 'Iniciar o atendimento')
      returning * into d;
    else
      -- Reclassificação depois de restaurar: reabre o MESMO registro (índice único).
      update public.demandas
         set estado = 'aberta', desfecho = null, fechada_em = null, encerrada_por = null,
             assunto = btrim(p_motivo), dono_kind = 'humano', dono_user_id = dono,
             proximo_passo = 'Iniciar o atendimento', proximo_passo_em = null,
             revision = d.revision + 1, updated_at = clock_timestamp()
       where id = d.id and organization_id = p_org
       returning * into d;
    end if;
  end if;
  return jsonb_build_object('lead', to_jsonb(l), 'demanda', case when d.id is null then null else to_jsonb(d) end, 'ja_estava', false);
end; $fn$;

-- ── Restaurar: volta ao comercial, encerra a demanda, NÃO reativa cadência ──
create or replace function public.fn_crm_atendimento_restaurar(
  p_org uuid, p_lead uuid, p_actor uuid, p_expected_em timestamptz
) returns jsonb language plpgsql security definer set search_path = public as $fn$
declare
  l public.crm_leads;
  d public.demandas;
begin
  select * into l from public.crm_leads where id = p_lead and organization_id = p_org;
  if not found then
    raise exception 'atendimento_not_found' using errcode = 'P0002';
  end if;
  if l.contact_id is not null then
    perform public.fn_service_lock(p_org, l.contact_id);
  end if;
  select * into l from public.crm_leads where id = p_lead and organization_id = p_org for update;
  select * into d from public.demandas
   where organization_id = p_org and lead_id = p_lead and origem = 'crm_nao_comercial';

  if l.nao_comercial_em is null then
    return jsonb_build_object('lead', to_jsonb(l), 'demanda', case when d.id is null then null else to_jsonb(d) end, 'ja_estava', true);
  end if;
  -- Compare-and-set: só desfaz a classificação que a tela viu.
  if l.nao_comercial_em is distinct from p_expected_em then
    raise exception 'atendimento_stale' using errcode = 'PT409';
  end if;

  update public.crm_leads
     set nao_comercial_em = null, nao_comercial_motivo = null,
         nao_comercial_por = null, nao_comercial_tipo = null
   where id = p_lead and organization_id = p_org
   returning * into l;

  if d.id is not null and d.fechada_em is null then
    update public.demandas
       set estado = 'encerrada', desfecho = 'reclassificada_comercial',
           fechada_em = clock_timestamp(), encerrada_por = p_actor,
           proximo_passo = null, proximo_passo_em = null,
           revision = d.revision + 1, updated_at = clock_timestamp()
     where id = d.id and organization_id = p_org
     returning * into d;
  end if;
  return jsonb_build_object('lead', to_jsonb(l), 'demanda', case when d.id is null then null else to_jsonb(d) end, 'ja_estava', false);
end; $fn$;

-- ── Atualizar: etapa, próximo passo e datas, com revisão esperada ──
-- p_expected_revision = 0 provisiona a demanda de um legado que ganhou contato.
create or replace function public.fn_crm_atendimento_atualizar(
  p_org uuid, p_lead uuid, p_actor uuid, p_expected_revision bigint, p_patch jsonb
) returns jsonb language plpgsql security definer set search_path = public as $fn$
declare
  l public.crm_leads;
  d public.demandas;
  novo_estado text;
  novo_passo text;
  novo_passo_em timestamptz;
  novo_prazo timestamptz;
  resolvendo boolean;
  provisionada boolean := false;
begin
  if p_patch is null or jsonb_typeof(p_patch) <> 'object' then
    raise exception 'atendimento_patch_invalido' using errcode = '22023';
  end if;
  if exists (select 1 from jsonb_object_keys(p_patch) k
              where k not in ('estado', 'proximo_passo', 'proximo_passo_em', 'prazo_em')) then
    raise exception 'atendimento_patch_invalido' using errcode = '22023';
  end if;
  if p_patch ? 'estado' and (p_patch->>'estado') not in ('aberta', 'em_atendimento', 'aguardando_cliente', 'resolvida') then
    raise exception 'atendimento_estado_invalido' using errcode = '22023';
  end if;

  select * into l from public.crm_leads where id = p_lead and organization_id = p_org;
  if not found then
    raise exception 'atendimento_not_found' using errcode = 'P0002';
  end if;
  if l.contact_id is not null then
    perform public.fn_service_lock(p_org, l.contact_id);
  end if;
  select * into l from public.crm_leads where id = p_lead and organization_id = p_org for update;
  if l.nao_comercial_em is null then
    raise exception 'atendimento_stale' using errcode = 'PT409';
  end if;
  select * into d from public.demandas
   where organization_id = p_org and lead_id = p_lead and origem = 'crm_nao_comercial'
   for no key update;

  if d.id is null then
    if p_expected_revision <> 0 then
      raise exception 'atendimento_stale' using errcode = 'PT409';
    end if;
    if l.contact_id is null then
      raise exception 'atendimento_sem_contato' using errcode = '22023';
    end if;
    insert into public.demandas
      (organization_id, contact_id, lead_id, aberta_em, origem, assunto, estado,
       dono_kind, dono_user_id, proximo_passo)
    values (p_org, l.contact_id, p_lead, clock_timestamp(), 'crm_nao_comercial', l.nao_comercial_motivo, 'aberta',
            'humano', coalesce(case when l.owner_kind = 'user' then l.owner_user_id end, p_actor),
            'Iniciar o atendimento')
    returning * into d;
    provisionada := true;
  elsif d.revision <> p_expected_revision then
    raise exception 'atendimento_stale' using errcode = 'PT409';
  end if;

  novo_estado := coalesce(p_patch->>'estado', case when d.estado = 'encerrada' then 'aberta' else d.estado end);
  resolvendo := novo_estado = 'resolvida';
  novo_passo := case
    when resolvendo then null
    when p_patch ? 'proximo_passo' then btrim(p_patch->>'proximo_passo')
    else coalesce(d.proximo_passo, 'Retomar o atendimento') end;
  novo_passo_em := case
    when resolvendo then null
    when p_patch ? 'proximo_passo_em' then (p_patch->>'proximo_passo_em')::timestamptz
    else d.proximo_passo_em end;
  novo_prazo := case when p_patch ? 'prazo_em' then (p_patch->>'prazo_em')::timestamptz else d.prazo_em end;

  if not provisionada
     and (d.estado, d.proximo_passo, d.proximo_passo_em, d.prazo_em)
         is not distinct from (novo_estado, novo_passo, novo_passo_em, novo_prazo) then
    return jsonb_build_object('lead', to_jsonb(l), 'demanda', to_jsonb(d), 'ja_estava', true);
  end if;

  update public.demandas
     set estado = novo_estado,
         proximo_passo = novo_passo, proximo_passo_em = novo_passo_em, prazo_em = novo_prazo,
         desfecho = case when resolvendo then 'resolvida' else null end,
         fechada_em = case when resolvendo then clock_timestamp() else null end,
         encerrada_por = case when resolvendo then p_actor else null end,
         revision = d.revision + 1, updated_at = clock_timestamp()
   where id = d.id and organization_id = p_org
   returning * into d;
  return jsonb_build_object('lead', to_jsonb(l), 'demanda', case when d.id is null then null else to_jsonb(d) end, 'ja_estava', false);
end; $fn$;

-- ⚠️ As DUAS origens de EXECUTE (doutrina de migrations, item 9): PUBLIC (padrão do Postgres)
-- e o grant direto a anon do ALTER DEFAULT PRIVILEGES do baseline.
revoke execute on function public.fn_crm_atendimento_classificar(uuid, uuid, text, text, uuid, text) from public, anon, authenticated;
revoke execute on function public.fn_crm_atendimento_restaurar(uuid, uuid, uuid, timestamptz) from public, anon, authenticated;
revoke execute on function public.fn_crm_atendimento_atualizar(uuid, uuid, uuid, bigint, jsonb) from public, anon, authenticated;
grant execute on function public.fn_crm_atendimento_classificar(uuid, uuid, text, text, uuid, text) to service_role;
grant execute on function public.fn_crm_atendimento_restaurar(uuid, uuid, uuid, timestamptz) to service_role;
grant execute on function public.fn_crm_atendimento_atualizar(uuid, uuid, uuid, bigint, jsonb) to service_role;

-- ── Backfill idempotente: legado classificado COM contato ganha a sua demanda ──
insert into public.demandas
  (organization_id, contact_id, lead_id, aberta_em, origem, assunto, estado, dono_kind, dono_user_id, proximo_passo)
select l.organization_id, l.contact_id, l.id, l.nao_comercial_em, 'crm_nao_comercial', l.nao_comercial_motivo, 'aberta',
       case when coalesce(case when l.owner_kind = 'user' then l.owner_user_id end, l.nao_comercial_por) is not null
            then 'humano' else 'ia' end,
       coalesce(case when l.owner_kind = 'user' then l.owner_user_id end, l.nao_comercial_por),
       'Iniciar o atendimento'
  from public.crm_leads l
 where l.nao_comercial_em is not null
   and l.contact_id is not null
   and not exists (
     select 1 from public.demandas d
      where d.organization_id = l.organization_id and d.lead_id = l.id and d.origem = 'crm_nao_comercial'
   )
on conflict do nothing;

-- ── Realtime: a tela de atendimentos assina `demandas` ──
-- Sem a tabela na publicação o canal sobe e nunca entrega evento; a fila só
-- mudaria no reload. `tests/unit/realtime-assinatura-tem-publicacao.test.ts`.
do $realtime$ begin
  if exists (select 1 from pg_publication where pubname = 'supabase_realtime')
     and not exists (
       select 1 from pg_publication_tables
        where pubname = 'supabase_realtime' and schemaname = 'public' and tablename = 'demandas'
     ) then
    alter publication supabase_realtime add table public.demandas;
  end if;
end $realtime$;

notify pgrst, 'reload schema';
