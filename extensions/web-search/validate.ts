// validate.ts

import type { SearchResult } from "./backends/types.ts";
import { parseBraveOperators } from "./operators.ts";

const STOPWORDS = new Set([
  "a", "an", "the", "and", "or", "of", "in", "to", "for", "is", "on",
  "at", "by", "with", "as", "be", "this", "that", "it", "are", "was",
  "were", "from", "but", "not", "you", "i", "we", "they",
]);

// Chinese function words — appearing alone they carry almost no topical
// signal. Drop these so we don't accept results that only matched "的"/"了".
const CJK_STOPCHARS = new Set([
  "的", "了", "是", "在", "和", "与", "或", "也", "就", "都", "对", "为",
  "把", "被", "向", "从", "到", "之", "其", "这", "那", "什", "么", "什么",
  "吗", "呢", "啊", "呀", "哦", "嗯", "哪", "怎", "样", "怎么", "怎样",
  "一", "二", "三", "上", "下", "中", "里", "外", "前", "后", "有", "无",
]);

const CJK_CHAR = /[一-鿿぀-ヿ㐀-䶿]/u;
const CJK_RUN = /[一-鿿぀-ヿ㐀-䶿]+/gu;
// Latin-script words / numbers only — \p{L} would swallow CJK letters too.
const ASCII_WORD = /[\p{Script=Latin}\p{N}]+/gu;

function bigrams(run: string): string[] {
  const out: string[] = [];
  for (let i = 0; i + 2 <= run.length; i++) out.push(run.slice(i, i + 2));
  return out;
}

export function extractTokens(query: string): string[] {
  // Strip Brave operators first: `site:github.com` must not contribute
  // "site" / "github" / "com" as topical tokens. Content-operator values
  // (intitle:/inbody:/inpage:, +term, "phrase") are kept in coreQuery.
  const trimmed = parseBraveOperators(query).coreQuery.trim().toLowerCase();
  if (!trimmed) return [];

  const tokens: string[] = [];

  if (CJK_CHAR.test(trimmed)) {
    // Mixed or pure CJK: take each CJK run; for runs ≥ 2 also expand to bigrams.
    // This lets "什么是pi agent" match a result containing "pi agent" OR
    // "什么是" (or a bigram of it), without requiring the whole phrase.
    for (const m of trimmed.matchAll(CJK_RUN)) {
      const run = m[0];
      if (run.length >= 2 && !CJK_STOPCHARS.has(run)) tokens.push(run);
      if (run.length >= 4) {
        for (const bg of bigrams(run)) {
          if (!CJK_STOPCHARS.has(bg)) tokens.push(bg);
        }
      }
    }
    // ASCII portions of a mixed query (e.g. "pi", "agent")
    for (const m of trimmed.matchAll(ASCII_WORD)) {
      const w = m[0];
      if (w.length >= 2 && !STOPWORDS.has(w)) tokens.push(w);
    }
  } else {
    // Pure ASCII path
    for (const m of trimmed.matchAll(ASCII_WORD)) {
      const w = m[0];
      if (w.length >= 2 && !STOPWORDS.has(w)) tokens.push(w);
    }
  }

  return [...new Set(tokens)];
}

// One matching token is not evidence of relevance: for "pi coding agent
// subagents extension" the token "pi" alone admits π pages and an industrial
// motion-control vendor. Require two distinct tokens — never more than the
// query actually has, so a single-token query ("jev") still matches on one.
const MIN_TOKEN_HITS = 2;

function tokenHits(hay: string, tokens: string[]): number {
  let hits = 0;
  for (const t of tokens) if (hay.includes(t)) hits++;
  return hits;
}

export function isRelevant(query: string, r: SearchResult): boolean {
  const tokens = extractTokens(query);
  if (tokens.length === 0) return true; // pure-symbol query → don't filter
  const hay = `${r.title} ${r.snippet}`.toLowerCase();
  return tokenHits(hay, tokens) >= Math.min(MIN_TOKEN_HITS, tokens.length);
}

// ── Fallback-chain strength gate ───────────────────────────────────────
//
// A non-empty result set is not automatically good enough to stop the chain on.
// Measured 2026-10-09 (/tmp/web-token-bench/REPORT.md, test 1): a Chinese query
// returned a thin Brave set, the chain stopped there, and the browser-probe
// fallback — whose engines cover Chinese queries far better — never ran. So the
// chain escalates while the set is weak.
//
// "Weak" = fewer than MIN_STRONG_RESULTS results, or no single result carrying
// more than the MIN_TOKEN_HITS bar `isRelevant` already uses. The bar is built
// on that same constant rather than a second copy: one definition of "how much
// query does a result have to carry", two callers. It is deliberately low —
// this only has to catch "a thin page of near-misses", and over-triggering
// costs one fallback call (browser-probe's own "nearly all one host" → `low`
// rule is the same idea at a different layer).
export const MIN_STRONG_RESULTS = 3;

/** Token hits one result must carry to count as confidently on-topic. */
export const STRONG_TOKEN_HITS = MIN_TOKEN_HITS + 1;

/** True when `results` is a set worth stopping the fallback chain on. */
export function isStrongResultSet(
  query: string,
  results: SearchResult[],
): boolean {
  if (results.length === 0) return false;
  const tokens = extractTokens(query);
  // Unfilterable query (pure symbols): any result is as good as it gets.
  if (tokens.length === 0) return true;
  if (results.length < MIN_STRONG_RESULTS) return false;
  const bar = Math.min(STRONG_TOKEN_HITS, tokens.length);
  return results.some(
    (r) => tokenHits(`${r.title} ${r.snippet}`.toLowerCase(), tokens) >= bar,
  );
}

export function filterRelevant(
  query: string,
  results: SearchResult[],
): SearchResult[] {
  return results.filter((r) => isRelevant(query, r));
}
