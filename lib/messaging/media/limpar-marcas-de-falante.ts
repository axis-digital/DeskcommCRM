/**
 * Alguns modelos de transcrição (hoje o Transcribe 2 Pro da Fish Audio, usado pela
 * OpenRouter) devolvem o texto com uma marca de falante no começo de cada fala:
 * `<|speaker:0|> Pronto, eu vou gerar agora...`. A marca é do modelo, não do que a
 * pessoa disse, e aparecia na bolha da conversa, no contexto do agente de IA e nas
 * exportações.
 *
 * Só a marca de falante sai. Qualquer outro `<|...|>` é conteúdo e fica. Quando o
 * falante muda no meio do texto, as falas ficam separadas por um espaço (o pedido é
 * remover a marca, não reformatar a transcrição).
 *
 * Texto SEM marca volta exatamente igual, sem nem um `trim`: a limpeza não pode
 * alterar a transcrição de quem nunca teve o problema.
 */
const MARCA_DE_FALANTE = /\s*<\|speaker:\d+\|>\s*/i;
const TODAS_AS_MARCAS = new RegExp(MARCA_DE_FALANTE.source, "gi");

export function limparMarcasDeFalante(texto: string): string {
  if (!MARCA_DE_FALANTE.test(texto)) return texto;
  return texto.replace(TODAS_AS_MARCAS, " ").trim();
}
