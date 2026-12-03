---
impacto: capacidade_nova
secao: corrigido
titulo: "O histórico importado ao parear um número agora traz o áudio e a imagem"
---

Ao parear um número com a importação do histórico ligada, as conversas antigas entravam no CRM
sem o arquivo: o áudio não tocava e a imagem não abria. Agora o sistema baixa, em segundo plano
e aos poucos, a imagem e o áudio dessas conversas, sem nenhum clique. O que o WhatsApp já não
guarda aparece como indisponível, e nenhuma mensagem antiga dispara resposta de agente,
automação, notificação ou transcrição. Para as conversas importadas antes, o administrador da instalação pode ligar a recuperação por
empresa (ainda sem tela), com janela de 30 dias por padrão. O ritmo é de 10 arquivos por minuto
(`HISTORICO_MIDIA_LOTE`, 0 desliga) e a atualização aplica a estrutura sozinha, sem exigir
configuração na VPS.
