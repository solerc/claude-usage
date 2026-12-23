# Claude Usage

Extensão pessoal: mostra o uso do plano Claude (janela de 5h e semanal) na barra de status.

Consulta o `claude.exe` da extensão oficial `anthropic.claude-code` (ou o `claude` do PATH)
via `get_usage` em stream-json. Não lê credenciais nem chama a API diretamente.

- Clique no item para atualizar.
- `claudeUsage.refreshMinutes`: intervalo de atualização (padrão 5 min, só com a janela em foco).
- Erros vão para o Output "Claude Usage".
