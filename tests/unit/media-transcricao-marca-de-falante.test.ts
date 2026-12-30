import { describe, expect, it, vi } from "vitest";

import { limparMarcasDeFalante } from "@/lib/messaging/media/limpar-marcas-de-falante";
import { apiTranscriptionProvider } from "@/lib/messaging/media/transcription";

function servicoDevolvendo(text: string) {
  return vi.fn().mockResolvedValue(
    new Response(JSON.stringify({ text }), {
      status: 200,
      headers: { "content-type": "application/json" },
    }),
  );
}

describe("limparMarcasDeFalante", () => {
  it("tira a marca de falante do começo do texto", () => {
    expect(limparMarcasDeFalante("<|speaker:0|> Pronto, eu vou gerar agora.")).toBe(
      "Pronto, eu vou gerar agora.",
    );
  });

  it("junta as falas quando o falante muda no meio do texto", () => {
    expect(limparMarcasDeFalante("<|speaker:0|> Bom dia. <|speaker:1|> Bom dia, tudo bem?")).toBe(
      "Bom dia. Bom dia, tudo bem?",
    );
  });

  it("aceita número de falante com mais de um dígito e maiúsculas", () => {
    expect(limparMarcasDeFalante("<|Speaker:12|> oi")).toBe("oi");
  });

  it("não mexe em texto sem marca (acentos, pontuação e espaços internos ficam como estão)", () => {
    const texto = "Olá, quero comprar 2 unidades — pode ser amanhã?";
    expect(limparMarcasDeFalante(texto)).toBe(texto);
  });

  it("só tira a marca de falante: outro texto entre <| e |> é conteúdo e fica", () => {
    expect(limparMarcasDeFalante("ele escreveu <|abc|> no chat")).toBe(
      "ele escreveu <|abc|> no chat",
    );
  });

  it("texto que era só a marca vira vazio", () => {
    expect(limparMarcasDeFalante("<|speaker:0|>")).toBe("");
  });
});

describe("apiTranscriptionProvider sem marca de falante", () => {
  it("transcribe devolve o texto limpo", async () => {
    const provider = apiTranscriptionProvider(
      { apiKey: "k" },
      servicoDevolvendo("<|speaker:0|> Quando começar a reunião, eu ainda vou estar aqui."),
    );
    expect(await provider.transcribe(Buffer.from([1]), "audio/ogg")).toBe(
      "Quando começar a reunião, eu ainda vou estar aqui.",
    );
  });

  it("transcribeMedindo (o caminho do worker, que registra o custo) também devolve limpo", async () => {
    const provider = apiTranscriptionProvider(
      { apiKey: "k" },
      servicoDevolvendo("<|speaker:0|> Axis mais Marcelo às três."),
    );
    const r = await provider.transcribeMedindo!(Buffer.from([1]), "audio/ogg");
    expect(r.texto).toBe("Axis mais Marcelo às três.");
  });
});
