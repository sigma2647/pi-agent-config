// Brave operators + SerCat hints — operators.ts.
//
// Run: node --experimental-strip-types --no-warnings --test extensions/web-search/test/operators-sercat.test.ts
//
// These cases pin the narrowed browser-automation rule: web_search may
// detect a platform scope and return a SerCat hint, but it must not
// execute SerCat, merge SerCat results, or treat SerCat as a backend.

import { test } from "node:test";
import assert from "node:assert/strict";
import { parseBraveOperators, detectSerCatHints } from "../operators.ts";
import { extractTokens } from "../validate.ts";

test("site: parsing + coreQuery stripping", () => {
  const parsed = parseBraveOperators("rust async site:docs.rs intitle:tutorial");
  assert.deepEqual(parsed.sites, ["docs.rs"]);
  // intitle: value is topical, so it stays in the core query.
  assert.equal(parsed.coreQuery, "rust async tutorial");
  assert.equal(
    parsed.operators.some((o) => o.kind === "site" && o.value === "docs.rs"),
    true,
  );
});

test("multi-site OR keeps both sites, core query stays topical", () => {
  const parsed = parseBraveOperators("python site:github.com OR site:gitlab.com");
  assert.deepEqual(parsed.sites, ["github.com", "gitlab.com"]);
  assert.equal(parsed.coreQuery, "python");
  // github/gitlab are not SerCat platforms: sites, but no hint.
  assert.deepEqual(detectSerCatHints("python site:github.com OR site:gitlab.com"), []);
});

test("platform-name detection: zhihu", () => {
  const hints = detectSerCatHints("知乎上大家怎么看 pi agent");
  assert.equal(hints.length, 1);
  assert.equal(hints[0].platform, "zhihu");
  assert.deepEqual(hints[0].args, ["sercat", "zhihu", "item", "search", "知乎上大家怎么看 pi agent"]);
  assert.equal(hints[0].session, "session-1");
});

test("platform-name detection: B站 and 小红书", () => {
  const bili = detectSerCatHints("B站 pi agent 教程");
  assert.equal(bili.length, 1);
  assert.equal(bili[0].platform, "bili");
  assert.deepEqual(bili[0].args, ["sercat", "bili", "item", "search", "B站 pi agent 教程"]);

  const xhs = detectSerCatHints("小红书 穿搭");
  assert.equal(xhs.length, 1);
  assert.equal(xhs[0].platform, "xhs");
});

test("multi-platform site: hints, in query order, deduplicated", () => {
  const hints = detectSerCatHints("site:zhihu.com OR site:bilibili.com 选型对比");
  assert.deepEqual(
    hints.map((h) => h.platform),
    ["zhihu", "bili"],
  );
  assert.equal(hints[0].query, "选型对比");
  assert.equal(hints[1].query, "选型对比");
});

test("weixin / 公众号 goes via soqq, not a browser session", () => {
  const hints = detectSerCatHints("公众号 site:mp.weixin.qq.com AI");
  assert.equal(hints.length, 1, "domain and name must deduplicate to one hint");
  assert.equal(hints[0].platform, "weixin");
  assert.deepEqual(hints[0].args, ["sercat", "soqq", "item", "search", "公众号 AI"]);
  assert.match(hints[0].note ?? "", /weixin item get/);
});

test("include / exclude / exact phrase in coreQuery", () => {
  const parsed = parseBraveOperators('gpu +freesync -nvidia "exact phrase"');
  assert.equal(parsed.coreQuery, "gpu freesync exact phrase");
  assert.equal(
    parsed.operators.some((o) => o.kind === "exclude" && o.value === "nvidia"),
    true,
  );
});

test("plain query yields no hint and validate tokens are unchanged", () => {
  assert.deepEqual(detectSerCatHints("rust async tutorial"), []);
  assert.deepEqual(detectSerCatHints("pi coding agent subagents extension"), []);
  assert.deepEqual(extractTokens("pi coding agent"), ["pi", "coding", "agent"]);
});

test("validate.ts no longer counts site: tokens as topical", () => {
  // Before operators.ts, this returned ["rust", "site", "github", "com"]
  // and a pure site: query could fail the >=2 token-hits relevance bar.
  assert.deepEqual(extractTokens("rust site:github.com"), ["rust"]);
  assert.deepEqual(extractTokens("site:github.com"), []);
});
