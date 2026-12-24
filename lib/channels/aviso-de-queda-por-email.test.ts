import { beforeEach, describe, expect, it, vi } from "vitest";

const m = vi.hoisted(() => ({
  emailConfigurado: vi.fn(),
  sendEmail: vi.fn(),
  emailsDosAdmins: vi.fn(),
}));

vi.mock("@/lib/email/roteador", () => ({ emailConfigurado: m.emailConfigurado, sendEmail: m.sendEmail }));
vi.mock("@/lib/email/admins-da-organizacao", () => ({ emailsDosAdmins: m.emailsDosAdmins }));
vi.mock("@/lib/branding/saida", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/branding/saida")>()),
  marcaDaSaida: async () => ({
    nome: "Marca de Teste",
    logoUrl: null,
    accent: "#112233",
    accentFg: "#ffffff",
    origens: { nome: "padrao", cor: "padrao" },
  }),
}));
vi.mock("@/lib/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));

import {
  ACAO_DO_AVISO_POR_EMAIL,
  PRAZO_DO_AVISO_POR_EMAIL_MS,
  avisarQuedasPorEmail,
  haQuantoTempo,
  itensForaDoPrazo,
} from "./aviso-de-queda-por-email";

type Linha = Record<string, unknown>;

const ORG = "00000000-0000-4000-8000-0000000000a1";
const CANAL = "00000000-0000-4000-8000-0000000000c1";
const AGORA = new Date("2026-12-23T12:00:00.000Z");
const minAtras = (min: number) => new Date(AGORA.getTime() - min * 60_000).toISOString();

interface Tabelas {
  agent_inbox_items: Linha[];
  channel_sessions: Linha[];
  api_audit_log: Linha[];
}
let tabelas: Tabelas;
const linhasDe = (tabela: string): Linha[] => ((tabelas as unknown as Record<string, Linha[]>)[tabela] ??= []);
let falhaNoInsert: boolean;
let ordem: string[];

/** Um Supabase que guarda linhas de verdade e aplica os filtros que o módulo usa. */
function bancoFalso() {
  return {
    from(tabela: string) {
      const filtros: Array<(l: Linha) => boolean> = [];
      let teto = Infinity;
      const b: Record<string, unknown> = {
        select: () => b,
        eq: (c: string, v: unknown) => (filtros.push((l) => l[c] === v), b),
        in: (c: string, vs: unknown[]) => (filtros.push((l) => vs.includes(l[c])), b),
        not: (c: string) => (filtros.push((l) => l[c] !== null && l[c] !== undefined), b),
        lte: (c: string, v: string) => (filtros.push((l) => String(l[c]) <= v), b),
        gte: (c: string, v: string) => (filtros.push((l) => String(l[c]) >= v), b),
        order: () => b,
        limit: (n: number) => ((teto = n), b),
        maybeSingle: () =>
          Promise.resolve({ data: linhasDe(tabela).find((l) => filtros.every((f) => f(l))) ?? null, error: null }),
        insert: (linha: Linha) => {
          if (falhaNoInsert) return Promise.resolve({ error: { code: "XX000" } });
          ordem.push(`insert:${String(linha.action)}`);
          linhasDe(tabela).push({ ...linha, created_at: AGORA.toISOString() });
          return Promise.resolve({ error: null });
        },
        then: (ok: (r: unknown) => unknown, ko: (e: unknown) => unknown) =>
          Promise.resolve({
            data: linhasDe(tabela).filter((l) => filtros.every((f) => f(l))).slice(0, teto),
            error: null,
          }).then(ok, ko),
      };
      return b;
    },
  } as never;
}

const item = (over: Linha = {}): Linha => ({
  id: "item-1",
  organization_id: ORG,
  kind: "channel_number_alert",
  severity: "critical",
  status: "open",
  ref_kind: "channel_session",
  ref_id: CANAL,
  created_at: minAtras(45),
  ...over,
});

beforeEach(() => {
  tabelas = {
    agent_inbox_items: [item()],
    channel_sessions: [
      { id: CANAL, organization_id: ORG, status: "FAILED", archived_at: null, display_name: "Vendas", phone_number: "5585999990000" },
    ],
    api_audit_log: [],
  };
  falhaNoInsert = false;
  ordem = [];
  m.emailConfigurado.mockReset().mockResolvedValue(true);
  m.emailsDosAdmins.mockReset().mockResolvedValue(["a@exemplo.test", "b@exemplo.test"]);
  m.sendEmail.mockReset().mockImplementation(async () => {
    ordem.push("envio");
    return { ok: true, via: "smtp" };
  });
});

describe("itensForaDoPrazo (pura)", () => {
  const base = { organization_id: ORG, ref_id: CANAL };
  it("só o que está aberto há pelo menos o prazo", () => {
    const itens = [
      { ...base, id: "novo", created_at: minAtras(10) },
      { ...base, id: "no-limite", created_at: new Date(AGORA.getTime() - PRAZO_DO_AVISO_POR_EMAIL_MS).toISOString() },
      { ...base, id: "velho", created_at: minAtras(180) },
      { ...base, id: "ilegivel", created_at: "não é data" },
    ];
    expect(itensForaDoPrazo(itens, AGORA).map((i) => i.id)).toEqual(["no-limite", "velho"]);
  });
  it("formata a idade em português", () => {
    expect(haQuantoTempo(minAtras(45), AGORA)).toBe("há 45 min");
    expect(haQuantoTempo(minAtras(180), AGORA)).toBe("há 3 h");
    expect(haQuantoTempo(minAtras(190), AGORA)).toBe("há 3 h 10 min");
  });
});

describe("avisarQuedasPorEmail", () => {
  it("⭐ queda crítica aberta há 45 min: um e-mail por administrador, com o que fazer", async () => {
    const r = await avisarQuedasPorEmail(bancoFalso(), { agora: AGORA });

    expect(r).toMatchObject({ candidatos: 1, enviados: 2, jaAvisados: 0, semDestinatario: 0 });
    expect(m.sendEmail).toHaveBeenCalledTimes(2);
    const envio = m.sendEmail.mock.calls[0]![0] as { to: string; subject: string; text: string; html: string };
    expect(envio.to).toBe("a@exemplo.test");
    expect(envio.subject).toContain('"Vendas" está fora do ar há 45 min');
    expect(envio.text).toContain("use Reconectar");
    expect(envio.text).toContain("/app/connections");
    // Um e-mail por pessoa: ninguém vê o endereço do outro.
    expect((m.sendEmail.mock.calls[1]![0] as { to: string }).to).toBe("b@exemplo.test");
  });

  it("⭐ o marcador entra na trilha ANTES do envio", async () => {
    await avisarQuedasPorEmail(bancoFalso(), { agora: AGORA });
    expect(ordem.slice(0, 2)).toEqual([`insert:${ACAO_DO_AVISO_POR_EMAIL}`, "envio"]);
    expect(tabelas.api_audit_log[0]).toMatchObject({
      organization_id: ORG,
      action: ACAO_DO_AVISO_POR_EMAIL,
      resource_id: CANAL,
      metadata: expect.objectContaining({ destinatarios: 2, status: "FAILED" }),
    });
  });

  it("⭐ UM e-mail por episódio: a rodada seguinte não repete", async () => {
    await avisarQuedasPorEmail(bancoFalso(), { agora: AGORA });
    m.sendEmail.mockClear();

    const depois = await avisarQuedasPorEmail(bancoFalso(), { agora: new Date(AGORA.getTime() + 5 * 60_000) });

    expect(depois).toMatchObject({ candidatos: 1, enviados: 0, jaAvisados: 1 });
    expect(m.sendEmail).not.toHaveBeenCalled();
  });

  it("episódio NOVO (item novo, depois do marcador antigo) avisa de novo", async () => {
    tabelas.api_audit_log.push({
      organization_id: ORG,
      action: ACAO_DO_AVISO_POR_EMAIL,
      resource_id: CANAL,
      created_at: minAtras(600),
    });
    const r = await avisarQuedasPorEmail(bancoFalso(), { agora: AGORA });
    expect(r.enviados).toBe(2);
  });

  it("antes do prazo, nada sai", async () => {
    tabelas.agent_inbox_items = [item({ created_at: minAtras(10) })];
    const r = await avisarQuedasPorEmail(bancoFalso(), { agora: AGORA });
    expect(r.candidatos).toBe(0);
    expect(m.sendEmail).not.toHaveBeenCalled();
  });

  it.each([
    ["aviso warn (oscilação)", { severity: "warn" }],
    ["aviso já resolvido", { status: "resolved" }],
    ["outro tipo de item", { kind: "budget_warning" }],
    ["item de outra coisa que não conexão", { ref_kind: "conversation" }],
  ])("%s não vira e-mail", async (_rotulo, over) => {
    tabelas.agent_inbox_items = [item(over)];
    const r = await avisarQuedasPorEmail(bancoFalso(), { agora: AGORA });
    expect(r.candidatos).toBe(0);
    expect(m.sendEmail).not.toHaveBeenCalled();
  });

  it.each([
    ["conexão que já voltou", { status: "WORKING" }],
    ["conexão arquivada", { archived_at: minAtras(5) }],
  ])("%s: item aberto por atraso do vigia não vira e-mail", async (_rotulo, over) => {
    tabelas.channel_sessions = [{ ...tabelas.channel_sessions[0]!, ...over }];
    const r = await avisarQuedasPorEmail(bancoFalso(), { agora: AGORA });
    expect(r).toMatchObject({ enviados: 0, ignorados: 1 });
    expect(m.sendEmail).not.toHaveBeenCalled();
  });

  it("sem e-mail configurado: nada sai, nada é gravado, e a rodada diz por quê", async () => {
    m.emailConfigurado.mockResolvedValue(false);
    const r = await avisarQuedasPorEmail(bancoFalso(), { agora: AGORA });
    expect(r.pulado).toBe("email_nao_configurado");
    expect(tabelas.api_audit_log).toHaveLength(0);
    expect(m.sendEmail).not.toHaveBeenCalled();
  });

  it("sem administrador com e-mail: grava a tentativa (destinatarios 0) e não repete a cada rodada", async () => {
    m.emailsDosAdmins.mockResolvedValue([]);
    const r = await avisarQuedasPorEmail(bancoFalso(), { agora: AGORA });
    expect(r.semDestinatario).toBe(1);
    expect(tabelas.api_audit_log[0]).toMatchObject({ metadata: expect.objectContaining({ destinatarios: 0 }) });

    const depois = await avisarQuedasPorEmail(bancoFalso(), { agora: AGORA });
    expect(depois.jaAvisados).toBe(1);
  });

  it("⭐ marcador não gravado: NÃO envia (tentará na próxima rodada)", async () => {
    falhaNoInsert = true;
    const r = await avisarQuedasPorEmail(bancoFalso(), { agora: AGORA });
    expect(r.enviados).toBe(0);
    expect(r.ignorados).toBe(1);
    expect(m.sendEmail).not.toHaveBeenCalled();
  });

  it("⭐ envio que falha NÃO repete: envio em dobro é pior que não-envio", async () => {
    m.sendEmail.mockResolvedValue({ ok: false, error: "send_failed", via: "smtp" });
    const primeira = await avisarQuedasPorEmail(bancoFalso(), { agora: AGORA });
    expect(primeira.enviados).toBe(0);
    m.sendEmail.mockClear();

    await avisarQuedasPorEmail(bancoFalso(), { agora: AGORA });
    expect(m.sendEmail).not.toHaveBeenCalled();
  });

  it("nunca lança, nem com a leitura dos administradores quebrada", async () => {
    m.emailsDosAdmins.mockRejectedValue(new Error("admins ilegíveis (XX000)"));
    await expect(avisarQuedasPorEmail(bancoFalso(), { agora: AGORA })).resolves.toMatchObject({ enviados: 0, ignorados: 1 });
  });

  it("SCAN_QR_CODE leva o botão direto ao pareamento; os outros estados, à lista", async () => {
    await avisarQuedasPorEmail(bancoFalso(), { agora: AGORA });
    expect((m.sendEmail.mock.calls[0]![0] as { text: string }).text).toMatch(/\/app\/connections$/m);

    tabelas.api_audit_log = [];
    tabelas.channel_sessions = [{ ...tabelas.channel_sessions[0]!, status: "SCAN_QR_CODE" }];
    m.sendEmail.mockClear();
    await avisarQuedasPorEmail(bancoFalso(), { agora: AGORA });
    expect((m.sendEmail.mock.calls[0]![0] as { text: string }).text).toContain(`/app/connections?qr=${CANAL}`);
  });
});
