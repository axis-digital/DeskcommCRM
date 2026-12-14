---
impacto: nada_mudou
secao: corrigido
titulo: A atualização não suspende mais o módulo financeiro quando o banco tem um usuário de administração separado
---
Em instalações que declaram um usuário de administração do banco diferente do usuário do app, uma tabela nova podia nascer com outro dono. A atualização então suspendia o módulo financeiro na primeira passada. A posse agora é alinhada imediatamente antes de os módulos serem reaplicados.
