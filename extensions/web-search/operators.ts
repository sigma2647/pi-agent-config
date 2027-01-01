// operators.ts
//
// Brave Search operators + SerCat platform hints — shared by index.ts
// (pi tool), dev.ts (pi-ws CLI) and validate.ts (relevance filtering).
//
// Brave operators are embedded in `q`, not separate API parameters
// (https://api-dashboard.search.brave.com/documentation/resources/search-operators):
//   site:, ext:, filetype:, intitle:, inbody:, inpage:, lang:/language:,
//   loc:/location:, +term, -term, "exact phrase", uppercase AND/OR/NOT.
// `q` is capped at 400 chars / 50 words. Operators are experimental:
// very restrictive combinations may return nothing, and multiple `site:`
// clauses must be OR-grouped — `site:a.com site:b.com` is ANDed, and no
// page lives on two domains, so the bare form returns nothing.
//
// SerCat linkage (narrowed rule, docs/browser-automation.md):
// web_search must NOT add SerCat as a backend in its fallback chain, must
// NOT execute SerCat, and must NOT merge SerCat results. It may detect a
// platform scope from `site:` / platform names and return a hint; the
// agent then calls `browser_probe` with sercat itself.

export type BraveOperatorKind =
  | "site"
  | "ext"
  | "filetype"
  | "intitle"
  | "inbody"
  | "inpage"
  | "lang"
  | "loc"
  | "include"
  | "exclude"
  | "phrase"
  | "and"
  | "or"
  | "not";

export type BraveOperator = {
  kind: BraveOperatorKind;
  value: string;
};

export type ParsedQuery = {
  /** The query exactly as the caller wrote it. */
  original: string;
  /**
   * The topical core: operator clauses stripped, with the values of
   * content operators (intitle:/inbody:/inpage:, +term, "phrase") kept
   * as plain words. Filter values (site:, lang:, loc:, filetype:,
   * ext:) and excluded (-term) values are dropped — they are not
   * topical tokens, and counting them in validate.ts used to make
   * pure `site:` queries fail the relevance bar.
   */
  coreQuery: string;
  /** `site:` values, in order of appearance, deduplicated. */
  sites: string[];
  /** Every operator found, in order of appearance. */
  operators: BraveOperator[];
};

// Content operators: the value is a topical word, keep it in coreQuery.
const CONTENT_OPS = new Set(["intitle", "inbody", "inpage"]);
function normaliseOp(op: string): BraveOperatorKind {
  if (op === "language") return "lang";
  if (op === "location") return "loc";
  return op as BraveOperatorKind;
}

// One pass over the query, respecting double-quoted phrases.
//   site:example.com | intitle:"exact phrase" | +term | -term | "phrase"
//   | AND | OR | NOT | anything-else
const TOKEN_RE =
  /(site|ext|filetype|intitle|inbody|inpage|lang|language|loc|location):(?:"([^"]+)"|(\S+))|([+-])(?:"([^"]+)"|(\S+))|("(?:[^"]+)")|\b(AND|OR|NOT)\b|(\S+)/g;

export function parseBraveOperators(query: string): ParsedQuery {
  const operators: BraveOperator[] = [];
  const sites: string[] = [];
  const core: string[] = [];

  for (const m of query.matchAll(TOKEN_RE)) {
    const [whole, op, quotedOp, bareOp, sign, quotedSign, bareSign, quoted, logical, plain] = m;
    void whole;
    if (op) {
      const kind = normaliseOp(op);
      const value = quotedOp ?? bareOp ?? "";
      operators.push({ kind, value });
      if (kind === "site" && value && !sites.includes(value)) sites.push(value);
      // Content operators keep their value as a topical word.
      if (CONTENT_OPS.has(op)) core.push(value);
      // Filter operators (site/lang/loc/filetype/ext) drop their value.
    } else if (sign) {
      const value = quotedSign ?? bareSign ?? "";
      if (sign === "+") {
        operators.push({ kind: "include", value });
        core.push(value);
      } else {
        operators.push({ kind: "exclude", value });
        // Excluded terms are not topical: drop from coreQuery.
      }
    } else if (quoted) {
      const value = quoted.slice(1, -1);
      operators.push({ kind: "phrase", value });
      core.push(value);
    } else if (logical) {
      operators.push({ kind: logical.toLowerCase() as "and" | "or" | "not", value: logical });
      // Logical words carry no topical signal: drop from coreQuery.
    } else if (plain) {
      core.push(plain);
    }
  }

  return { original: query, coreQuery: core.join(" ").trim(), sites, operators };
}

// ── SerCat hints ────────────────────────────────────────────────────────
//
// A hint is a suggestion only. web_search never runs it: the agent calls
// `browser_probe` itself, with `session: "session-1"` and no `tab`
// (sercat manages its own throwaway tab), on at least 2 platforms when
// several are hinted. WeChat 公众号 is the exception: `soqq` is pure
// HTTP, no browser session is needed; read hits with
// `sercat weixin item get <url>`.

export type SerCatPlatform =
  | "zhihu"
  | "bili"
  | "xhs"
  | "weibo"
  | "x"
  | "reddit"
  | "youtube"
  | "douyin"
  | "threads"
  | "weixin";

export type SerCatHint = {
  platform: SerCatPlatform;
  /** Core query (operators stripped) to pass to sercat item search. */
  query: string;
  /** Exact `browser_probe` args, in order. */
  args: string[];
  session: "session-1";
  note?: string;
};

type PlatformRule = {
  platform: SerCatPlatform;
  /** Domain suffixes (a site: value ending in one of these maps here). */
  domains: string[];
  /** Name fragments, matched case-insensitively (Chinese matched as-is). */
  names: string[];
};

const PLATFORM_RULES: PlatformRule[] = [
  { platform: "zhihu", domains: ["zhihu.com"], names: ["zhihu", "知乎"] },
  { platform: "bili", domains: ["bilibili.com", "b23.tv"], names: ["bilibili", "b站", "哔哩哔哩"] },
  { platform: "xhs", domains: ["xiaohongshu.com", "xhslink.com"], names: ["xiaohongshu", "小红书"] },
  { platform: "weibo", domains: ["weibo.com", "weibo.cn"], names: ["weibo", "微博"] },
  { platform: "x", domains: ["x.com", "twitter.com"], names: ["twitter", "推特"] },
  { platform: "reddit", domains: ["reddit.com"], names: ["reddit"] },
  { platform: "youtube", domains: ["youtube.com", "youtu.be"], names: ["youtube", "油管"] },
  { platform: "douyin", domains: ["douyin.com"], names: ["douyin", "抖音"] },
  { platform: "threads", domains: ["threads.net", "threads.com"], names: ["threads"] },
  { platform: "weixin", domains: ["mp.weixin.qq.com", "weixin.qq.com"], names: ["公众号", "微信公众号"] },
];

function platformForDomain(site: string): SerCatPlatform | null {
  const host = site.toLowerCase().replace(/^www\./, "");
  for (const rule of PLATFORM_RULES) {
    if (rule.domains.some((d) => host === d || host.endsWith(`.${d}`))) {
      return rule.platform;
    }
  }
  return null;
}

function hintFor(platform: SerCatPlatform, coreQuery: string): SerCatHint {
  if (platform === "weixin") {
    return {
      platform,
      query: coreQuery,
      args: ["sercat", "soqq", "item", "search", coreQuery],
      session: "session-1",
      note:
        "soqq is pure-HTTP; no browser session is needed. Read hits with `sercat weixin item get <url>`.",
    };
  }
  return {
    platform,
    query: coreQuery,
    args: ["sercat", platform, "item", "search", coreQuery],
    session: "session-1",
  };
}

export function detectSerCatHints(query: string): SerCatHint[] {
  const parsed = parseBraveOperators(query);
  const coreQuery = parsed.coreQuery || query.trim();
  if (!coreQuery) return [];

  // Candidates with a position, so output order follows the query.
  const found: Array<{ platform: SerCatPlatform; pos: number }> = [];
  const seen = new Set<SerCatPlatform>();
  const add = (platform: SerCatPlatform, pos: number) => {
    if (!seen.has(platform)) {
      seen.add(platform);
      found.push({ platform, pos });
    }
  };

  // 1. site: domains, in order of appearance in the original query.
  for (const site of parsed.sites) {
    const platform = platformForDomain(site);
    if (platform) add(platform, query.toLowerCase().indexOf(site.toLowerCase()));
  }

  // 2. Platform names in the core query (Chinese names and English names).
  // A bare "x" is deliberately NOT matched: it is far too common a letter
  // to treat as "X / Twitter". Use x.com / twitter.com / 推特 instead.
  const lowered = coreQuery.toLowerCase();
  for (const rule of PLATFORM_RULES) {
    for (const name of rule.names) {
      const idx = lowered.indexOf(name.toLowerCase());
      if (idx !== -1) {
        add(rule.platform, idx);
        break;
      }
    }
  }

  found.sort((a, b) => a.pos - b.pos);
  return found.map(({ platform }) => hintFor(platform, coreQuery));
}
