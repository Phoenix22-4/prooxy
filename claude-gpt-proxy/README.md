# Claude Code GPT Proxy for Windows

Requires Node.js 18 or newer. Install Claude Code to use the proxy from the `claude` command.

## Install and start from PowerShell

Paste this command into PowerShell from any folder to download, install, and start the proxy.

```powershell
& ([scriptblock]::Create((Invoke-RestMethod -UseBasicParsing 'https://raw.githubusercontent.com/Phoenix22-4/prooxy/main/claude-gpt-proxy/install.ps1')))
```

The installer puts the program in `%LOCALAPPDATA%\Programs\ClaudeGPTProxy` and registers `claude-proxy` on your user PATH. The command works from any folder in the current PowerShell session and in new PowerShell or Command Prompt windows. Run the same install command to upgrade.

On first start, enter your provider base URL, API key, and model ID. The key is visible as you enter it. The command saves the provider details and configures Claude Code to use the local proxy. Run `claude` in your project folder once the proxy is running.

## Start again

```powershell
claude-proxy start
```

Press Enter at each prompt to reuse the saved values. Matching config and Claude Code settings stay as they are. When provider details change, the command saves them and restarts a running proxy.

Use `claude-proxy start --no-prompt --here` to run in the current terminal and press **Ctrl+C** there to stop it. Use `claude-proxy status` to check the server or `claude-proxy stop` to stop it from another terminal. Use `claude-proxy start --no-prompt --background` for an unattended launch. Open the dashboard via `claude-proxy ui` or at [http://127.0.0.1:8787/ui](http://127.0.0.1:8787/ui). The dashboard shows request activity, pricing coverage, provider controls, and copyable setup commands.

If model discovery returns HTTP 401, the provider rejected the credential for its model-list endpoint. Enter an active API key issued for your provider base URL. You can enter the exact model ID from the provider dashboard if it does not supply a list.

## View reasoning in Claude Code

Press **Ctrl+O** in Claude Code to reveal thinking summaries and progress notes in the verbose transcript. When a provider supplies a reasoning summary, the proxy streams it or forwards the completed summary. On GPT tool turns, the model can also provide a short public note explaining what it learned and why it chose the next step. The proxy shows this note before the tools if the provider sent no summary. Private chain-of-thought stays with the provider.

The dashboard reports whether the latest request delivered a summary or a progress note and how many reasoning tokens the provider reported. The **Thinking text** control applies to both kinds of text. Keep Claude Code's verbose view off to collapse the details.

If you use an older config with custom thinking options, set `thinkLive` to `true`, `thinkLiveMinChars` to `0`, and your tier's `thinkStyle` and `thinkChars` to `"full"` and `0` for live display without shortening.

## Compaction in Claude Code

Run `/compact` in Claude Code to summarize the conversation and continue in the same session. Claude Code also requests a summary as it approaches its auto-compaction window. It reserves room for the summary and replaces the older conversation with the resulting text.

Launch with `claude-proxy claude` or `claude-gpt` from your project folder to use the proxy's compaction defaults. The launcher and settings command set `CLAUDE_CODE_MAX_CONTEXT_TOKENS` to 120,000 by default, capped by `contextWindow` in `proxy.config.json`. Claude Code uses this cap to trigger recovery for GPT models when it needs to make room for the next answer. Set `autoCompactWindow` in the proxy config to choose another default. Existing Claude Code context and compaction settings take precedence. Restart Claude Code after upgrading to pick up the cap. The dashboard shows the proxy default and the latest compaction results for each chat.

## Token usage and spend

The local dashboard and completed request logs use the provider's reported token counts. Input includes cached tokens. A `~` marks an estimate while the request is running or when the provider omits usage. Exact reported counts are also recorded in `logs/usage.csv`.

The default AgentRouter estimate for `gpt-6.2-sol` uses its public default-group rates of $4 per million input tokens and $20 per million output tokens. [Model pricing](https://agentrouter.org/api/pricing) · [Credit conversion](https://agentrouter.org/api/status)

AgentRouter's public rates omit the cached-input price. In that case the dashboard and request log show a partial estimate from uncached input and output. If the provider omits the cache breakdown, the partial estimate includes only output. The dashboard reports how many requests it fully priced. Your provider account shows the actual credits charged.

Use `prices` in `proxy.config.json` to set a model's rates for your account. Set `in` and `out` in USD per million tokens and `cache` to the fraction of the input rate charged for a cached token. Select **Reload config** in the dashboard to apply the rates to new requests. Local totals cover the current proxy run or the time since the last usage reset.

## Uninstall

```powershell
claude-proxy uninstall
```

Run this from any folder. It stops the proxy and removes the program files and the user PATH entry. The provider config and logs remain in `%LOCALAPPDATA%\ClaudeGPTProxy` for reinstall. Editable `behavior.md` and `extra-models.txt` files remain in the installation folder.

To return Claude Code to its previous provider, restore the backup from before setup to `%USERPROFILE%\.claude\settings.json`. The proxy names its backups `settings.json.backup-*` in that folder. If the proxy created the settings file, remove its localhost provider and model overrides.

Run `node tests/run-tests.js` from the extracted source to test with a local fake provider.
