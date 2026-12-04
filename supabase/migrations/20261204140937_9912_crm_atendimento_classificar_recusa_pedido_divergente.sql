-- manifest: CRM → Atendimentos: classificar recusa com 409 (atendimento_stale) o pedido DIVERGENTE de quem perdeu a corrida pela trava, em vez de devolver ja_estava; repetição idêntica segue idempotente (forward-fix da 9908)
-- Achado HIGH da revisão independente do PR #86: duas pessoas liam o negócio como comercial; a
-- primeira classificava como suporte, a segunda pedia financeiro e, depois da trava, recebia
-- sucesso `ja_estava` com motivo e categoria que NÃO eram os dela. A 9908 já foi aplicada, então
-- a correção é uma migration nova (create or replace) e o mesmo bloco no apêndice do baseline.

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
    -- Quem chega DEPOIS da trava com outro motivo ou outra categoria perdeu a corrida: a
    -- classificação que vale é a da primeira pessoa, e a tela dele precisa reler. Só a
    -- repetição IDÊNTICA (duplo clique, retentativa) é idempotente.
    if l.nao_comercial_motivo is distinct from btrim(p_motivo)
       or l.nao_comercial_tipo is distinct from p_tipo then
      raise exception 'atendimento_stale' using errcode = 'PT409';
    end if;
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
revoke execute on function public.fn_crm_atendimento_classificar(uuid, uuid, text, text, uuid, text) from public, anon, authenticated;
grant execute on function public.fn_crm_atendimento_classificar(uuid, uuid, text, text, uuid, text) to service_role;
