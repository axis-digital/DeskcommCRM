---
impacto: nada_mudou
secao: corrigido
titulo: Reconectar o mesmo número depois de excluir o canal não duplica mais as conversas
---

Quando um canal de WhatsApp com histórico é excluído, ele fica arquivado. Ao
reconectar **o mesmo número**, o sistema agora reaproveita esse canal arquivado:
o histórico, o agente de IA e as configurações voltam junto, em vez de abrir um
canal novo com uma segunda conversa para cada contato.

A recuperação é feita antes de processar as mensagens, mesmo com a tela
fechada. Importações em andamento seguem o canal recuperado; eventos antigos
de uma sessão substituída não alteram a conexão atual. A sincronização do
pareamento fica numa fila persistente e retoma após reiniciar o aplicativo.

Na Central de Conexões, é possível escolher guardar o histórico antes de ler
o QR ou reconectar um número anterior com suas configurações. A tela acompanha
o histórico aguardando sincronização e informa conflitos sem declarar sucesso.

Vale para quem reconecta o número na mesma organização. Um número diferente
abre um canal novo; tentar substituir o aparelho de um canal com histórico é
recusado para preservar os atendimentos. Canais que já tinham ficado
duplicados não são mesclados por esta mudança.

A mudança de esquema entra pela atualização normal; nenhuma ação manual é
necessária na VPS.
