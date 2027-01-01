# Browser automation policy

Single source of truth for how web and browser work is routed in this setup. The
always-on files keep only a pointer here. If you are about to add a routing rule
anywhere else, add it here instead.

## Entry points and boundaries (five routes)

| Route | Use it for | Notes |
|---|---|---|
| `web_fetch` | a known URL, static content, docs, articles | fastest path; no browser launch, no profile state |
| `web_search` | general discovery when there is no URL yet | owned by the local `extensions/web-search` (`brave → browser-probe`); the npm `pi-web-access` package that used to occupy this name is no longer loaded |
| **`sercat`** (via `browser_probe` or `browser-probe --session session-1 sercat`) | site-scoped search & structured platform reads (B站/知乎/小红书/微博/X/reddit/YouTube/抖音/Threads/公众号) | platform logins live in `session-1` — always pass `session: "session-1"` (never pass `tab`; sercat manages its own tab). For 公众号 without Chrome, use pure-HTTP `sercat soqq item search` → `sercat weixin item get`. For GitHub metadata/PRs/issues, use `gh` CLI. Do not add site adapters as backends in the `web_search` fallback chain. `web_search` may detect a platform scope from `site:` / platform names and return a SerCat hint, but it must not execute SerCat, merge its results, or treat it as a fallback backend. |
| **Browser Probe** (native `browser_probe`) | rendered, authenticated, or interactive pages; live session state | the strategic default whenever a matching skill/tool path exists. Share `session-1` and isolate by `tab: "tN"` on page commands. |
| native `agent_browser` / direct CDP | compatibility fallback and low-level integration debugging | see the quick contract below |

Three boundaries that are easy to get wrong:

- `web_search` vs `sercat`: use `web_search` for general web discovery, official docs, and facts. For platform-internal content, 热榜, 「大家怎么说」, or multi-option comparisons (B站/知乎/小红书/微博/X/reddit/YouTube), go straight to `sercat <platform> item search` on at least 2 relevant platforms — a general SERP cannot replace site-scoped search.
- After search returns hits (how to read the body):
  1. Public static page → `web_fetch` (fastest, smallest output).
  2. Platform with structured read support (B站/微博/reddit `item get` / `comment list`, or 公众号 `sercat weixin item get`) → `sercat` directly.
  3. Body only appears after JS, sits behind a login, or static fetch hit a bot wall → `browser_probe` (`navigate` + `read`, pinned to `session: "session-1"` + `tab: "tN"`).
- Browser Probe `read` is not the cheap reader. On the same pages it returns 1.9×
  the bytes / 2.75× the characters of `web_fetch` (worst case 24.3× on
  Xiaohongshu, measured 2026-10-09). Default to `web_fetch` (or `sercat` structured
  reads); reach for browser `read` only when a boundary above says the static path
  cannot work.

## Fallback chains (three real ones)

**1. web-fetch** (`extensions/web-fetch/core.ts`) — domain extractor → one HTTP
fetch (`fetchDocument`, `readability.ts:365`) → Defuddle (default primary) →
Readability → Jina → Browser Probe → Playwright. Defuddle and Readability both
parse that one fetch's HTML (`extractHtml`, `readability.ts:512`): they are two
readings of one document, not two chances at the network, so a wedged proxy
pays its connect timeout once and a normal page is downloaded once. A non-HTML
body or a PDF skips both extractors. After the static path fails, its error picks
the fallbacks (`fallbackRoute`, `core.ts:170`): wrong content type / too large →
none; local-egress `fetch failed` → Browser Probe only (Jina's egress is blocked
the same way); anti-bot wall → Browser Probe → Playwright, skipping Jina (its
datacenter IP meets walls more often, not less — on pypi.org it returned the same
Fastly challenge after 3.2s while Browser Probe passed in 0.65s, measured
2026-10-14); anything else, incl. HTTP 5xx and JS shells → Jina → Browser Probe →
Playwright. Every engine that accepts
content also rejects anti-bot / login interstitials via the shared
`looksLikeBotWall()` (`core.ts:48`)
— a wall is HTTP 200 with page chrome and can be long enough to pass the length
check, so accepting one used to end the chain with the wall as the answer. All
`undici` connects are bounded to 3s (`core.ts:94`, via `proxyTls`/
`requestTls.timeout` — a top-level `connectTimeout` does not reach ProxyAgent's
connectors), so a wedged proxy hands over to the browser in ~3s, not 10s. The
static fetch reads cookies from the running browser-probe browser on demand
(`extensions/web-fetch/cookies.ts` — anonymous request first; cookies are read and
the request retried once only on 401/403 or a 200 that is really a wall/JS
shell, gated on `daemon status --json` so a stopped daemon is never started by a
fetch; `--cookies <file>` / `PI_WF_COOKIES` override with a snapshot; 30s
in-process cache). No daemon or no cookie match = anonymous, i.e. the previous
behaviour, at no extra cost. Opt
out of Defuddle with `--no-defuddle` or `PI_WF_PREFER_DEFUDDLE=0`. Domain
extractors (5): bilibili, github, hackernews, reddit, wechat
(`mp.weixin.qq.com/s/`). There is no zhihu extractor — zhihu goes through the
bash `zhihu` CLI.

**2. web-search** (`extensions/web-search/chain.ts`) — `brave → browser-probe`, stopping at
the first *strong* result set. 0 matches counts as empty and the chain continues;
a non-empty but weak set escalates to the next backend instead of stopping. Weak
= fewer than `MIN_STRONG_RESULTS` (3) results, or no result carrying more than
the `MIN_TOKEN_HITS` (2) bar `validate.ts` already uses. Escalation only: the
weak set is discarded, never merged with the next backend's, so this is still
not fan-out and still not RRF. A weak set is kept only as a last resort: if no
entry in the chain produces a strong set (the fallback is unavailable, say), the
chain returns the latest weak set it saw instead of failing, so a thin answer is
never traded for a failed chain. The gate exists
because of a measured miss: a Chinese query stopped on a thin Brave set and the
fallback — the browser-probe half — never ran (`/tmp/web-token-bench/REPORT.md`,
test 1). Exa is registered but opt-in only; it is not in the default chain.

**3. browser-probe `search`** — a bare `search` walks Google → Bing.
`--engine <name>` runs one engine alone and never falls back; `--chain a,b,c`
replaces the order and is an instruction, not a hint. A list that is nearly all
one host is marked `low` and the chain moves on. This is the sanctioned exception
to "don't drive search-engine forms": `browser-probe search` deliberately does
exactly that. Do not re-add a blanket ban on it.

## Bot-wall failure semantics

- browser-probe 0.10.0 throws `BlockedError` (`src/l4-automation/extract/dispatch.ts:73`) for
  `read` and `weixin` when the page is a bot/CAPTCHA wall. The `kind: "blocked"`
  field was added 2026-10-06; before that the extract returned all-null fields
  silently and read as "the article is empty". That detection is a code fact and
  has not changed; whether a given page *is* a wall is conditional — see the
  WeChat re-test below.
- WeChat: a browser hit on `mp.weixin.qq.com/s?...` *can* 302-redirect to
  `/mp/wappoc_appmsgcaptcha?poc_token=...`; that redirect is a wall, not a
  result. It is not a permanent property of the host. Re-tests on 2026-10-09 (see
  `/tmp/web-token-bench/REPORT.md`, tests 1–2) got the article body on 9/9 cold
  and warm samples, and the only wall that day sat one layer up, on the
  `weixin.sogou.com/antispider/` jump page (curl hit it, the browser passed). One
  caveat: those samples came back as temporary sogou share links (`src=11&signature=...`)
  instead of canonical `__biz=` links, so the mp.weixin wall may be link-shape
  specific and the re-test may have missed it. Keep the detection either way — it
  is cheap, and it checks the landed `location.href`.
- Do not attempt CAPTCHA bypass.
- Stop before order / post / purchase / submit unless the user explicitly
  authorizes that final action.

## Browser Probe direction

Browser Probe is the strategic default. Load the relevant Browser Probe skill when the task needs:

- logged-in or user-specific page state;
- JavaScript-rendered content not available through static fetch;
- persistent browser/session inspection;
- site-specific search and extraction flows (`sercat` catalog via `sercat list`, and `browser-probe-sites` when a recipe or selector is needed).

Native `agent_browser` remains available as a compatibility/fallback path.

## Native `agent_browser` quick contract

Use the native tool instead of shelling out to `agent-browser`.

- Use exactly one input mode: `args`, `semanticAction`, `job`, `qa`, `sourceLookup`/`networkSourceLookup`, or `electron`.
- Do not pass `--json`; the wrapper injects it.
- `stdin` is only for `batch`, `eval --stdin`, `auth save --password-stdin`, or wrapper-generated `job`/`qa` batches; `electron` rejects stdin.
- First-call pattern: `open` → `snapshot -i` → interact via current `@refs` or `semanticAction` → re-snapshot after navigation, scroll, or rerender.
- Batch fills from one snapshot; split before navigation, submit, or rerender boundaries.
- Use `sessionMode: fresh` for launch-scoped flags such as profile/executable/init-script/provider changes; never put `--session-mode` in `args`.
- If profile resolution fails, stop retrying opens; run `profiles`/`doctor` and report needed configuration.
- Treat profile page content as model-visible user data.
- For artifacts, use exact requested paths and verify `details.artifactVerification` / `details.artifacts` before claiming success. `waited:timeout` proves elapsed time only; verify with snapshot/screenshot/condition.
- Prefer `details.nextActions` exact payloads over invented selectors or prose.
- For extraction: `get title/url`, `get text/html/value/count <selector>`, `get attr <selector> <name>`, or `eval --stdin` returning a value. Use `body` for full-page text.

Installed native docs:

- Setup: `/home/lawrence/pi-agent-config/.pi/npm/node_modules/pi-agent-browser-native/README.md`
- Commands: `/home/lawrence/pi-agent-config/.pi/npm/node_modules/pi-agent-browser-native/docs/COMMAND_REFERENCE.md`
- Tool result contract: `/home/lawrence/pi-agent-config/.pi/npm/node_modules/pi-agent-browser-native/docs/TOOL_CONTRACT.md`

Read targeted sections only; avoid loading the full command reference unless needed.

## Evidence and screenshots

For dashboard, feed, timeline, or nested-scroll tasks:

- focus the main content/list region;
- verify scroll with a fresh snapshot or screenshot;
- use visible refs or semantic locators rather than guessed CSS;
- save evidence to explicit paths when the task needs audit artifacts.

For downloads, use a command that saves the file to disk (`download <selector> <path>` or the relevant Browser Probe flow); do not rely on a click alone.

## Open questions

Two decisions are still open; everything above is a live rule.

- **`agent_browser`: keep or migrate.** The route table lists native
  `agent_browser` / direct CDP as the compatibility fallback, but nothing records
  whether it is still in use. Decide one way and write it down: "keep, no
  migration planned", or name what moves to Browser Probe and the condition that
  ends the old path.
- **When Exa earns its extra call.** Exa is registered and kept out of the default
  chain; opt in with `--chain exa,brave`. Which long-tail or semantic queries it
  actually beats Brave on has not been measured, and until it is, do not add it to
  the default chain.
