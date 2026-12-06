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
(`HISTORICO_MIDIA_LOTE`, 0 desliga), com teto de 5000 por dia (`HISTORICO_MIDIA_MAX_POR_DIA`,
cerca de 1,2 GB por dia em cada lugar onde o arquivo é guardado), e quem administra a instalação pode pausar tudo em /admin/sistema (bloco "Mídia das conversas antigas importadas"), sem reiniciar nada, caso o disco aperte. A atualização aplica a estrutura sozinha, sem exigir
configuração na VPS.
