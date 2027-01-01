#!/usr/bin/env -S NODE_USE_ENV_PROXY=1 node --experimental-strip-types --no-warnings
import { registerDefaultBackends, runChain, loadConfig, listBackends } from "./chain.ts";
import { detectSerCatHints } from "./operators.ts";
import { tryLoadEnv } from "../_common/tools/cli-helpers.ts";

tryLoadEnv();
registerDefaultBackends();

const USAGE = `usage:
  pi-ws <query>                  full chain (brave → browser-probe)
                                 default output is JSON (matches what the pi
                                 web_search agent tool returns, easy to pipe
                                 into jq).
  pi-ws --human <query>          human-readable output (numbered list)
  pi-ws --format json|human ...  same idea, explicit form
  pi-ws --fast <query>           query only the first backend (brave); skip
                                 the slower browser-probe fallback
  pi-ws --chain a,b <query>      override fallback chain for this call
  pi-ws --proxy <url> <query>    per-call proxy override (e.g. --proxy http://127.0.0.1:7890)
                                 honored by brave;
                                 browser-probe (CDP) ignores per-call override.
  pi-ws --list                   list registered backends + effective chain
  pi-ws --doctor                 environment & backend self-check
  pi-ws --smoke                  quick end-to-end self-check (2 cases, ~5s)
  pi-ws --json <query>           alias for --format json (kept for muscle memory)
env:
  PI_WS_FORMAT=human|json          override CLI default output format
  PI_WEB_SEARCH_CHAIN              "brave,browser-probe"
  PI_WEB_SEARCH_TOTAL_TIMEOUT      ms, default 25000
  PI_WEB_SEARCH_TIMEOUT_<BACKEND>  per-backend, ms
  PI_WEB_SEARCH_ENGINE             google|bing — pin the browser-probe
                                   engine (default: google → bing)
  PI_WEB_SEARCH_CDP_URL            explicit browser CDP endpoint; when unset the
                                   backend uses browser-probe's live session
                                   browser, then 127.0.0.1:9222
  PI_WEB_SEARCH_CDP_DISCOVER=0     skip that discovery, go straight to 9222
  BRAVE_SEARCH_API_KEY             required for the brave backend
`;

const args = process.argv.slice(2);
if (args.length === 0 || args[0] === "-h" || args[0] === "--help") {
	process.stderr.write(USAGE);
	process.exit(args.length === 0 ? 1 : 0);
}

if (args[0] === "--doctor") {
	const { runDoctor } = await import("./tools/doctor.ts");
	await runDoctor();
	process.exit(0);
}

if (args[0] === "--smoke") {
	const { runSmoke } = await import("./tools/smoke.ts");
	process.exit(await runSmoke());
}

if (args[0] === "--list") {
	const cfg = loadConfig();
	console.log("registered:", listBackends().join(", ") || "(none)");
	console.log("chain:     ", cfg.chain.join(" → ") || "(empty)");
	console.log("totalMs:   ", cfg.totalTimeoutMs);
	console.log("perBackend:", JSON.stringify(cfg.perBackendTimeoutMs));
	process.exit(0);
}

function dieFlagNeedsArg(flag: string, hint: string): never {
	process.stderr.write(`error: ${flag} requires an argument\n${hint}\n`);
	process.exit(2);
}

let fast = false;
let chain: string[] | undefined;
let proxy: string | undefined;
// Default: JSON. Override via --human / --format human or PI_WS_FORMAT=human.
const envFmt = (process.env.PI_WS_FORMAT ?? "").toLowerCase();
let format: "json" | "human" = envFmt === "human" ? "human" : "json";
let query: string | undefined;
for (let i = 0; i < args.length; i++) {
	const a = args[i];
	if (a === "--fast") fast = true;
	else if (a === "--json") format = "json";
	else if (a === "--human") format = "human";
	else if (a === "--format") {
		const next = args[i + 1];
		if (next !== "json" && next !== "human") {
			dieFlagNeedsArg("--format", `accepted values: json, human\nexample:\n  pi-ws --format json "your query"`);
		}
		format = next;
		i++;
	}
	else if (a === "--proxy") {
		// Reject `--proxy --debug <query>` — the next arg must be a real URL.
		// Otherwise the flag is silently swallowed and the user gets a confusing
		// downstream error (ProxyAgent throws on "--debug").
		const next = args[i + 1];
		if (next === undefined || next.startsWith("--")) {
			dieFlagNeedsArg("--proxy", "example:\n  pi-ws --proxy http://127.0.0.1:7890 \"your query\"");
		}
		proxy = next;
		i++;
	}
	else if (a === "--chain") {
		const next = args[i + 1];
		if (next === undefined || next.startsWith("-")) {
			const available = listBackends();
			const cfg = loadConfig();
			dieFlagNeedsArg(
				"--chain",
				`available backends: ${available.join(", ") || "(none registered)"}\n` +
				`current chain:     ${cfg.chain.join(" → ") || "(empty)"}\n` +
				`example:\n` +
				`  pi-ws --chain brave,exa "your query"\n` +
				`  pi-ws --chain ${available[0] ?? "brave"} "your query"`,
			);
		}
		chain = next.split(",").map((s) => s.trim()).filter(Boolean);
		i++; // consume the value
		// Validate names early so the error is obvious rather than silently dropped.
		const known = listBackends();
		const unknown = chain.filter((n) => !known.includes(n));
		if (unknown.length > 0) {
			process.stderr.write(
				`error: unknown backend(s): ${unknown.join(", ")}\n` +
				`available: ${known.join(", ")}\n`,
			);
			process.exit(2);
		}
	}
	// Catch unknown `--flag` early — otherwise it silently appends to the
	// query and the user gets surprising results ("you searched for `你好
	// --format json`"). Bare values still go to query.
	else if (a.startsWith("--")) {
		process.stderr.write(`error: unknown flag: ${a}\n${USAGE}`);
		process.exit(2);
	}
	else if (!query) query = a;
	else query += " " + a;
}

if (!query) {
	process.stderr.write(USAGE);
	process.exit(1);
}

const ctrl = new AbortController();
process.on("SIGINT", () => ctrl.abort());

const result = await runChain(query, ctrl.signal, {
	chain,
	fast,
	proxy,
});
const sercatHint = detectSerCatHints(query);

if (format === "json") {
	console.log(JSON.stringify({ ...result, sercat_hint: sercatHint }, null, 2));
	process.exit(result.kind === "ok" ? 0 : 1);
}

if (result.kind === "ok") {
	console.error(`[backend: ${result.backend}] (${result.results.length} results)\n`);
	result.results.forEach((r, i) => {
		console.log(`${i + 1}. ${r.title}`);
		console.log(`   ${r.url}`);
		if (r.snippet) console.log(`   ${r.snippet}`);
		console.log();
	});
	if (sercatHint.length > 0) {
		console.error("SerCat hint (suggestion only — run browser_probe):");
		for (const h of sercatHint) {
			console.error(`  - ${h.platform}: browser_probe session "session-1", args ${JSON.stringify(h.args)}${h.note ? ` — ${h.note}` : ""}`);
		}
	}
} else {
	console.error(`Web search failed for "${query}". Backends tried:`);
	for (const a of result.attempts) {
		const tag =
			a.status.kind === "skipped" ? "SKIPPED" :
			a.status.kind === "failed"  ? "FAILED"  :
			a.status.kind === "empty"   ? "EMPTY"   :
			a.status.kind === "weak"    ? "WEAK"    : "OK";
		const reason = a.status.kind === "ok" ? `${a.status.resultCount} results` : a.status.reason;
		console.error(`  - ${a.name}: ${tag} (${reason}) [${a.elapsedMs}ms]`);
	}
	process.exit(1);
}
