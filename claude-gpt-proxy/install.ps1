<#
.SYNOPSIS
Downloads, installs, and starts Claude GPT Proxy for the current Windows user.
.DESCRIPTION
Run from any folder with Node.js 18 or newer available. The script installs the
proxy, adds the command to this PowerShell session and future sessions, and
opens the provider setup prompts. Download, install, or startup errors stop the script.
#>
$ErrorActionPreference = 'Stop'
if ($env:OS -ne 'Windows_NT' -or -not $env:LOCALAPPDATA) {
    throw 'This installer requires Windows and a local user profile.'
}

$proxyNode = Get-Command node -CommandType Application -ErrorAction SilentlyContinue
if (-not $proxyNode) { throw 'Install Node.js 18 or newer and open PowerShell again.' }
$proxyNodeMajor = & $proxyNode.Source -p "process.versions.node.split('.')[0]"
if ($LASTEXITCODE -ne 0 -or [int]$proxyNodeMajor -lt 18) {
    throw 'Claude GPT Proxy requires Node.js 18 or newer.'
}

$proxyDownload = Join-Path ([IO.Path]::GetTempPath()) ('ClaudeGPTProxy-' + [guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Path $proxyDownload | Out-Null
$proxyArchive = Join-Path $proxyDownload 'prooxy.zip'
Invoke-WebRequest -UseBasicParsing 'https://github.com/Phoenix22-4/prooxy/archive/refs/heads/main.zip' -OutFile $proxyArchive -TimeoutSec 60
Expand-Archive -LiteralPath $proxyArchive -DestinationPath $proxyDownload
& (Join-Path $proxyDownload 'prooxy-main\claude-gpt-proxy\install-commands.cmd') --no-pause
if ($LASTEXITCODE -ne 0) { throw 'Claude GPT Proxy installation failed.' }

$proxyInstall = Join-Path $env:LOCALAPPDATA 'Programs\ClaudeGPTProxy'
$proxyOtherPaths = @($env:Path -split ';' | Where-Object { $_ -and $_.Trim().TrimEnd('\') -ne $proxyInstall })
$env:Path = (@($proxyInstall) + $proxyOtherPaths) -join ';'
& (Join-Path $proxyInstall 'claude-proxy.cmd') start
if ($LASTEXITCODE -ne 0) { throw 'The proxy is installed. Run claude-proxy start to retry startup.' }
