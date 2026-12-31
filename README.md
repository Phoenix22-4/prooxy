# prooxy - Claude Code Proxy

Use Claude Code with any provider (OpenAI Responses, OpenAI Chat Completions or Anthropic format). Providers and tokens are set in a config file or with `claude-proxy provider add`.

```powershell
# Windows
irm https://raw.githubusercontent.com/Phoenix22-4/prooxy/main/claude-gpt-proxy/install.ps1 | iex
```
```sh
# Linux / macOS
curl -fsSL https://raw.githubusercontent.com/Phoenix22-4/prooxy/main/install.sh | sh
# or, any system with Node 18+
npm install -g github:Phoenix22-4/prooxy
```

Then: `claude-proxy provider add`, `claude-proxy start`, `claude-proxy settings --identity`.

Update with `claude-proxy update`, remove with `claude-proxy uninstall`.

Everything is explained in [claude-gpt-proxy/README.md](claude-gpt-proxy/README.md).

Licensed under the [MIT License](LICENSE). If this project helps you, please [star it](https://github.com/Phoenix22-4/prooxy) and share it.
