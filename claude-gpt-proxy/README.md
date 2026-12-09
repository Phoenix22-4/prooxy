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

Use `claude-proxy status` to check the server, `claude-proxy stop` to stop it, or `claude-proxy help` for more commands. Use `claude-proxy start --no-prompt --background` for a previously configured unattended launch.

If model discovery returns HTTP 401, the provider rejected the credential for its model-list endpoint. Enter an active API key issued for your provider base URL. You can enter the exact model ID from the provider dashboard if it does not supply a list.

## View reasoning in Claude Code

Press **Ctrl+O** in Claude Code to open verbose mode and see the reasoning your provider sends. The proxy requests a reasoning summary on normal Responses API calls and streams the full visible reasoning as it arrives. The text available here depends on the model and provider.

If you use an older config with custom thinking options, set `thinkLive` to `true`, `thinkLiveMinChars` to `0`, and your tier's `thinkStyle` and `thinkChars` to `"full"` and `0` for live display without shortening.

## Compaction in Claude Code

Run `/compact` in Claude Code to summarize the conversation and continue in the same session. Claude Code also compacts automatically as it approaches its configured context limit. Use `/context` to see the token count Claude Code uses.

## Token usage and spend

The local dashboard and completed request logs use the provider's reported token counts. Input includes cached tokens. A `~` marks an estimate while the request is running or when the provider omits usage. Exact reported counts are also recorded in `logs/usage.csv`.

The default AgentRouter estimate for `gpt-6.2-sol` uses its public default-group rates of $4 per million input tokens and $20 per million output tokens. [Model pricing](https://agentrouter.org/api/pricing) · [Credit conversion](https://agentrouter.org/api/status)

Use `prices` in `proxy.config.json` to set a model's rates for your account. Set `in` and `out` in USD per million tokens and `cache` to the fraction of the input rate charged for a cached token. The estimate uses the full input rate when cache pricing or usage is unavailable. Your provider account shows the actual credits charged.

## Uninstall

```powershell
claude-proxy uninstall
```

Run this from any folder. It stops the proxy and removes the program files and the user PATH entry. The provider config and logs remain in `%LOCALAPPDATA%\ClaudeGPTProxy` for reinstall. Editable `behavior.md` and `extra-models.txt` files remain in the installation folder.

To return Claude Code to its previous provider, restore the backup from before setup to `%USERPROFILE%\.claude\settings.json`. The proxy names its backups `settings.json.backup-*` in that folder. If the proxy created the settings file, remove its localhost provider and model overrides.

Run `node tests/run-tests.js` from the extracted source to test with a local fake provider.
