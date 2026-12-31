# Claude Code Proxy v6

A small program that sits between **Claude Code** and any AI provider. Claude Code talks to it like it is Anthropic. The proxy turns every message into the format your provider understands, and turns the answer back into the format Claude Code expects, with thinking blocks, tool calls, usage numbers and compaction all working.

It works with three kinds of provider:

| Format | Used by | What the proxy does |
|---|---|---|
| `responses` | OpenAI style "Responses API" | translates both ways |
| `chat` | OpenAI style "Chat Completions" (most gateways, DeepSeek, Kimi, Qwen and so on) | translates both ways |
| `anthropic` | providers that already speak Anthropic (for example a `/anthropic` endpoint) | sends the request on as it is |

It needs only **Node.js 18 or newer**. There are no npm packages to install.

Licensed under the [MIT License](../LICENSE). If this project helps you, please [star it](https://github.com/Phoenix22-4/prooxy) and share it.

---

## What is new in v6

| Area | Before (5.x) | Now (6.0) |
|---|---|---|
| Providers | one provider | **many providers** at once, each with its own token, URL, format, limits and learned settings |
| Tokens | one key in a Windows variable | read from **an environment variable, a file, a key file made for you, or from Claude Code's own request**. Nothing is built into the code and nothing is guessed |
| Model names | guessed from the name | **explicit**: `provider/model`, a `routes` table, or a `models` list per provider |
| Anthropic-format providers | not supported | **supported** (passes through, with queue, retries, usage and cost) |
| Failover | none | a provider can name a **fallback** that answers if it is down (429, 5xx, timeouts) |
| Compaction | the whole history is sent again | **condensed** (about 80 to 90 percent fewer tokens), **local** (0 tokens), or the old way. It never fails: if the model fails, a local summary is used |
| Overthinking | same effort on every step | **adaptive effort**: routine steps (after a search or a good edit) run at low effort, the first step of a new request keeps full effort |
| Credits | cache key only | old tool results are trimmed in steady steps so the provider cache keeps working, plus the savings above and a `savings` report |
| Many chats | fixed limit | the limit **follows the provider**: it halves on rate limits and grows back by one while things are fine |
| Memory | unbounded request bodies | body size limit, back-pressure on slow clients, steady memory (measured, see below) |
| Dashboard | one provider | providers table, savings panel, per-provider detail and commands |
| Install | Windows installer | **Windows, Linux/macOS, npm**, `claude-proxy update`, `claude-proxy uninstall` |
| Config | edit by hand | `claude-proxy provider add`, `route set`, `compaction` ...; changes are picked up **without a restart** |
| Metrics | none | `/metrics` in Prometheus format |

All the older features stay: thinking blocks that survive tool calls, tool call repair for Claude Code's tools, the `/model` per chat, the cost and cache report, the first-run model check and so on.

---

## Install

### Windows (PowerShell)

```powershell
irm https://raw.githubusercontent.com/Phoenix22-4/prooxy/main/claude-gpt-proxy/install.ps1 | iex
```

It copies the program to `%LOCALAPPDATA%\Programs\ClaudeGPTProxy`, adds it to your user PATH, and keeps your settings in `%LOCALAPPDATA%\ClaudeGPTProxy`. Open a **new** PowerShell window afterwards.

### Linux and macOS

```sh
curl -fsSL https://raw.githubusercontent.com/Phoenix22-4/prooxy/main/install.sh | sh
```

It installs to `~/.local/share/claude-gpt-proxy` and links `claude-proxy` into `~/.local/bin`.

### With npm (any system)

```sh
npm install -g github:Phoenix22-4/prooxy
```

Your settings live in your user folder, so an npm update never touches them.

### From the source

```sh
git clone https://github.com/Phoenix22-4/prooxy.git
cd prooxy/claude-gpt-proxy
node cli.js help
```

Check the install: `claude-proxy version`.

## Update

```powershell
claude-proxy update --check     # only compare versions
claude-proxy update             # get the latest; stops the proxy, updates, starts it again
```

It keeps your config and tokens. It knows if you installed with npm, with git, or with the installer, and updates the right way. The repository it reads from is `Phoenix22-4/prooxy`; change it with `"updateRepo"` in the config or `CCP_REPO`.

## Uninstall

```powershell
claude-proxy uninstall            # remove the program; keep your config, token files and logs
claude-proxy uninstall --purge    # remove everything, including config, token files and logs
```

Uninstall does these things, in this order:

1. stops the proxy and turns off automatic start;
2. **points Claude Code back**: it removes the proxy settings it wrote in `~/.claude/settings.json` (base URL, the `proxy-local` token and the model names), after making a backup. Settings that do not point at this proxy are left alone (`--keep-settings` skips this step);
3. removes the program, the command and the PATH entry (Windows), or the symlinks (Linux/macOS), or runs `npm uninstall -g` (npm).

---

## Quick start

1. **Add a provider.** The token never has to be written in the config:

   ```powershell
   claude-proxy provider add
   ```

   It asks for a name, the base URL, the format (`auto` is fine) and where the token comes from:
   1. an **environment variable** (you give its *name*),
   2. a **file** that holds the token,
   3. **paste it now** (it is saved in its own key file, readable only by you),
   4. the token **Claude Code sends** with each request.

   Everything can also be given as flags:

   ```powershell
   claude-proxy provider add --name mygate --url https://gate.example --format auto --key-env GATE_KEY --model gpt-x --models "gpt-*" --default
   ```

2. **Start the proxy.** A window with the live log opens, and so does the dashboard:

   ```powershell
   claude-proxy start
   ```

   At start it asks every provider for its model list and warns if your model is not in it.

3. **Point Claude Code at it** (backs up your settings first):

   ```powershell
   claude-proxy settings               # names the real model everywhere
   claude-proxy settings --identity    # recommended: see "Claude identity mode"
   ```

4. **Use Claude Code** as normal: `claude`.

5. **Check it** any time: `claude-proxy status`, `claude-proxy provider test`, `claude-proxy savings`, or open the dashboard with `claude-proxy ui`.

---

## Providers

Settings live in `proxy.config.json` (Windows: `%LOCALAPPDATA%\ClaudeGPTProxy`). A full example is in `proxy.config.json.example`.

```json
{
  "providers": {
    "mygate": {
      "baseUrl": "https://gate.example",
      "format": "auto",
      "apiKeyEnv": "GATE_KEY",
      "model": "gpt-x",
      "models": ["gpt-*"],
      "fallback": ["deepseek"]
    },
    "deepseek": {
      "baseUrl": "https://api.deepseek.example/anthropic",
      "format": "anthropic",
      "apiKeyFile": "C:\\keys\\deepseek.key",
      "model": "deepseek-chat",
      "models": ["deepseek-*"]
    }
  },
  "defaultProvider": "mygate",
  "routes": { "haiku": "deepseek/deepseek-chat" }
}
```

### Where a token can come from

| Key | Meaning |
|---|---|
| `apiKeyEnv` | the **name** of an environment variable that holds the token (comma separated lists are allowed) |
| `apiKeysEnv` | a list of variable names, used for key rotation |
| `apiKeyFile` | a file with the token (first line, or one per line); read again on `refresh` |
| `apiKey` / `apiKeys` | the token written in the config (works, but the options above keep it out of the file) |
| `apiKeyFrom: "request"` | use the token Claude Code sends. Placeholders such as `proxy-local` are never sent on |

Tokens are never printed in the log, the dashboard, the status text or `/metrics`. If a provider has more than one key, a rejected key (401/403) moves to the next one.

How the token is sent is a setting too: `authHeader` (default `authorization`), `authScheme` (default `Bearer`, use `""` for a bare token) and `headers` for any extra header your provider wants. For `anthropic` format providers the default sends both `x-api-key` and `authorization`; set `authHeader` to send only one.

### How the proxy chooses a provider

Never from a guess about the model name. In this order:

1. `provider/model` (for example `deepseek/deepseek-chat`): that provider, with the prefix removed.
2. `routes`: a name or a Claude tier (`haiku`, `sonnet`, `opus`, `fable`) mapped to `provider/model` or just `provider`.
3. A provider whose `models` list contains the name (exact, or with `*` as wildcard).
4. The default provider.

```powershell
claude-proxy route set haiku deepseek/deepseek-chat     # small background jobs go to a cheap model
claude-proxy route list
```

### Failover

```json
"mygate": { "...": "...", "fallback": ["deepseek", "other/model-y"] }
```

If `mygate` answers 429, a 5xx or times out **before any answer has started**, the same request goes to the next provider and Claude Code sees no error. A provider with a fallback does not sit in long retry loops (it tries twice, then hands over). After the answer has started, a failure is reported as it is, because half an answer cannot be moved.

### Other provider options

`model`, `smallModel`, `models`, `prices` (USD per million tokens, for the spend report), `concurrency`, `maxConcurrency`, `retries`, `rateLimitRetries`, `stream`, `aliases`, `slots`, `tiers`, `contextWindow`, `autoCompactWindow`, `extraBody` (extra request fields per model), `modelCheck`. For `anthropic` format: `forwardBeta`, `stripFields`, `maxOutput`, `idleSeconds`.

Old single-provider configs (a plain `baseUrl`, `apiKey`, `model` at the top) keep working. The first `provider add` moves them into a provider called `default`.

---

## Claude identity mode (how Opus, Sonnet, Haiku and Fable behave)

Claude Code treats its models differently: **Haiku** does quick side jobs (titles, command checks, small summaries), **Sonnet** is the everyday model, **Opus** is for hard thinking and plan mode, and **Fable** is the strongest tier. Claude Code also turns on features by model name (thinking style, effort levels, context size).

If you name your own model everywhere in Claude Code's settings, Claude Code can no longer tell these jobs apart. Identity mode keeps the Claude names and lets the proxy decide what answers:

```powershell
claude-proxy settings --identity
claude-proxy route set haiku  cheapgate/small-model
claude-proxy route set sonnet mygate/gpt-x
claude-proxy route set opus   mygate/gpt-x-pro
claude-proxy route set fable  mygate/gpt-x-pro
```

Each tier then gets its own **working profile**, even when two tiers use the same real model:

| Tier | Reasoning effort | Reasoning summary | Answer length |
|---|---|---|---|
| Haiku | low | concise | short |
| Sonnet | the provider's default (lowered on routine steps) | follows the effort | medium |
| Opus | follows Claude Code's own effort setting | follows the effort | long and thorough |
| Fable | high | detailed | long and thorough |

You can change a profile in `tiers` (`effort`, `summary`, `thinkChars`, `thinkStyle`, `verbosity`, and `model` to give one tier its own model). The status line of Claude Code shows the Claude name; the real model is in `claude-proxy status` and on the dashboard.

---

## Thinking blocks

* A provider's reasoning summary is sent to Claude Code as a **thinking block**, with a signature, the way Anthropic does it. Long thinking appears **live** while it is written; short thoughts are kept back a moment so a failed request can still be retried quietly.
* For OpenAI style providers the signature carries the provider's **encrypted reasoning**, so the model keeps its train of thought across tool calls (only for the tool loop that is still running; old turns are not sent again, which keeps requests small). If a provider refuses it, the proxy retries without it and remembers.
* If there is no summary text, a `redacted_thinking` block keeps the state.
* `<think> ... </think>` at the start of an answer (DeepSeek, Qwen and similar) becomes a thinking block. `reasoning_content` and `reasoning_details` are read too, and sent back during tool use for models that need it.
* **Adaptive effort** (against overthinking): on a step that only continues the work, the effort is lowered. After a search or list (`Glob`, `Grep`, `LS`), after a successful `Edit`, `Write` or `TodoWrite`: **low**. After `Read`, `Bash`, `WebFetch`, `Task`: at most **medium**. A new message from you, or any error: your normal effort. Turn it off with `"adaptive": "off"` or tune `lowAfter` and `mediumAfter`.

---

## Tools and Claude Code features

The proxy repairs what models often get slightly wrong, so Claude Code's own tools accept the call:

* tool names (`read`, `functions.Read` become `Read`), argument names (`path` becomes `file_path`, `cmd` becomes `command`, `regex` becomes `pattern`), forbidden extra keys removed;
* relative paths become full paths where the tool asks for an absolute path;
* wrong enum words (`in-progress` becomes `in_progress`), numbers sent as text, a command sent as a list, empty optional fields;
* `TodoWrite` items get their `activeForm`; the same call written twice in one turn is sent once;
* tool schemas without `type` or `properties` are fixed before sending;
* **parallel tool calls** are supported end to end (turn them off with Claude Code's own setting; the proxy then sends `parallel_tool_calls: false`);
* documents (PDF, text) are passed on; stop sequences work on providers that cannot do them;
* `tool_reference` blocks (tool search) become readable text;
* the **Skill** tool and slash commands are ordinary tools and work the same way.

Not supported: Anthropic's **server-side** tools. The `WebSearch` tool of Claude Code needs a search service on the provider side; with a non-Anthropic provider it cannot return real results. `WebFetch` works (Claude Code fetches the page itself).

---

## Compaction

Claude Code compacts when the conversation gets long (automatic) or when you type `/compact`. It sends the **whole history** plus a "write a summary" request. That is the most expensive request of a session, and the provider's cache cannot help it.

```powershell
claude-proxy compaction model       # default; v5.1-compatible native compaction
claude-proxy compaction local
claude-proxy compaction condensed
```

| Mode | What happens | Tokens | Notes |
|---|---|---|---|
| `model` | Claude Code's native compaction request passes through to the provider, as in v5.1 | full history and provider usage | default; depends on the provider completing the summary request |
| `local` | the proxy writes the summary itself from the transcript, no model call | **0** | keeps every user message, files touched, errors, the to-do list and the latest work; does **not** contain the model's private reasoning, so it re-reads files when needed |
| `condensed` | the proxy turns the history into a short transcript and asks the model to summarise it | about **80 to 90 percent fewer** | summary output is capped at 4,096 tokens; if the model fails or answers too little, the local summary is used |

The dashboard's Context & compaction panel shows the last compaction's input and summary output tokens. A `~` marks a local estimate; provider-reported counts are shown when available. `model` can still be interrupted by provider outages; choose `local` to remove the compaction provider call entirely.

For cost estimates, `prices` entries accept `in` and `out` USD per million tokens, optional `cache` (cached-input price as a fraction of input price), and optional `group` multiplier (default `1`). These are estimates based on provider-reported usage, not provider billing records. AgentRouter's public pricing endpoint exposes quota ratios, not account-specific USD rates; configure the USD rates and group ratio from your account's billing details.

Also: tell Claude Code the real context size with `claude-proxy context <tokens>` (it sets `CLAUDE_CODE_MAX_CONTEXT_TOKENS` and the auto-compact window). If a provider refuses a request for size, the proxy answers `prompt is too long: <sent> tokens > <limit> maximum` with the provider's real numbers, which Claude Code understands, and it learns the limit.

---

## Saving credits and time

`claude-proxy savings` (or the dashboard) shows what was kept out of requests. The ways it saves:

1. **Compaction** as above.
2. **Old tool results are trimmed.** In messages older than the last 14, results longer than 3000 characters keep their start and end. The cut point moves in steps of 10 messages, so the same old message is cut the same way on every request in between and the provider's prompt cache keeps working. Tune with `saver`: `{ "trim": true, "over": 3000, "keepRecent": 14, "step": 10 }`, or `"saver": false`.
3. **Adaptive effort** (see above): fewer reasoning tokens on routine steps.
4. **Prompt cache key** per chat, and old reasoning is not sent again.
5. **Small side jobs** (titles, short checks) run light: low effort, no extra instructions.
6. **Failover** to a cheaper provider is your choice through `fallback` and `routes`.

Spend is estimated from `prices` and cached-token rates when the provider reports them (marked as partial when unknown). Nothing is guessed for a model with no price.

---

## Many chats at once

* One queue per provider; every chat always gets one slot, then the rest are shared fairly (the chat with the fewest running requests goes first, short side jobs before long ones).
* The limit **follows the provider**: it starts at `concurrency`, halves when the provider rate limits (429), and grows back by one after ten good answers, up to `maxConcurrency`. Turn it off with `"adaptiveConcurrency": false`.
* Huge requests have their own small lane so they do not block quick ones.
* Providers do not slow each other: each has its own queue, connections and learned limits.

---

## Memory and speed

Measured with `node tests/stress.js` (fake provider on the same computer, so these are the proxy's own costs):

| Check | Result |
|---|---|
| small request, time to first byte | about 2 ms |
| large request (582 KB, 121 messages), whole translation and answer | about 14 to 17 ms (median), 28 ms (p95) |
| 8 chats at once | about 450 requests per second |
| memory | about 67 MB at rest, 110 to 125 MB under load, **steady** over thousands of requests |

What keeps memory bounded: request bodies over `maxBodyMb` (64) are refused with 413; a slow client is paused instead of buffered (back-pressure, for Anthropic-format providers); logs, recent requests and idle chats are capped and pruned; summaries are built once. Real answers take as long as your provider takes; the proxy adds milliseconds.

---

## Dashboard

`http://127.0.0.1:8787/ui` (opens at start; `"openUi": false` stops that). It shows requests, tokens, cache share, spend, a providers table (click one to see its details and run commands on it), savings, running and recent requests, chats, the live log, controls and a copy-ready settings snippet. Recent requests show provider-reported input/output beside local estimates; estimates are approximate (about 4 UTF-8 bytes per token), and output estimates cannot include hidden reasoning. Provider billing records remain authoritative. Only this computer can open the dashboard; tokens are never shown; its buttons only work from the page itself.

## Commands

| Command | What it does |
|---|---|
| `claude-proxy start` / `stop` / `restart` / `status` / `ui` | run it |
| `claude-proxy provider list \| add \| remove \| default \| key \| test` | providers and their tokens |
| `claude-proxy route list \| set \| remove` | which provider answers which name or tier |
| `claude-proxy compaction [mode]` | how `/compact` is done |
| `claude-proxy savings` | tokens kept out of requests |
| `claude-proxy settings [--identity] [--dry-run] [--full]` | write Claude Code's settings (backup first) |
| `claude-proxy context [tokens]` | tell Claude Code the real context size |
| `claude-proxy models` / `model <name>` | list or switch models |
| `claude-proxy update [--check]` / `version` / `uninstall [--purge]` | maintenance |
| `claude-proxy autostart on \| off` | start at Windows sign-in |
| `claude-proxy claude [args]` | start the proxy if needed, then Claude Code |
| `claude-proxy doctor` / `logs` / `cost` / `refresh` | checks and reports |

Inside the proxy window you can type `help`, `providers`, `use <name>`, `status all`, `models`, `compaction`, `savings`, `refresh`, `logs`, `quit`, and add `@name` to aim a command at one provider.

## Security

* The proxy listens on `127.0.0.1` only. If you set `PROXY_HOST` to something else, set `"proxyKey"` too, and clients must send that key (`x-api-key` or `Authorization: Bearer`).
* Tokens come from variables, files or key files. They are not written to the log or any page.
* The dashboard and `/admin` accept local connections only, and the dashboard buttons need a header another website cannot send.
* Your provider's own rules still apply. The proxy sends your tokens only to the provider they belong to.

## Settings reference (global keys)

`providers`, `defaultProvider`, `routes`, `compaction`, `adaptive`, `saver`, `proxyKey`, `maxBodyMb`, `openUi`, `ui`, `updateRepo`, `syncSettings`, `settingsPath`, `effort`, `thinking`, `behavior`, `contextWindow`, `autoCompactWindow`, `thinkLive`, `thinkLiveMinChars`, `echoReasoning`, `chatReasoningEcho`, `inlineThink`, `passthroughModels`. Any provider key may also be set globally as a default for every provider. The file is watched: save it and the running proxy reloads (or type `refresh`).

## If something goes wrong

| You see | Do this |
|---|---|
| `claude-proxy` is not recognised | open a new PowerShell window; or run the install command again |
| "Provider X is OFF" in the window | its token source is missing: the log says which variable or file. Fix it, then `claude-proxy refresh` |
| 401 or 403 from a provider | `claude-proxy provider key <name>` to give a new token |
| "issue with the selected model" in Claude Code | `claude-proxy models`, then `claude-proxy model <name>` |
| compaction fails | `claude-proxy compaction local` always works |
| port 8787 is in use | `claude-proxy stop`, or close the other proxy window |
| Claude Code still uses the old model | close it and open it again |
| anything else | `claude-proxy logs 80` and `claude-proxy doctor` |

## Issues fixed since 5.x

* One provider only; the learned settings of one provider could leak into another. (Now one engine per provider.)
* Provider choice depended on the model name. (Now explicit routes.)
* Tokens could only come from one variable. (Now variables, files, key files, or the request.)
* Compaction sent the whole history, could call tools, and could fail on a slow or small-output provider. (Now condensed/local, never fails.)
* "Prompt too long" errors used the proxy's guess instead of the provider's numbers. (Fixed in 5.3, kept.)
* Old reasoning blobs and huge old tool results were sent again on every request. (Now only the live tool loop; old results are trimmed in cache-friendly steps.)
* A fixed concurrency limit either wasted capacity or caused 429 storms. (Now adaptive.)
* The installer copied a fixed list of files and would have missed the new `lib` folder. (Now it copies the folder as a whole.)
* Uninstall left Claude Code pointing at a dead proxy. (Now it points Claude Code back.)

## What is tested, and what is not

Run `run-tests.cmd` (Windows) or `npm test` (any system). About 130 checks run against fake providers: all three formats, routing, token sources, failover, compaction modes, adaptive effort, trimming, the dashboard, the commands, install files, and uninstall. `node tests/stress.js` measures speed and memory.

Not tested here: a real provider or a real Claude Code session; the Windows-only steps (opening the proxy window, PATH changes, autostart) were written with standard calls but not run on Windows by the author of this version. What DeepSeek and other providers add to their Anthropic-style endpoints was taken from public descriptions, so check your provider's own documentation.

## Project layout

```
claude-gpt-proxy.js     the hub: server, routing, commands, dashboard data
lib/engine.js           one engine per OpenAI-format provider (translation, queue, retries)
lib/passthrough.js      engine for Anthropic-format providers
lib/providers.js        provider list, token sources, routing rules
lib/compaction.js       condensed and local summaries
lib/adaptive.js         adaptive effort and trimming of old tool results
lib/capture.js          failover and compaction helpers
lib/cli-extra.js        update, provider, route, uninstall ...
cli.js                  the claude-proxy command
ui.html                 the dashboard
behavior.md             extra instructions for models that work through Claude Code's tools
tests/                  run-tests.js, v6-tests.js, cli-v6-tests.js, stress.js
```
