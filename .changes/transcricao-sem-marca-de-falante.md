---
impacto: nada_mudou
secao: corrigido
titulo: A transcrição de áudio não mostra mais a marca de falante do modelo
---

Alguns modelos de transcrição (como o Transcribe 2 Pro da Fish Audio, usado pela
OpenRouter) devolvem cada fala começando com uma marca interna, `<|speaker:0|>`.
Ela aparecia no começo do texto transcrito, na conversa, no contexto do agente de
IA e nas exportações. Agora a marca é removida antes de o texto ser gravado.

Nada muda para quem usa outro modelo: um texto sem a marca é gravado exatamente
como vem. Transcrições que já foram gravadas com a marca não são alteradas
automaticamente.
