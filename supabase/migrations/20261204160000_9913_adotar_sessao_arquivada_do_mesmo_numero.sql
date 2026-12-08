-- manifest: Canais WhatsApp → reconectar o MESMO número depois de excluir o canal reaproveita a sessão arquivada (mesma linha, mesmo histórico) em vez de abrir uma sessão nova e duplicar as conversas
-- Defeito (uma instalação em produção, 2026-12-03): excluir um canal WAHA o arquiva (`archived_at`), porque conversations e
-- messages o referenciam com ON DELETE RESTRICT. Reconectar insere uma `channel_sessions` NOVA, e como a
-- conversa é única por (organização, contato, channel_session_id), cada contato ganhou uma conversa
-- gêmea na sessão nova. O número só é conhecido no pareamento (QR), depois da reserva, então o
-- reaproveitamento acontece quando a rota de saúde observa o número — e passa por esta função.
--
-- O que ela faz: a sessão NOVA (vazia, sem número) cede a identidade de transporte (nome da sessão no
-- WAHA, token e segredo do webhook, status) à sessão ARQUIVADA do mesmo número, que volta a ser a linha
-- viva e leva o histórico, o roteador, o agente e as configurações que já tinha. A nova vira lápide
-- (arquivada, com nome e token descartáveis, `metadata.adotada_por`) para o id que a tela ainda segura
-- continuar resolvendo — nada é apagado.
--
-- Recusa (devolve NULL, sem efeito): nova com número, nova arquivada, nova com conversa/mensagem/
-- importação, arquivada de outro provider ou de outro número, ou número já ocupado por canal ativo.
-- Função só do servidor; o filtro de organização está nos parâmetros e em todo WHERE.

create or replace function public.fn_adotar_sessao_arquivada(p_org uuid, p_nova uuid, p_numero text)
returns uuid language plpgsql security definer set search_path = public as $fn$
declare
  nova public.channel_sessions;
  velha public.channel_sessions;
begin
  if p_org is null or p_nova is null or p_numero is null or btrim(p_numero) = '' then
    return null;
  end if;

  perform pg_advisory_xact_lock(hashtextextended(p_org::text, 2282));

  select * into nova from public.channel_sessions
   where organization_id = p_org and id = p_nova and provider = 'waha'
     and archived_at is null and phone_number is null
   for update;
  if not found then return null; end if;

  -- Sessão que já tem vida própria não é lápide: não adota (a mescla é outro procedimento).
  if exists (select 1 from public.conversations where organization_id = p_org and channel_session_id = nova.id)
     or exists (select 1 from public.messages where organization_id = p_org and channel_session_id = nova.id)
     or exists (select 1 from public.importacoes_de_historico where organization_id = p_org and channel_session_id = nova.id)
  then return null; end if;

  select * into velha from public.channel_sessions
   where organization_id = p_org and provider = 'waha' and phone_number = p_numero
     and archived_at is not null and id <> nova.id
   order by archived_at desc, id
   limit 1
   for update;
  if not found then return null; end if;

  -- Número já vivo em outro canal ativo: deixa a trava de número único falar na rota.
  if exists (select 1 from public.channel_sessions
              where organization_id = p_org and phone_number = p_numero and archived_at is null) then
    return null;
  end if;

  -- 1) A nova vira lápide (libera nome e token, que são UNIQUE) e sai da contagem de canais ativos.
  update public.channel_sessions
     set waha_session_name = 'adotada_' || replace(gen_random_uuid()::text, '-', ''),
         webhook_path_token = replace(gen_random_uuid()::text, '-', ''),
         archived_at = now(),
         status = 'STOPPED',
         status_reason = 'adotada_por_sessao_arquivada',
         metadata = nova.metadata || jsonb_build_object('adotada_por', velha.id),
         updated_at = now()
   where organization_id = p_org and id = nova.id;

  -- 2) A arquivada assume o transporte e volta a viver. `disabled` cai: quem reconectou quer o canal ligado.
  update public.channel_sessions
     set waha_session_name = nova.waha_session_name,
         webhook_path_token = nova.webhook_path_token,
         webhook_secret_encrypted = nova.webhook_secret_encrypted,
         engine = nova.engine,
         status = nova.status,
         status_reason = null,
         last_status_change_at = now(),
         consecutive_health_fails = 0,
         archived_at = null,
         metadata = (velha.metadata - 'disabled')
                    || case when nova.metadata ? 'guardar_historico'
                            then jsonb_build_object('guardar_historico', nova.metadata -> 'guardar_historico')
                            else '{}'::jsonb end,
         updated_at = now()
   where organization_id = p_org and id = velha.id;

  -- 3) O recibo de conexão passa a apontar para a linha viva (o replay da chave idempotente devolve ela).
  update public.channel_connection_requests set channel_session_id = velha.id
   where organization_id = p_org and channel_session_id = nova.id;

  return velha.id;
exception when unique_violation then
  -- Corrida com outro pareamento do mesmo número: a transação inteira desfaz e a rota segue sem adotar.
  return null;
end;
$fn$;

revoke all on function public.fn_adotar_sessao_arquivada(uuid, uuid, text) from public, anon, authenticated;
grant execute on function public.fn_adotar_sessao_arquivada(uuid, uuid, text) to service_role;

notify pgrst, 'reload schema';
