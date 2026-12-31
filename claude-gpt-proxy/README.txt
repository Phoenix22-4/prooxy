=== QUICK START (v5.1) ===
 1. Run .\install-commands.cmd --no-pause from this folder in PowerShell.
    The installer puts the program in %LOCALAPPDATA%\Programs\ClaudeGPTProxy and registers it on your user PATH.
    Open a new PowerShell window to use claude-proxy from any folder.
 2. claude-proxy start          (provider base URL, visible API key, model ID)
    Enter your details or press Enter at each prompt to keep saved values.
    This updates the proxy and Claude Code settings as needed and opens the server window.
 3. claude                      (from your project folder once the proxy is running)
 On Windows, config lives in %LOCALAPPDATA%\ClaudeGPTProxy\proxy.config.json with logs in the logs subfolder.
 Run claude-proxy config to see the exact config path. An in-place upgrade can read the old config until you save.
 HTTP 401 during model discovery means the provider did not accept the credential for that endpoint. Start with the API key issued for your provider base URL.
 Use claude-proxy models to list the model IDs available through your key. If the provider cannot supply the list, get the exact model ID from its dashboard.
 Per session in PowerShell:  $env:ANTHROPIC_AUTH_TOKEN="sk-..."; claude-proxy start --model gpt-xxx --url https://...
 All commands: claude-proxy help      Details: CHANGELOG-v5.txt

=== v5.1 - dashboard at http://127.0.0.1:8787/ui (opens when the proxy starts), new settings.json, model gpt-6.2-sol. Claude Code tool calls are repaired (names, argument names, paths, enums). v5.0 - GPT keeps its reasoning between tool calls, any OpenAI-style model name works, live thinking, <think> tags, documents, stop sequences. Details: CHANGELOG-v5.txt ===
New optional keys in proxy.config.json: thinkLive, echoReasoning, chatReasoningEcho, chatEffortWithTools, passthroughModels, inlineThink, extraBody (see the example file).
Test it: run-tests.cmd (fake provider, no internet).

=== v4.2 rev 4 - cache fix, cost tracking, per-chat models (details: CHANGELOG-v4.txt, top section) ===
WHY ASTRA COST ~$1.2 PER STEP AND SOL SOMETIMES JUMPED FROM $0.02 TO $0.4: every tool step re-sends the whole conversation. When the provider
reuses its prompt cache the repeat costs 10% (sol) or 20% (astra) of the input price; when it does NOT reuse it, the same tokens cost 100%.
Astra is 4x the price per token AND its cache discount is smaller, so one miss on a 150k-token chat is ~$1.2 (a hit is ~$0.27).
New commands:  cost  (spend per model / per chat, cache hit %, misses and what they cost; cost reset)   cache  (cache-key status + last verdict per chat)
Every log line now ends with  cache NN%  $x.xxx .  A miss is logged as a WARN with the reason: "identical request" = the provider did not reuse its cache;
"history rewritten at item N" = Claude Code edited old messages (nothing the proxy can change). logs\proxy.log and logs\usage.csv are written next to the proxy.
proxy.config.json (see the example): promptCacheKey (default on), cacheRetention (default off; try "24h" only if the provider accepts it), prices (USD per 1M tokens, cache = share of the input price).
Different models in different chats: unchanged and re-tested - each chat follows its own Claude Code model; "model astra @2" moves one chat; the cache key is per chat AND per model.

=== v4.2 - model slots (sol/astra), a different model in every chat, fair scheduling across chats, tier thinking profiles, XML behavior.md. Details: CHANGELOG-v4.txt ===
New console commands: chats | model | model astra [@N|all] | model default astra | model opus=sol | model auto [@N] | verbosity auto
New in proxy.config.json: aliases, slots, tiers.<tier>.{effort,summary,thinkChars,thinkStyle,verbosity}, maxConcurrency, syncSettings, settingsPath (see proxy.config.json.example)

=== DIFFERENT MODEL IN DIFFERENT FOLDERS / CHATS (sol in one, astra in another, at the same time) ===
Every Claude Code chat tells the proxy which model it wants, and the proxy follows each chat separately.
 1) Per chat, while running:   /model   inside that chat (the proxy follows at once; other chats are not affected)
 2) Per window:                claude-astra.cmd  /  claude-sol.cmd   (run from the folder you want; they use  claude --model <name>)
                               Copy them to a folder that is on your PATH, or run them with the full path (in PowerShell: .\claude-astra.cmd).
 3) Per folder, permanently:   copy project-astra.settings.local.json.example to  <your folder>\.claude\settings.local.json
                               (new chats opened in that folder start on astra; all other folders keep sol)
 4) From the proxy window:     chats  (see every chat)   model astra @2  (move chat #2 to astra)   model auto @2  (back)
Both chats can run at the same time; the proxy takes turns between them so neither starves the other.
Not verified with the live provider: that your Claude Code accepts the astra name in --model / settings (the proxy lists it in /v1/models).


=== v4.0 - see CHANGELOG-v4.txt ===

Claude Code on GPT models - local proxy v3.2
============================================
Needs Node 18+. No npm install.

START
 1. Copy settings.json to %USERPROFILE%\.claude\settings.json (back up the old one first).
 2. Double-click start-proxy.cmd and leave the window open. It reads ANTHROPIC_BASE_URL, ANTHROPIC_AUTH_TOKEN and
    ANTHROPIC_MODEL from Windows (or from proxy.config.json - copy proxy.config.json.example to use it).
 3. Run: claude          Inside Claude Code switch with /model gpt-6.2-sol or /model <astar name>.

LIVE COMMANDS (type in the proxy window, or use proxy-ctl.cmd from another window)
  status              health, counters, current modes
  refresh             reset connections + learned limits, reload settings - like a fresh start, no restart needed
  refresh hard        same, and cut running requests (they retry by themselves)
  stream on|off|auto  streaming towards the provider: forced on, forced off, or auto
  api auto|responses|chat      effort auto|client|low|medium|high|off      thinking auto|on|off      behavior on|off      model <name>      debug on|off      quit
  Example from any window:  proxy-ctl refresh        proxy-ctl stream auto

STREAM: what the "false" means
  The log shows two things:  claude:stream|single  = what Claude Code asked for (Claude Code itself drops to "single"
  for one request after a streaming error, then goes back).  provider:stream|single = what the proxy uses towards
  the provider. The proxy always converts correctly in both directions.
  In AUTO (default) the proxy streams to the provider; if the connection keeps breaking it switches to single replies
  and returns to streaming by itself after 3 good replies (or 5 minutes). Force it with "stream on" / "stream off".

WHY IT NOW KEEPS WORKING IN LONG SESSIONS
  - own connection pool; idle connections are never reused; the pool is renewed after repeated network errors
  - automatic IPv4 fallback, request timeouts (no more silent hangs), retries with growing waits
  - errors that arrive inside a stream (rate limit, dropped connection) are retried before Claude Code sees them
  - one shared cool-down after a rate limit, and at most 3 provider requests at once (PROXY_CONCURRENCY) so
    several chats do not fight for the same quota
  - never crashes on internal errors; start-proxy.cmd restarts it if it ever stops unexpectedly
  - requests are numbered (#12) in the log so several chats can be told apart

NOTES
  "401 unauthorized client" comes from the provider (agentrouter.org), not from the proxy; the proxy retries it twice
  but does not pretend to be another client. Rate limits are the provider's too; the proxy waits and retries.

WHAT THE PROXY DOES NOT CHANGE
  The proxy sends GPT exactly what Claude Code sends (messages, tools, token limit). Effort, compaction and everything
  else come from Claude Code / settings.json. Effort follows Claude Code (you run it on high, so work requests run on high); side requests such as titles use low. Type  cap medium  or  effort medium  to slow-down-proof it.

THE LOG - one line per request, written when it finishes
  13:21:34  OK     #2   gpt-6.1-sol  msgs=66 tools=25 ~74k tok   387.6s
  13:22:18  OK     #5   gpt-6.1-sol  msgs=11 tools=25 ~29k tok    23.2s  rate-limited x1
  13:24:25  FAIL   #1   gpt-6.1-sol  msgs=32 tools=25 ~40k tok   561.0s  connection aborted
  13:49:17  WAIT   #1 74k 57s rate-limited x2 | #2 71k 49s in line      (one summary line, only for slow requests)
  13:23:15  WARN   network down (cannot resolve agentrouter.org) - waiting for it to come back
  OK / FAIL / ABORT (Claude Code closed it) / CANCEL (you cut it)  -  INFO / WARN = events.  Retries are folded into the
  request's own line (rate-limited xN, retried xN) instead of printing a line each.

BEHIND THE SCENES (3.2)
  - Silence watchdog: some gateways hold a connection open with keep-alive pings while stuck. After 300s without any
    text or tool output the proxy cuts that connection and retries (the limit doubles each time).  silence 600 | silence off
  - Rate limits: waits 5, 10, 20, 30, 30, 30, 45, 60s (up to 8 tries); one shared cool-down so chats do not hammer the provider.
  - Network/DNS down: one shared wait until the provider name resolves again (up to 5 minutes), then everything resumes.
  - Commands: requests, cancel <#>|all, logs [n], clear (clean live log), progress, silence, heavy, plus refresh / stream.
    "help" only prints text - nothing is paused. Use  clear  to return to the live log.
  - Optional: "heavy 20000" makes very large requests run one at a time (off by default).
  - Quit: type  quit  (Ctrl+C in a .cmd window asks "Terminate batch job (Y/N)?" - answer Y).

CLAUDE-LIKE BEHAVIOUR (added to 4.0)
  - behavior.md: short agent-discipline instructions (read before edit, keep going, verify, be concise) added to GPT's instructions
    for real agent work only (requests with tools). Edit the file any time (no restart), or type  behavior off.
  - Thinking: GPT's reasoning summary is shown in Claude Code as a thinking block (thinking auto|on|off). If the provider refuses
    summaries the proxy turns it off by itself.
  - Tool arguments are repaired to the tool schema ("5" -> 5, "true" -> true, null optional fields removed), so tools fail less.
  - Cached tokens are reported the Anthropic way (cache_read_input_tokens), so Claude Code's context counting is accurate.
  - settings.json: autoCompactWindow 200000, effortLevel high.

FROM THE FREE-CLAUDE-CODE / CLAUDE-CODE-PROXY STUDY (also in 4.0)
  - doctor            type  doctor  (or: proxy-ctl doctor). Sends one real test request through the whole path and tells you
                      first-byte time, first-text time, errors, API mode, dropped parameters. Run it first when anything is slow.
  - Extra keys       your Windows variable ANTHROPIC_AUTH_TOKEN is the main key (if it is not set, the first line of extra-keys.txt
                      becomes the main key). Further lines are backups: used in order when the main key is rejected or out of quota.
  - Backup models     your Windows variable ANTHROPIC_MODEL is the main model (if it is not set, the first line of extra-models.txt becomes the main model). Put backups in extra-models.txt (one per line); they are
                      tried in order only when the main model fails (404 / 5xx / 429 after retries) and are also listed in /model.
  - Tier routing      "tiers": {"opus":{"model":"gpt-6.1-sol","effort":"high"},"sonnet":{"effort":"medium"},"haiku":{"model":"gpt-6.1-astar","effort":"low"}}
                      Claude Code's opus / sonnet / haiku / fable choices go to the model and effort you set (effort: client|off|low|medium|high).
  - Answer length     verbosity is HIGH by default. Type  verbosity low|medium|high|off  in the proxy window (or set "verbosity" in proxy.config.json) to change it.
  - Token saving      one tool result bigger than maxToolResultChars (default 80000) is cut in the middle (start and end kept).
  - Rate limit        rpm <n> spaces out requests if the provider limits requests per minute (off by default).
  - If the provider rejects an optional setting (verbosity, reasoning, prompt_cache_key ...) the proxy drops just that setting and goes on.
  - Log file          logs\proxy.log (rotates at 2 MB). Everything shown in the window is also saved there.
  - install-settings.cmd: backs up your current %USERPROFILE%\.claude\settings.json (dated copy) and installs the one from this folder.
