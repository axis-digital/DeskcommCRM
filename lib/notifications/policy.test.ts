import { describe, expect, it } from "vitest";

import { shouldNotifyInbound } from "./policy";

describe("shouldNotifyInbound", () => {
  const base = {
    direction: "inbound" as const,
    conversationId: "c1",
    openConversationId: "c2",
    tabFocused: true,
  };

  it("emite inbound de outra conversa com a aba em foco", () => {
    expect(shouldNotifyInbound(base)).toBe(true);
  });

  it("pula inbound da conversa já aberta na aba em foco", () => {
    expect(shouldNotifyInbound({ ...base, openConversationId: "c1" })).toBe(false);
  });

  it("emite inbound da conversa aberta se a aba NÃO está em foco", () => {
    expect(shouldNotifyInbound({ ...base, openConversationId: "c1", tabFocused: false })).toBe(
      true,
    );
  });

  it("pula outbound", () => {
    expect(shouldNotifyInbound({ ...base, direction: "outbound" })).toBe(false);
  });

  it("pula payload sintético de reassinatura", () => {
    expect(shouldNotifyInbound({ ...base, tipo: "reassinado" })).toBe(false);
  });

  it("pula sem conversationId", () => {
    expect(shouldNotifyInbound({ ...base, conversationId: null })).toBe(false);
  });

  // #3427: o acervo importado entra em `messages` por INSERT igual a mensagem
  // nova; a marca na própria linha é o que separa passado de agora.
  it("pula a mensagem do histórico importado (marca string, a que o mapeador grava)", () => {
    expect(
      shouldNotifyInbound({ ...base, metadata: { historico_importado: "true" } }),
    ).toBe(false);
  });

  // 9911 (revisão do PR #88): `fn_importar_historico_wa` grava `historico_importado` em TODO tipo
  // importado. Antes só imagem e áudio a tinham, e o TEXTO antigo importado com o app aberto
  // virava aviso de "Nova mensagem" pelo Realtime (o GUC dos gatilhos SQL não chega ao navegador).
  it("a linha de TEXTO importada pela função do banco não gera aviso (metadata exato da 9911)", () => {
    const textoImportado = {
      raw_type: "chat",
      importada_do_historico: true,
      historico_importado: "true",
      fromMe: false,
    };
    expect(shouldNotifyInbound({ ...base, tipo: undefined, metadata: textoImportado })).toBe(false);
  });

  it("a linha importada ANTES da 9911 (só `importada_do_historico`) também não gera aviso", () => {
    expect(
      shouldNotifyInbound({
        ...base,
        metadata: { raw_type: "chat", importada_do_historico: true, fromMe: false },
      }),
    ).toBe(false);
    // Só o booleano `true` vale: "false" e a string não calam o aviso.
    expect(shouldNotifyInbound({ ...base, metadata: { importada_do_historico: false } })).toBe(true);
    expect(shouldNotifyInbound({ ...base, metadata: { importada_do_historico: "true" } })).toBe(true);
  });

  it("pula a marca na forma booleana — é a mesma linha no jsonb", () => {
    expect(shouldNotifyInbound({ ...base, metadata: { historico_importado: true } })).toBe(false);
  });

  it("'false' na marca, metadata nula ou de outro formato NÃO calam o aviso", () => {
    expect(shouldNotifyInbound({ ...base, metadata: { historico_importado: "false" } })).toBe(true);
    expect(shouldNotifyInbound({ ...base, metadata: null })).toBe(true);
    expect(shouldNotifyInbound({ ...base, metadata: [] })).toBe(true);
    expect(shouldNotifyInbound({ ...base, metadata: { outra_coisa: "true" } })).toBe(true);
  });
});
