/** A identidade do atendimento é permanente; nome/token do transporte são substituíveis. */
import type { SupabaseClient } from "@supabase/supabase-js";

import { audit } from "@/lib/audit";
import { sincronizarRecebimentoDeGrupos } from "@/lib/grupos/sincronizar-filtro";
import { numeroObservadoDaSessao } from "@/lib/channels/numero-observado";
import { getWahaClient, type WahaClient } from "@/lib/waha/client";
import type { WahaEnvelope } from "@/lib/waha/envelope";

export class ErroDeIdentidadeDoCanal extends Error {
  constructor(
    public readonly code: string,
    public readonly status: number = 503,
  ) {
    super(code);
    this.name = "ErroDeIdentidadeDoCanal";
  }
}

export interface SessaoIdentificada {
  id: string;
  organization_id: string;
  provider: string;
  waha_session_name: string;
  phone_number: string | null;
  display_name: string | null;
  status: string;
  metadata: Record<string, unknown>;
  updated_at: string;
  is_warmup_complete: boolean | null;
  warmup_started_at: string | null;
}

type Transporte = Pick<
  WahaClient,
  "getVerifiedSession" | "convergirConfigDaSessao" | "definirRecebimentoDeGrupos"
>;
const ERROS_DE_IDENTIDADE = [
  "channel_number_changed",
  "channel_history_conflict",
  "channel_session_archived",
  "channel_identity_invalid",
];

/** Somente texto controlado atravessa esta fronteira: erro SQL nunca é resposta ao usuário. */
function erroDaConfirmacao(error: { message?: string }): ErroDeIdentidadeDoCanal {
  const codigo = ERROS_DE_IDENTIDADE.find((code) => error.message?.includes(code));
  return new ErroDeIdentidadeDoCanal(codigo ?? "connection_identity_pending", codigo ? 409 : 503);
}

export function mensagemDaIdentidade(code: string): string {
  if (code === "channel_number_changed")
    return "O aparelho conectado tem outro número. Reconecte o número original ou crie uma conexão para esse aparelho; o histórico anterior foi preservado.";
  if (code === "channel_history_conflict")
    return "Este número tem mais de um vínculo de atendimento. O histórico foi preservado; peça ao administrador para revisar as conexões antes de continuar.";
  if (code === "channel_session_archived" || code === "channel_session_replaced")
    return "Esta conexão foi removida ou substituída. Atualize a lista de conexões para continuar.";
  if (code === "connection_configuration_pending")
    return "O histórico foi localizado, mas as configurações da conexão ainda não foram confirmadas. Tente novamente.";
  return "Não foi possível confirmar o vínculo deste número com o histórico. Tente novamente; seus atendimentos foram preservados.";
}

/** Resolve aliases e confirma número numa transação antes de qualquer escrita de atendimento. */
export async function confirmarIdentidadeDaSessao(
  admin: SupabaseClient,
  input: {
    organizationId: string;
    sessionId: string;
    numero?: string | null;
    transporte?: Transporte | null;
    requestId?: string;
    actorUserId?: string;
  },
): Promise<{ sessao: SessaoIdentificada; restaurou: boolean }> {
  let resposta;
  try {
    resposta = await admin.rpc("fn_confirmar_identidade_canal", {
      p_org: input.organizationId,
      p_sessao: input.sessionId,
      p_numero: input.numero ?? null,
    });
  } catch {
    throw new ErroDeIdentidadeDoCanal("connection_identity_pending");
  }
  if (resposta.error) throw erroDaConfirmacao(resposta.error);
  if (typeof resposta.data !== "string")
    throw new ErroDeIdentidadeDoCanal("connection_identity_pending");
  const { data, error } = await admin
    .from("channel_sessions")
    .select(
      "id, organization_id, provider, waha_session_name, phone_number, display_name, status, metadata, updated_at, is_warmup_complete, warmup_started_at",
    )
    .eq("organization_id", input.organizationId)
    .eq("id", resposta.data)
    .is("archived_at", null)
    .maybeSingle();
  if (error || !data || data.organization_id !== input.organizationId || data.provider !== "waha") {
    throw new ErroDeIdentidadeDoCanal("connection_identity_pending");
  }
  const sessao = { ...data, metadata: data.metadata ?? {} } as SessaoIdentificada;
  const restaurou = sessao.id !== input.sessionId;
  if (sessao.metadata.identidade_config_pendente === true) {
    const transporte = input.transporte ?? getWahaClient();
    if (!transporte) throw new ErroDeIdentidadeDoCanal("connection_configuration_pending");
    const guardar = sessao.metadata.guardar_historico;
    const opcoes = typeof guardar === "boolean" ? { guardarHistorico: guardar } : {};
    let aplicado = false;
    try {
      aplicado = await transporte.convergirConfigDaSessao(sessao.waha_session_name, opcoes);
      if (aplicado) {
        aplicado =
          (await sincronizarRecebimentoDeGrupos(
            admin,
            transporte.definirRecebimentoDeGrupos.bind(transporte),
            {
              organizationId: input.organizationId,
              channelSessionId: sessao.id,
              sessionRef: sessao.waha_session_name,
            },
          )) === "sincronizado";
      }
    } catch {
      aplicado = false;
    }
    if (!aplicado) throw new ErroDeIdentidadeDoCanal("connection_configuration_pending");
    const { identidade_config_pendente: _pendente, ...metadata } = sessao.metadata;
    // CAS: uma edição concorrente de configuração não é apagada pela confirmação.
    const escrita = await admin
      .from("channel_sessions")
      .update({ metadata })
      .eq("organization_id", input.organizationId)
      .eq("id", sessao.id)
      .eq("updated_at", sessao.updated_at)
      .select("id")
      .maybeSingle();
    if (escrita.error || !escrita.data)
      throw new ErroDeIdentidadeDoCanal("connection_configuration_pending");
    sessao.metadata = metadata;
    void audit({
      action: "channel.reactivated",
      actorUserId: input.actorUserId,
      organizationId: input.organizationId,
      resourceType: "channel_session",
      resourceId: sessao.id,
      requestId: input.requestId,
      metadata: { origin: "same_number", previous_channel_session_id: input.sessionId },
    });
  }
  return { sessao, restaurou };
}

/** Webhook e replay passam aqui: cache antigo não autoriza gravar numa sessão removida. */
export async function prepararSessaoDoEvento(
  admin: SupabaseClient,
  original: { id: string; organization_id: string; waha_session_name?: string | null },
  envelope: WahaEnvelope,
  transporte: Transporte | null = getWahaClient(),
  requestId?: string,
): Promise<SessaoIdentificada> {
  let { sessao } = await confirmarIdentidadeDaSessao(admin, {
    organizationId: original.organization_id,
    sessionId: original.id,
    transporte,
    requestId,
  });
  const conferirGeracao = () => {
    // A adoção renomeia a linha temporária. No replay, esse nome descartável
    // não descreve o transporte: só um envelope do transporte canônico permite
    // atravessar o alias já validado pela RPC no mesmo tenant.
    const aliasComTransporteAtual =
      original.id !== sessao.id && envelope.session === sessao.waha_session_name;
    if (
      (original.waha_session_name &&
        original.waha_session_name !== sessao.waha_session_name &&
        !aliasComTransporteAtual) ||
      (envelope.session && envelope.session !== sessao.waha_session_name)
    ) {
      throw new ErroDeIdentidadeDoCanal("channel_session_replaced", 409);
    }
    const piso = sessao.metadata.transporte_geracao_em;
    const timestamp = envelope.timestamp;
    if (typeof piso === "string" && typeof timestamp === "number" && Number.isFinite(timestamp)) {
      const emMs = timestamp < 1e11 ? timestamp * 1000 : timestamp;
      if (emMs < Date.parse(piso))
        throw new ErroDeIdentidadeDoCanal("channel_session_replaced", 409);
    }
  };
  conferirGeracao();
  const trabalhando =
    (envelope.event === "session.status" || envelope.event === "state.change") &&
    envelope.payload?.status?.toUpperCase() === "WORKING";
  const mensagem =
    envelope.event === "message" ||
    envelope.event === "message.any" ||
    envelope.event === "call.received";
  if (trabalhando || mensagem) {
    // O envelope já passou pelo HMAC antes deste boundary. Quando `me` falta,
    // consulta o aparelho: o status salvo pode pertencer ao pareamento anterior.
    const me =
      envelope.me && typeof envelope.me === "object"
        ? (envelope.me as Record<string, unknown>).id
        : null;
    let numero =
      mensagem && typeof me === "string"
        ? numeroObservadoDaSessao({ jid: me, statusAoVivo: "WORKING", gravado: null })
        : null;
    if (!numero) {
      if (!transporte) throw new ErroDeIdentidadeDoCanal("connection_identity_pending");
      try {
        const remote = await transporte.getVerifiedSession(sessao.waha_session_name);
        numero = numeroObservadoDaSessao({
          jid: typeof remote?.me?.id === "string" ? remote.me.id : null,
          statusAoVivo: remote?.status,
          gravado: null,
        });
      } catch {
        throw new ErroDeIdentidadeDoCanal("connection_identity_pending");
      }
    }
    if (!numero) throw new ErroDeIdentidadeDoCanal("connection_identity_pending");
    ({ sessao } = await confirmarIdentidadeDaSessao(admin, {
      organizationId: original.organization_id,
      sessionId: sessao.id,
      numero,
      transporte,
      requestId,
    }));
    conferirGeracao();
  }
  return sessao;
}
