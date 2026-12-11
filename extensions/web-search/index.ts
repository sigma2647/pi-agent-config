/**
 * Web Search — 多后端回退链版
 *
 * 默认链：brave → browser-probe
 * 配置：
 *   - PI_WEB_SEARCH_CHAIN="brave,browser-probe"
 *   - PI_WEB_SEARCH_TIMEOUT_BRAVE / _BROWSER_PROBE  (毫秒)
 *   - PI_WEB_SEARCH_TOTAL_TIMEOUT  (毫秒，默认 25000)
 *   - PI_WEB_SEARCH_BROWSER_PROBE_BACKEND=auto|harness|playwright
 *   - PI_WEB_SEARCH_ENGINE=google|bing  (默认 google→bing，逐个回退)
 *   - PI_WEB_SEARCH_CDP_URL  (显式指定浏览器调试端口；不设时自动用
 *     browser-probe 当前 session 的浏览器，再退回 127.0.0.1:9222)
 *   - PI_WEB_SEARCH_CDP_DISCOVER=0  (关掉上面的自动发现)
 *   - BRAVE_SEARCH_API_KEY  (Brave 后端启用条件)
 *
 * 运行时调用参数 chain 数组可临时覆盖。
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import {
  truncateHead,
  DEFAULT_MAX_BYTES,
  DEFAULT_MAX_LINES,
} from "@earendil-works/pi-coding-agent";

import { tryLoadEnv } from "../_common/tools/cli-helpers.ts";
import { registerBackend, registerDefaultBackends, runChain, loadConfig, listBackends, FAST_OPTION_DESC } from "./chain.ts";
import { detectSerCatHints } from "./operators.ts";
import type { SerCatHint } from "./operators.ts";
import type { BackendAttempt, SearchResult } from "./backends/types.ts";

tryLoadEnv();

// Re-exports for third-party extensions that want to register additional
// backends without reaching into internal paths. A separate extension can
// `import { registerBackend } from "pi-web-search"` (or relative-import this
// module) and call `registerBackend({...})` from its own `default` entry
// point — the new backend then joins the existing fallback chain and can be
// selected via `PI_WEB_SEARCH_CHAIN` or `--chain`. Keeping this surface
// small and stable; do NOT re-export internal validation / filter helpers.
export { registerBackend, listBackends };
export type { Backend, SearchOptions, SearchResult, BackendAttempt } from "./backends/types.ts";

registerDefaultBackends();

function formatResults(backend: string, results: SearchResult[]): string {
  const lines: string[] = [`[backend: ${backend}] (${results.length} results)`, ""];
  results.forEach((r, i) => {
    lines.push(`${i + 1}. **${r.title}**`);
    lines.push(`   ${r.url}`);
    if (r.snippet) lines.push(`   ${r.snippet}`);
    lines.push("");
  });
  return lines.join("\n");
}

// JSON variant for the pi-internal tool call path. Agents handle structured
// JSON more reliably than markdown lists, and snippets often contain markdown
// bytes that confuse downstream parsers. Human surfaces use `formatResults()`.
function formatResultsJson(backend: string, results: SearchResult[], sercatHint: SerCatHint[] = []): string {
  return JSON.stringify({ ok: true, backend, count: results.length, results, sercat_hint: sercatHint }, null, 2);
}

function formatFailureJson(query: string, attempts: BackendAttempt[], sercatHint: SerCatHint[] = []): string {
  return JSON.stringify(
    {
      ok: false,
      query,
      sercat_hint: sercatHint,
      attempts: attempts.map((a) => ({
        name: a.name,
        kind: a.status.kind,
        reason: a.status.kind === "ok" ? undefined : a.status.reason,
        elapsedMs: a.elapsedMs,
      })),
    },
    null,
    2,
  );
}

function formatFailure(query: string, attempts: BackendAttempt[]): string {
  const lines = [`Web search failed for "${query}". Backends tried:`];
  for (const a of attempts) {
    const tag =
      a.status.kind === "skipped"
        ? "SKIPPED"
        : a.status.kind === "failed"
          ? "FAILED"
          : a.status.kind === "empty"
            ? "EMPTY"
            : a.status.kind === "weak"
              ? "WEAK"
              : "OK";
    const reason =
      a.status.kind === "ok"
        ? `${a.status.resultCount} results`
        : a.status.reason;
    lines.push(`  - ${a.name}: ${tag} (${reason}) [${a.elapsedMs}ms]`);
  }
  if (attempts.length === 0) {
    lines.push("  (no backends registered or chain is empty)");
  }
  lines.push("");
  lines.push(
    "Hint: set BRAVE_SEARCH_API_KEY, or make the browser-probe fallback available " +
      "(browser-harness on PATH, or Chrome running with --remote-debugging-port=9222).",
  );
  return lines.join("\n");
}

export default function (pi: ExtensionAPI) {
  pi.registerTool({
    name: "web_search",
    label: "Web Search",
    description:
      "Search the web. Returns ranked titles, URLs and snippets, not page content; read a page with web_fetch. " +
      "This is a general index. For what is *inside* a platform — B站/知乎/小红书/微博/X/reddit/YouTube posts, videos, answers, 播放量/赞同数, 热榜, “大家怎么说”, 选型对比 — use the browser_probe tool with sercat item search instead; a SERP cannot show that content. " +
      "Brave search operators are supported inside the query: site:, ext:, filetype:, intitle:, inbody:, inpage:, lang:, loc:, +term, -term, \"exact phrase\", and uppercase AND / OR / NOT. Multiple site: clauses must be OR-grouped (site:a.com OR site:b.com), never bare-juxtaposed.",
    promptSnippet: "Search the web; returns titles, URLs and snippets",
    promptGuidelines: [
      "Do not answer 选型/踩坑/对比/“大家怎么说”/热门/平台站内 from a SERP. Run `browser_probe` with `session: \"session-1\"` and args `[\"sercat\", \"<platform>\", \"item\", \"search\", query]` (omit `tab`) on the 2–3 platforms the question names (`sercat list` prints them: zhihu / bili / xhs / weibo / x / reddit / youtube / douyin / threads; 公众号 pure-HTTP uses `soqq` → `weixin item get`), then read the relevant items. `chain: [\"browser-probe\"]` is still a SERP, not site search.",
      "When the tool result carries sercat_hint, that is a suggestion only, not an answer. For platform-internal content, call `browser_probe` with `session: \"session-1\"` (omit `tab`) using the hint's exact args on at least 2 platforms when several are hinted, then read the relevant items; do not answer those questions from the SERP. For the weixin hint the args already use `soqq` (pure HTTP, no session needed) — read hits with `sercat weixin item get <url>`.",
      "Brave operators go in the query itself: `site:docs.python.org python \"asyncio\" intitle:documentation`, `climate change filetype:pdf site:edu intitle:2024`. Write AND / OR / NOT in uppercase; group several site: clauses with OR.",
      "For everything else: `web_search` already falls back from brave to browser-probe automatically. When snippets answer the question, answer from them; when you need details, web_fetch only the 1–2 most relevant results.",
    ],
    parameters: Type.Object({
      query: Type.String({ description: "The search query" }),
      fast: Type.Optional(
        Type.Boolean({ description: FAST_OPTION_DESC, default: false }),
      ),
      chain: Type.Optional(
        Type.Array(Type.String(), {
          description:
            "Chain override for this call — also the quality escape hatch. `['browser-probe']` forces the second engine's SERP (independent index and different locale coverage); `['brave']` forces Brave only; `['exa','brave']` opts in a backend that is out of the default chain. Unknown names are silently dropped.",
        }),
      ),
      proxy: Type.Optional(
        Type.String({
          description:
            "Optional per-call proxy URL (e.g. http://127.0.0.1:7890). Honored by the brave backend; browser-probe (CDP) ignores per-call override.",
        }),
      ),
    }),
    prepareArguments(args) {
      if (!args || typeof args !== "object") return args;
      const input = args as {
        query?: string;
        q?: string;
        chain?: string[];
        proxy?: string;
      };
      if (!input.query && input.q) {
        return { ...input, query: input.q };
      }
      return args;
    },

    async execute(_toolCallId, params, signal, onUpdate, _ctx) {
      if (signal?.aborted) {
        return { content: [{ type: "text", text: "Search cancelled" }] };
      }

      onUpdate?.({
        content: [
          { type: "text", text: `Searching for: "${params.query}"...` },
        ],
      });

      const effectiveSignal = signal ?? new AbortController().signal;
      const hints = detectSerCatHints(params.query);
      const result = await runChain(params.query, effectiveSignal, {
        chain: params.chain,
        fast: params.fast,
        proxy: params.proxy,
      });

      // pi tool path → JSON. The `details` field still carries the chain
      // attempts in structured form; the text content is the agent-facing
      // payload.
      let text: string;
      if (result.kind === "ok") {
        text = formatResultsJson(result.backend, result.results, hints);
      } else {
        text = formatFailureJson(params.query, result.attempts, hints);
      }

      const truncation = truncateHead(text, {
        maxLines: DEFAULT_MAX_LINES,
        maxBytes: DEFAULT_MAX_BYTES,
      });
      let output = truncation.content;
      if (truncation.truncated) {
        output += `\n\n[Output truncated: ${truncation.outputLines} of ${truncation.totalLines} lines shown]`;
      }

      return {
        content: [{ type: "text", text: output }],
        details: {
          query: params.query,
          sercat_hint: hints,
          fast: params.fast ?? false,
          chain: result.kind === "ok" ? result.backend : "FAILED",
          attempts: result.attempts.map((a) => ({
            name: a.name,
            kind: a.status.kind,
            elapsedMs: a.elapsedMs,
          })),
        },
      };
    },
  });

  pi.registerCommand("web-search", {
    description: "Search the web (e.g. /web-search rust async tutorial)",
    handler: async (args, ctx) => {
      if (!args) {
        ctx.ui.notify("Usage: /web-search <query>", "warning");
        return;
      }
      const hints = detectSerCatHints(args);
      const result = await runChain(args, ctx.signal ?? new AbortController().signal);
      let text =
        result.kind === "ok"
          ? formatResults(result.backend, result.results)
          : formatFailure(args, result.attempts);
      if (hints.length > 0) {
        text +=
          "\nSerCat hint (suggestion only — run browser_probe, do not answer from the SERP):\n" +
          hints
            .map((h) => `  - ${h.platform}: browser_probe session "session-1", args ${JSON.stringify(h.args)}${h.note ? ` — ${h.note}` : ""}`)
            .join("\n");
      }

      const truncation = truncateHead(text, {
        maxLines: DEFAULT_MAX_LINES,
        maxBytes: DEFAULT_MAX_BYTES,
      });
      let output = truncation.content;
      if (truncation.truncated) {
        output += `\n\n[Output truncated: ${truncation.outputLines} of ${truncation.totalLines} lines shown]`;
      }
      ctx.ui.notify(output, "info");
    },
  });

  pi.on("session_start", async (_event, ctx) => {
    const cfg = loadConfig();
    ctx.ui.notify(
      `🔌 Web Search loaded — chain: ${cfg.chain.join(" → ") || "(empty)"}`,
      "info",
    );
  });
}
