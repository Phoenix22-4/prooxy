# Claude Code GPT Proxy for Windows

Requires Node.js 18 or newer. Install Claude Code to use the proxy from the `claude` command.

## Install and start from PowerShell

Run this command from any folder.

```powershell
& {
    $ErrorActionPreference = 'Stop'
    $proxyDownload = Join-Path ([IO.Path]::GetTempPath()) ('ClaudeGPTProxy-' + [guid]::NewGuid().ToString('N'))
    New-Item -ItemType Directory -Path $proxyDownload | Out-Null
    $proxyArchive = Join-Path $proxyDownload 'prooxy.zip'
    Invoke-WebRequest -UseBasicParsing 'https://github.com/Phoenix22-4/prooxy/archive/refs/heads/main.zip' -OutFile $proxyArchive
    Expand-Archive -LiteralPath $proxyArchive -DestinationPath $proxyDownload
    & (Join-Path $proxyDownload 'prooxy-main\claude-gpt-proxy\install-commands.cmd') --no-pause
    if ($LASTEXITCODE -ne 0) { throw 'Claude GPT Proxy installation failed.' }
    $proxyInstall = Join-Path $env:LOCALAPPDATA 'Programs\ClaudeGPTProxy'
    $env:Path = "$proxyInstall;$env:Path"
    & (Join-Path $proxyInstall 'claude-proxy.cmd') start
}
```

The installer puts the program in `%LOCALAPPDATA%\Programs\ClaudeGPTProxy` and adds it to your user PATH. The proxy saves its configuration and logs in `%LOCALAPPDATA%\ClaudeGPTProxy`.

On first start, enter your provider base URL, API key, and model ID. The key is visible as you enter it. The command saves the provider details and configures Claude Code to use the local proxy. Run `claude` in your project folder once the proxy is running.

## Start again

```powershell
claude-proxy start
```

Press Enter at each prompt to reuse the saved values. Matching config and Claude Code settings stay as they are. When provider details change, the command saves them and restarts a running proxy.

Use `claude-proxy status` to check the server, `claude-proxy stop` to stop it, or `claude-proxy help` for more commands. Use `claude-proxy start --no-prompt --background` for a previously configured unattended launch.

If model discovery returns HTTP 401, the provider rejected the credential for its model-list endpoint. Enter an active API key issued for your provider base URL. You can enter the exact model ID from the provider dashboard if it does not supply a list.

Run `node tests/run-tests.js` from the extracted source to test with a local fake provider.
