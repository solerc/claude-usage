# Claude Usage

[English](#english) · [Português](#português)

---

## English

A tiny VS Code extension that keeps your Claude plan usage visible in the status bar:

`〰 5h 23% · Wk 32%`

Hover for progress bars, time until each limit resets and per-model limits (when your plan has them). Click to refresh.

> **Unofficial.** Not affiliated with or endorsed by Anthropic. It relies on an **experimental, undocumented** interface of the Claude Code CLI (`get_usage`), which may change or disappear in any update. If it breaks, the status bar keeps the last known value marked as outdated, and the error goes to the *Claude Usage* output channel.

### How it works

- Runs the `claude` binary bundled with the official [Claude Code extension](https://marketplace.visualstudio.com/items?itemName=anthropic.claude-code) (falls back to `claude` on your `PATH`) and asks it for usage over stream-json.
- **Does not** read your credentials, use your token or call the API directly.
- Runs in the extension's own storage folder, so your project's hooks and MCP servers are not loaded.
- Usage is per account, so it includes what you use on other computers, claude.ai and mobile.

### Requirements

- VS Code 1.85+
- Claude Code (the official extension or the CLI), signed in with a Claude subscription (Pro/Max)

### Install

1. Download the latest `.vsix` from the [Releases](https://github.com/solerc/claude-usage/releases) page.
2. Run `code --install-extension claude-usage-<version>.vsix` (or *Extensions › … › Install from VSIX…*).
3. Run **Developer: Reload Window**.

Or build it yourself:

```sh
git clone https://github.com/solerc/claude-usage.git
cd claude-usage
npx @vscode/vsce package
code --install-extension claude-usage-<version>.vsix
```

### Settings

| Setting | Default | Description |
|---|---|---|
| `claudeUsage.refreshMinutes` | `5` | Minutes between automatic refreshes. Only refreshes while the window is focused, and catches up when focus returns. |
| `claudeUsage.language` | `auto` | `auto` follows VS Code's display language; `en` or `pt-br` forces one. |

The background turns yellow at 75% and red at 90% (of the 5-hour or weekly limit, whichever is higher).

### Commands

- **Claude Usage: Refresh now** (also: click the status bar item)
- **Claude Usage: Show log**

---

## Português

Uma extensão pequena para o VS Code que deixa o uso do seu plano Claude sempre visível na barra de status:

`〰 5h 23% · Sem 32%`

Passe o mouse para ver barras de progresso, quanto falta para cada limite reiniciar e os limites por modelo (quando o plano tiver). Clique para atualizar.

> **Não oficial.** Sem vínculo com a Anthropic. Depende de uma interface **experimental e não documentada** do Claude Code (`get_usage`), que pode mudar ou sumir em qualquer atualização. Se quebrar, a barra mantém o último valor marcado como desatualizado e o erro vai para o canal de saída *Claude Usage*.

### Como funciona

- Executa o binário `claude` que vem com a [extensão oficial do Claude Code](https://marketplace.visualstudio.com/items?itemName=anthropic.claude-code) (ou o `claude` do `PATH`) e pede o uso via stream-json.
- **Não** lê suas credenciais, não usa seu token e não chama a API diretamente.
- Roda na pasta de armazenamento da própria extensão, para não carregar hooks nem servidores MCP do projeto aberto.
- O uso é por conta, então inclui o que você usa em outros computadores, no claude.ai e no celular.

### Requisitos

- VS Code 1.85+
- Claude Code (a extensão oficial ou a CLI), com login numa assinatura Claude (Pro/Max)

### Instalação

1. Baixe o `.vsix` mais recente na página de [Releases](https://github.com/solerc/claude-usage/releases).
2. Rode `code --install-extension claude-usage-<versão>.vsix` (ou *Extensões › … › Instalar a partir do VSIX…*).
3. Rode **Developer: Reload Window**.

Ou gere o pacote você mesmo:

```sh
git clone https://github.com/solerc/claude-usage.git
cd claude-usage
npx @vscode/vsce package
code --install-extension claude-usage-<versão>.vsix
```

### Configurações

| Configuração | Padrão | Descrição |
|---|---|---|
| `claudeUsage.refreshMinutes` | `5` | Minutos entre atualizações automáticas. Só atualiza com a janela em foco e se atualiza ao voltar o foco. |
| `claudeUsage.language` | `auto` | `auto` segue o idioma de exibição do VS Code; `en` ou `pt-br` força um deles. |

O fundo fica amarelo a partir de 75% e vermelho a partir de 90% (do limite de 5 horas ou do semanal, o que for maior).

### Comandos

- **Claude Usage: Atualizar agora** (ou clique no item da barra de status)
- **Claude Usage: Mostrar log**
