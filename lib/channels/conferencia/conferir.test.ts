import { describe, expect, it, vi } from "vitest";

import { conferirSessao, memoriaDeTentativas, type DepsDaConferencia } from "./conferir";

const AGORA = Date.parse("2026-12-10T12:00:00Z");
const ha = (minutos: number) => Math.floor((AGORA - minutos * 60_000) / 1000);
const recebida = (id: string, minutos: number, extra: Record<string, unknown> = {}) => ({
  id: `false_5511999990000@c.us_${id}`,
  from: "5511999990000@c.us",
  fromMe: false,
  body: "oi",
  timestamp: ha(minutos),
  ...extra,
});

function deps(
  mensagens: unknown[],
  gravadas: string[] = [],
  over: Partial<DepsDaConferencia> = {},
) {
  const base = {
    listar: vi.fn(async (_p: { desde: number; ate: number; limit: number; offset: number }) =>
      mensagens.slice(_p.offset, _p.offset + _p.limit),
    ),
    obter: vi.fn(
      async (_chat: string, id: string) =>
        mensagens.find((m) => (m as { id: string }).id === id) ?? null,
    ),
    idsGravados: vi.fn(async (_desde: number) => gravadas),
    gruposLigados: vi.fn(async () => new Set<string>()),
    processar: vi.fn<DepsDaConferencia["processar"]>(async () => "processado"),
  };
  return Object.assign(base, over) as typeof base;
}

const rodar = (d: DepsDaConferencia, memoria = memoriaDeTentativas()) =>
  conferirSessao(d, { janelaMs: 15 * 60_000, agora: AGORA, memoria });

describe("conferência de mensagens do WAHA", () => {
  it("grava só o que falta no CRM, buscando a mensagem com a mídia", async () => {
    const d = deps([recebida("A", 2), recebida("B", 3)], [recebida("A", 2).id]);

    await expect(rodar(d)).resolves.toMatchObject({ lidas: 2, recuperadas: 1, falhas: 0 });
    expect(d.obter).toHaveBeenCalledExactlyOnceWith("5511999990000@c.us", recebida("B", 3).id);
    expect(d.processar).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ id: recebida("B", 3).id }),
      false,
    );
  });

  it("com mais de 10 minutos, entrega marcada como atrasada", async () => {
    const d = deps([recebida("A", 11)]);
    await rodar(d);
    expect(d.processar).toHaveBeenCalledWith(expect.anything(), true);
  });

  it("deixa de fora status, canal, reação, mensagem vazia e a que acabou de chegar", async () => {
    const d = deps([
      recebida("A", 2, { from: "status@broadcast", id: "false_status@broadcast_A" }),
      recebida("B", 2, { from: "1@newsletter", id: "false_1@newsletter_B" }),
      recebida("C", 2, { type: "reaction" }),
      recebida("D", 2, { body: "" }),
      recebida("E", 0.2),
    ]);
    await rodar(d);
    expect(d.processar).not.toHaveBeenCalled();
  });

  it("grupo só entra quando está ligado", async () => {
    const grupo = recebida("G", 2, { from: "123@g.us", id: "false_123@g.us_G_5511@c.us" });
    const desligado = deps([grupo]);
    await rodar(desligado);
    expect(desligado.processar).not.toHaveBeenCalled();

    const ligado = deps([grupo], [], { gruposLigados: vi.fn(async () => new Set(["123@g.us"])) });
    await rodar(ligado);
    expect(ligado.processar).toHaveBeenCalledOnce();
  });

  it("envio nosso já gravado pelo id curto não é reprocessado", async () => {
    const envio = {
      id: "true_5511999990000@c.us_ABC",
      to: "5511999990000@c.us",
      fromMe: true,
      body: "oi",
      timestamp: ha(2),
    };
    const d = deps([envio], ["ABC"]);
    await rodar(d);
    expect(d.processar).not.toHaveBeenCalled();
  });

  it("o mesmo código gravado com outro formato de chat não duplica", async () => {
    const d = deps([recebida("A", 2)], ["false_999999@lid_A"]);
    await rodar(d);
    expect(d.processar).not.toHaveBeenCalled();
  });

  it("o que o CRM decidiu ignorar não é tentado de novo a cada minuto", async () => {
    const d = deps([recebida("A", 2)]);
    const memoria = memoriaDeTentativas();
    await rodar(d, memoria);
    await rodar(d, memoria);
    expect(d.processar).toHaveBeenCalledOnce();
  });

  it("falha transitória é tentada de novo no ciclo seguinte", async () => {
    const d = deps([recebida("A", 2)], [], {
      processar: vi.fn<DepsDaConferencia["processar"]>(async () => "tentar_de_novo"),
    });
    const memoria = memoriaDeTentativas();
    await expect(rodar(d, memoria)).resolves.toMatchObject({ recuperadas: 0, falhas: 1 });
    await rodar(d, memoria);
    expect(d.processar).toHaveBeenCalledTimes(2);
  });

  it("uma mensagem que estoura não impede as outras", async () => {
    const d = deps([recebida("A", 2), recebida("B", 2)]);
    d.obter.mockRejectedValueOnce(new Error("waha_chat_message_500"));
    await expect(rodar(d)).resolves.toMatchObject({ recuperadas: 1, falhas: 1 });
  });

  it("pagina até o fim e grava da mais antiga para a mais nova", async () => {
    const muitas = Array.from({ length: 250 }, (_, i) => recebida(`M${i}`, 1 + i / 100));
    const d = deps(muitas);
    await expect(rodar(d)).resolves.toMatchObject({ lidas: 250, recuperadas: 250 });
    expect(d.listar).toHaveBeenCalledTimes(2);
    expect(d.processar.mock.calls[0]![0].id).toBe(muitas[249]!.id);
  });
});
