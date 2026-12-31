# Claude GPT Proxy v6

Use Claude Code with any provider that speaks the OpenAI format. Needs Node.js 18+ and Claude Code.

[![GitHub stars](https://img.shields.io/github/stars/Phoenix22-4/prooxy?style=social)](https://github.com/Phoenix22-4/prooxy/stargazers)

If this project is useful, please [star it](https://github.com/Phoenix22-4/prooxy) and share the repository with others.

## Install

Windows, macOS, or Linux (PowerShell, Command Prompt, or terminal; Node.js 18+):

```sh
npm install -g github:Phoenix22-4/prooxy
claude-proxy start
```

This is the same install command on Windows, macOS, and Linux. On first start, enter your provider URL, API key, and model.

There is no `pip` package: the proxy is a Node.js program. Update Claude Code itself with `claude update`, and the proxy with `claude-proxy update`.

On first start enter the provider URL, API key and model. If the proxy is already running, `claude-proxy start` reports that without prompting or changing settings. Then run `claude-proxy claude` in your project folder.

## Commands

| Command | What it does |
| - | - |
| `claude-proxy start` / `stop` / `restart` / `status` | run the proxy |
| `claude-proxy claude` | start Claude Code through the proxy |
| `claude-proxy models` / `model <name>` | list and switch models |
| `claude-proxy context` | each model's context size and each chat's size |
| `claude-proxy compact local` or `provider` | who writes the summary |
| `claude-proxy settings` | update Claude Code's settings (backup first) |
| `claude-proxy doctor` / `logs` / `cost` / `ui` | diagnose, log, spend, dashboard |
| `claude-proxy update` / `version` | upgrade, show version |
| `claude-proxy uninstall [--purge]` | remove; `--purge` also deletes keys and logs |

## Context and compaction

- The proxy learns each model's size from the provider. If your provider does not say, add it: `"modelLimits": { "your-model": 128000 }` in `proxy.config.json`.
- `compactMode` `local` (default) uses no provider tokens and keeps a factual record. `provider` gives a richer summary and costs tokens.
- Claude Code model selection `auto` routes to the proxy's configured default model.
- Local format translation, token counting, and local compaction do not call the provider. Actual model requests still use provider tokens/credits; this proxy cannot make Anthropic subscription models free or make another model think exactly like Claude.
- Restart Claude Code after upgrading so it reads the new settings.

## Claude Code tools

Your model receives the tools Claude Code offers. You ask in plain words and it picks the tool.

| Tool or feature | How to use it |
| - | - |
| Read, Grep, Glob | "find where the login is checked" |
| Edit, Write | "fix it and save the file" |
| Bash | "run the tests"; Claude Code asks permission first |
| Todo / task lists | "make a task list and work through it" |
| Sub-agents | "use a sub-agent to search the project" |
| Skills and slash commands | type `/` to see them |
| MCP tools | add them in Claude Code with `claude mcp add` |
| `/compact`, `/context`, `/model` | shorten the chat, see its size, switch model |
| `Ctrl+O` | show thinking summaries, when the provider sends them |

Server tools such as Anthropic's web search are not provided.

## Files, images and thinking

Images, PDFs and text documents are passed on; whether they can be read depends on the model. Tool output over `maxToolResultChars` (80,000) is shortened. Thinking text is streamed when the provider returns it, and Claude Code's effort setting is mapped to low, medium or high.

## Why auto-compact or a tool may seem broken

- **Auto-compact:** Claude Code assumes a large window for Claude model names. Run `claude-proxy settings`, restart Claude Code, and check `claude-proxy context`.
- If startup warns that `CLAUDE_CODE_AUTO_COMPACT_WINDOW` is above the proxy target, lower that value in Claude Code's `settings.json` and restart Claude Code. Existing explicit settings are preserved.
- **Provider says `unauthorized client detected` or rejects a prompt with 401:** the provider rejected the credential or client. Check the key and account with the provider; the proxy cannot override provider-side authorization.
- An `unauthorized client` rejection is returned immediately; the proxy does not retry the same rejected request.
- **Long first response:** the proxy reuses keep-alive connections and local translation is small, but a large conversation still has to be processed by the provider. Use `/compact` to summarize locally before continuing.
- **WebSearch:** it runs on Anthropic's servers, so it cannot work through another provider.
- **A tool call fails:** the model sent bad arguments. The proxy repairs common mistakes; a stronger model makes fewer.

## Saving tokens and laptop power

- Keep `compactMode` on `local`.
- A large output identical to an earlier one is sent once.
- `behavior off` (typed in the proxy window) drops the extra instructions sent with each request, at some cost to tool accuracy.
- Run `claude-proxy start --background` and keep the dashboard tab closed when you do not need it.

## What v6 fixes

See `CHANGELOG-v6.txt`. In short: compaction, free `/compact`, chat-only providers, a hard-coded model name, missing token counts, more parallel requests, several providers, cross-platform uninstall and update.

## Several chats and several providers

One proxy serves many Claude Code windows. `concurrency` and `maxConcurrency` in the config set how many requests run at once; your provider's rate limit still applies.

```sh
claude-proxy provider add deep https://api.example.com MODEL-NAME --token YOUR-KEY
claude-proxy restart --no-prompt
claude-proxy providers
```

In Claude Code, `/model deep/MODEL-NAME` uses that provider. Other names use your main one. The dashboard's controls and spend figures cover the main provider; `claude-proxy cost`, `status` and `context` show all of them. Start through `claude-proxy`, not `start-proxy.cmd`, which runs the main provider only.

## Limits

The proxy translates formats. How well the model reasons and uses tools depends on the model itself.

## Uninstall

`claude-proxy uninstall` stops the proxy and takes it out of Claude Code's settings (a backup is kept). After an npm install, also run `npm uninstall -g claude-gpt-proxy`.

## Tests

`node tests/run-tests.js`, `node tests/v6-tests.js` (written for Linux) and `node tests/v6-extra.js`. All use a fake provider.

## License

Claude GPT Proxy is open source and available under the [MIT License](../LICENSE). You may use, modify, and redistribute it, including commercially, provided you retain the copyright and license notice.
