/**
 * Auto Title — 自动维护 pi 会话名，并在 herdr-app / herdr 里同步 tab（或分屏 pane）名称。
 *
 * 行为：
 * - 首条消息即时占位：用户在 `before_agent_start` 发出第一条消息时（优先取 `input` 捕获的
 *   未展开原文），立刻清洗并截断写入会话名与 tab 名，不等第一轮跑完，零延迟、不消耗模型。
 * - 第一轮结束总结：`agent_settled`（非 aborted）时，若当前仍是首条消息占位或尚未命名，
 *   调用当前会话模型总结为精炼短标题替换它。
 * - 后续刷新：距上次模型总结累计新增 `refreshTokens` 个 token 才重新总结。
 * - 目录后缀：同步到 herdr-app / herdr tab 名时，默认自动附加项目目录名（优先 git root，
 *   否则当前 cwd 目录名），格式为 `标题 · 目录名`。会话名本身保持纯净，避免与 pi 终端标题重复。
 * - 保护手改：人手改过的会话名（`/name` 或 `pi -n`）和手改过的 tab 名不自动覆盖；
 *   在 pi 内手动 `/name` 改名时会顺手同步一次 tab 名。
 * - 退出还原：退出 pi 或切换到无名新会话时，将本扩展改过的 tab/pane 还原为未命名状态。
 * - `/retitle`：手动强制重算一次（会覆盖手改的名字）。
 *
 * 只注册命令，不注册工具：它是给人用的，不是给模型调的。
 */

import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type {
	ExtensionAPI,
	ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import {
	MARKER,
	type Config,
	type HerdrAppLocation,
	type HerdrAppLsResult,
	type MarkerData,
	type RawConfig,
	type TitleSource,
	canRenameLabel,
	cleanTitle,
	extractPromptTitle,
	findHerdrAppLocation,
	formatTabName,
	parseConfig,
	problemOf,
	projectFolderName,
	titlePrompt,
} from "./core.ts";

/**
 * 读 `$PI_CODING_AGENT_DIR/extensions/auto-title.json`，缺文件或字段就用默认值。
 * 坏 JSON 不抛错，退回默认值，免得扩展加载失败。
 */
function loadConfig(): Config {
	const agentDir =
		process.env.PI_CODING_AGENT_DIR ?? join(homedir(), ".pi", "agent");
	const file = join(agentDir, "extensions", "auto-title.json");
	try {
		if (!existsSync(file)) return parseConfig(undefined);
		const raw = JSON.parse(readFileSync(file, "utf8")) as RawConfig;
		return parseConfig(raw);
	} catch {
		return parseConfig(undefined);
	}
}

/** 设 PI_AUTO_TITLE_DEBUG=1 才输出，用来查「为什么标题没变」。 */
function debug(message: string): void {
	if (process.env.PI_AUTO_TITLE_DEBUG === "1") {
		process.stderr.write(`[auto-title] ${message}\n`);
	}
}

/** 消息 content 可能是字符串，也可能是分块数组；只取文字块，丢掉 thinking 和工具调用。 */
function textOf(content: unknown): string {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	return content
		.filter(
			(part): part is { type: "text"; text: string } =>
				!!part &&
				typeof part === "object" &&
				(part as { type?: unknown }).type === "text" &&
				typeof (part as { text?: unknown }).text === "string",
		)
		.map((part) => part.text)
		.join("\n");
}

type SessionRow = {
	type?: unknown;
	customType?: unknown;
	data?: unknown;
	message?: {
		role?: unknown;
		content?: unknown;
		usage?: { totalTokens?: unknown };
	};
};

function rows(ctx: ExtensionContext): SessionRow[] {
	return ctx.sessionManager.getEntries() as unknown as SessionRow[];
}

type MarkerRecord = {
	index: number;
	name: string;
	tabName?: string;
	/** 兼容历史会话：旧记录没有 source 字段，按已由模型总结处理。 */
	source: TitleSource;
};

/** 找本扩展最后一次写入的标题记录，返回它在条目里的下标。 */
function lastMarker(ctx: ExtensionContext): MarkerRecord | undefined {
	const all = rows(ctx);
	for (let i = all.length - 1; i >= 0; i -= 1) {
		const row = all[i];
		if (row.type !== "custom" || row.customType !== MARKER) continue;
		const data = row.data as Partial<MarkerData> | undefined;
		const name = typeof data?.name === "string" ? data.name : "";
		const tabName = typeof data?.tabName === "string" ? data.tabName : undefined;
		const source: TitleSource = data?.source === "prompt" ? "prompt" : "llm";
		return { index: i, name, tabName, source };
	}
	return undefined;
}

/** 上次生成之后，assistant 消息累计用掉的 token。没有记录就从会话开头算。 */
function tokensSince(ctx: ExtensionContext, fromIndex: number): number {
	let total = 0;
	for (const row of rows(ctx).slice(fromIndex + 1)) {
		const message = row.message;
		if (row.type !== "message" || message?.role !== "assistant") continue;
		const used = message.usage?.totalTokens;
		if (typeof used === "number" && Number.isFinite(used)) total += used;
	}
	return total;
}

/** 拼一段对话摘录给模型看：只在首条用户消息特别长时才截它，末尾始终保留。 */
function excerpt(ctx: ExtensionContext, limit: number): string {
	const lines: string[] = [];
	for (const row of rows(ctx)) {
		const message = row.message;
		if (row.type !== "message" || !message) continue;
		const text = textOf(message.content);
		if (!text) continue;
		if (message.role === "user") lines.push(`用户：${text}`);
		else if (message.role === "assistant") lines.push(`助手：${text}`);
	}
	const joined = lines.join("\n\n");
	if (joined.length <= limit) return joined;
	const tail = joined.slice(-Math.floor(limit * 0.8));
	const head = joined.slice(0, limit - tail.length);
	return `${head}\n\n……（中间省略）……\n\n${tail}`;
}

/** 用当前会话模型生成标题；不合格就带上原因重试一次，仍不合格返回 undefined。 */
async function generateTitle(
	ctx: ExtensionContext,
	cfg: Config,
): Promise<string | undefined> {
	const model = ctx.model;
	if (!model) {
		debug("跳过：ctx.model 为空");
		return undefined;
	}

	const transcript = excerpt(ctx, cfg.excerptChars);
	if (!transcript.trim()) {
		debug("跳过：对话摘录为空");
		return undefined;
	}

	let feedback = "";
	for (let attempt = 1; attempt <= 2; attempt += 1) {
		const reply = await ctx.modelRegistry.complete(model, {
			systemPrompt: titlePrompt(cfg),
			messages: [
				{
					role: "user" as const,
					content: `对话记录：\n\n${transcript}${feedback}`,
					timestamp: Date.now(),
				},
			],
		});
		const title = cleanTitle(textOf(reply.content));
		if (!title) {
			debug(`第 ${attempt} 次没得到可用标题`);
			continue;
		}
		const problem = problemOf(title, cfg);
		if (!problem) return title;
		debug(`第 ${attempt} 次不合格（${title}）：${problem}`);
		feedback = `\n\n上次你写的标题「${title}」不合格：${problem}。重写。`;
	}

	return undefined;
}

// ------------------------------------------------------------------ 终端宿主（herdr-app / 旧 herdr）

function execCli(bin: string, args: string[]): string | undefined {
	try {
		return String(
			execFileSync(bin, args, {
				encoding: "utf8",
				stdio: ["ignore", "pipe", "ignore"],
				// 同步调用会挡住 TUI，所以设置较短超时，宁可早点失败。
				timeout: 2_000,
			}),
		);
	} catch (error) {
		debug(`${bin} ${args.slice(0, 2).join(" ")} 失败：${(error as Error).message}`);
		return undefined;
	}
}

/** 优先适配 herdr-app（通过 HC_TERMINAL_ID 检测）。 */
function herdrAppTerminalId(): string | undefined {
	const id = process.env.HC_TERMINAL_ID?.trim();
	return id || undefined;
}

function herdrApp(args: string[]): string | undefined {
	return execCli(process.env.HERDR_APP_BIN_PATH ?? "herdr-app", args);
}

function herdrAppLocation(): HerdrAppLocation | undefined {
	const terminalId = herdrAppTerminalId();
	if (!terminalId) return undefined;
	const raw = herdrApp(["ls"]);
	if (!raw) return undefined;
	try {
		const parsed = JSON.parse(raw) as HerdrAppLsResult;
		return findHerdrAppLocation(parsed, terminalId);
	} catch (error) {
		debug(`解析 herdr-app ls 失败：${(error as Error).message}`);
		return undefined;
	}
}

/** 旧 TUI herdr 兼容（通过 HERDR_TAB_ID + HERDR_WORKSPACE_ID 检测）。 */
function legacyHerdrTarget(): { tab: string; workspace: string } | undefined {
	const tab = process.env.HERDR_TAB_ID;
	const workspace = process.env.HERDR_WORKSPACE_ID;
	return tab && workspace ? { tab, workspace } : undefined;
}

function legacyHerdr(args: string[]): string | undefined {
	return execCli(process.env.HERDR_BIN_PATH ?? "herdr", args);
}

function legacyTabState():
	| { tab: string; label: string; number: string }
	| undefined {
	const target = legacyHerdrTarget();
	if (!target) return undefined;
	const raw = legacyHerdr(["tab", "list", "--workspace", target.workspace]);
	if (!raw) return undefined;
	try {
		const tabs =
			(
				JSON.parse(raw) as {
					result?: { tabs?: { tab_id?: string; label?: string }[] };
				}
			).result?.tabs ?? [];
		const index = tabs.findIndex((tab) => tab.tab_id === target.tab);
		if (index < 0) return undefined;
		return {
			tab: target.tab,
			label: tabs[index].label ?? "",
			number: String(index + 1),
		};
	} catch (error) {
		debug(`解析 herdr tab list 失败：${(error as Error).message}`);
		return undefined;
	}
}

type HostTargetKind = "tab" | "pane";

/** 维护本进程内同步到宿主（herdr-app 或旧 herdr）的标签状态。 */
function createHostSync() {
	let lastWrittenLabel: string | undefined;
	let lastTargetKind: HostTargetKind | undefined;

	function mineSet(extra: (string | undefined)[]): Set<string> {
		const set = new Set<string>();
		if (lastWrittenLabel) set.add(lastWrittenLabel);
		for (const item of extra) {
			if (item) set.add(item);
		}
		return set;
	}

	function rename(
		want: string,
		extraMine: (string | undefined)[] = [],
		force = false,
	): boolean {
		const knownMine = mineSet(extraMine);

		// 1. 优先 herdr-app
		if (herdrAppTerminalId()) {
			const loc = herdrAppLocation();
			if (!loc) return false;
			// 同 tab 分屏多个终端时只改当前 pane，不抢占整个 tab 名。
			const usePane = loc.terminalCount > 1;
			if (usePane) {
				if (loc.paneName === want) {
					lastWrittenLabel = want;
					lastTargetKind = "pane";
					return true;
				}
				if (
					!force &&
					!canRenameLabel(loc.paneName, ["Pi", "pi"], knownMine)
				) {
					debug(`跳过：herdr-app pane 名 "${loc.paneName}" 不是本扩展写的`);
					return false;
				}
				const ok =
					herdrApp([
						"do",
						"pane.rename",
						"--pane",
						loc.paneId,
						"--name",
						want,
					]) !== undefined;
				if (ok) {
					lastWrittenLabel = want;
					lastTargetKind = "pane";
					debug(`已改 herdr-app pane 名：${want}`);
				}
				return ok;
			}

			if (loc.tabName === want) {
				lastWrittenLabel = want;
				lastTargetKind = "tab";
				return true;
			}
			if (
				!force &&
				!canRenameLabel(loc.tabName, [loc.tabNumber, "Pi", "pi"], knownMine)
			) {
				debug(`跳过：herdr-app tab 名 "${loc.tabName}" 不是本扩展写的`);
				return false;
			}
			const ok =
				herdrApp([
					"do",
					"tab.rename",
					"--id",
					loc.tabId,
					"--name",
					want,
				]) !== undefined;
			if (ok) {
				lastWrittenLabel = want;
				lastTargetKind = "tab";
				debug(`已改 herdr-app tab 名：${want}`);
			}
			return ok;
		}

		// 2. 兼容旧 TUI herdr
		const state = legacyTabState();
		if (!state) return false;
		if (state.label === want) {
			lastWrittenLabel = want;
			lastTargetKind = "tab";
			return true;
		}
		if (!force && !canRenameLabel(state.label, [state.number], knownMine)) {
			debug(`跳过：herdr tab 名 "${state.label}" 不是本扩展写的`);
			return false;
		}
		const ok = legacyHerdr(["tab", "rename", state.tab, want]) !== undefined;
		if (ok) {
			lastWrittenLabel = want;
			lastTargetKind = "tab";
			debug(`已改 herdr tab 名：${want}`);
		}
		return ok;
	}

	function restore(extraMine: (string | undefined)[] = []): void {
		const knownMine = mineSet(extraMine);
		if (knownMine.size === 0) return;

		if (herdrAppTerminalId()) {
			const loc = herdrAppLocation();
			if (!loc) return;
			const shouldRestorePane =
				lastTargetKind === "pane" ||
				(loc.terminalCount > 1 &&
					Boolean(loc.paneName && knownMine.has(loc.paneName)));
			if (shouldRestorePane) {
				if (loc.paneName && knownMine.has(loc.paneName)) {
					if (
						herdrApp([
							"do",
							"pane.rename",
							"--pane",
							loc.paneId,
							"--name",
							"",
						]) !== undefined
					) {
						debug("已还原 herdr-app pane 名为未命名");
					}
				}
				lastWrittenLabel = undefined;
				lastTargetKind = undefined;
				return;
			}

			if (loc.tabName && knownMine.has(loc.tabName)) {
				if (
					herdrApp([
						"do",
						"tab.rename",
						"--id",
						loc.tabId,
						"--name",
						"",
					]) !== undefined
				) {
					debug("已还原 herdr-app tab 名为未命名");
				}
			}
			lastWrittenLabel = undefined;
			lastTargetKind = undefined;
			return;
		}

		const state = legacyTabState();
		if (state && knownMine.has(state.label)) {
			if (
				legacyHerdr(["tab", "rename", state.tab, state.number]) !== undefined
			) {
				debug(`已还原 herdr tab 名为序号：${state.number}`);
			}
		}
		lastWrittenLabel = undefined;
		lastTargetKind = undefined;
	}

	return { rename, restore };
}

export default function activate(pi: ExtensionAPI): void {
	const cfg = loadConfig();
	const host = createHostSync();

	/** 仅在 TUI 交互模式下同步宿主 tab/pane，避免 pi -p 或后台 subagent 误改宿主标题。 */
	let isTui = false;
	/** 捕获用户在模板展开前的原始输入，供 before_agent_start 首条占位使用。 */
	let pendingInputText: string | undefined;
	/** 区分本扩展写入的 setSessionName 与用户在 pi 内手动 /name。 */
	let writingSessionName = false;

	function currentCwd(ctx?: ExtensionContext): string {
		try {
			return ctx?.sessionManager?.getCwd?.() || ctx?.cwd || process.cwd();
		} catch {
			return process.cwd();
		}
	}

	function buildTabName(title: string, ctx?: ExtensionContext): string {
		const folder = cfg.includeFolder
			? projectFolderName(currentCwd(ctx))
			: undefined;
		return formatTabName(title, folder, cfg.includeFolder);
	}

	function applySessionTitle(
		name: string,
		tabName: string,
		source: TitleSource,
		extraMine: (string | undefined)[],
		forceHost = false,
	): void {
		writingSessionName = true;
		try {
			pi.setSessionName(name);
		} finally {
			writingSessionName = false;
		}
		pi.appendEntry(MARKER, {
			name,
			tabName,
			source,
		} satisfies MarkerData);
		debug(`已写入会话名（${source}）：${name}（tab：${tabName}）`);
		if (isTui) {
			host.rename(tabName, extraMine, forceHost);
		}
	}

	async function retitle(
		ctx: ExtensionContext,
		force: boolean,
	): Promise<string | undefined> {
		const last = lastMarker(ctx);
		const current = pi.getSessionName();

		if (!force) {
			// 会话名跟本扩展上次写的对不上 = 人手改的，或本来就是 `pi -n` 起的，不碰。
			if (current !== undefined && current !== last?.name) {
				debug(`跳过：会话名 "${current}" 不是本扩展写的（手改或 -n 起的）`);
				return undefined;
			}
			// 上次只是首条消息原文占位时，第一轮结束直接总结升级，不等 token 阈值。
			if (last && last.source === "llm") {
				const spent = tokensSince(ctx, last.index);
				if (spent < cfg.refreshTokens) {
					debug(
						`跳过：距上次总结只用了 ${spent} token（阈值 ${cfg.refreshTokens}）`,
					);
					return undefined;
				}
			}
		}

		const name = await generateTitle(ctx, cfg);
		if (!name) {
			debug("跳过：模型没给出可用标题");
			return undefined;
		}
		const tabName = buildTabName(name, ctx);

		// 如果已经总结过且标题与 tab 名都未变化，跳过重复写入。
		if (
			!force &&
			last?.source === "llm" &&
			name === last.name &&
			tabName === (last.tabName ?? last.name)
		) {
			debug(`跳过：标题没变（${name}）`);
			return undefined;
		}

		applySessionTitle(
			name,
			tabName,
			"llm",
			[last?.tabName, last?.name, current],
			force,
		);
		return name;
	}

	// 记录用户敲入的原始消息文本（展开前），避免斜杠模板展开后污染首条占位标题。
	pi.on("input", (event) => {
		if (event.streamingBehavior === undefined) {
			pendingInputText = event.text;
		}
		return { action: "continue" as const };
	});

	// 用户发出首条消息的瞬间：直接用原文清洗截断作为即时占位标题。
	pi.on("before_agent_start", (event, ctx) => {
		if (ctx.mode === "tui") isTui = true;
		const rawInput = pendingInputText;
		pendingInputText = undefined;

		if (event.messageType !== "user") return;
		if (lastMarker(ctx)) return;
		const existing = pi.getSessionName();
		if (existing !== undefined) {
			debug(`跳过首条占位：会话已有名字 "${existing}"`);
			return;
		}

		const sourceText = rawInput?.trim() ? rawInput : event.prompt;
		const draft = extractPromptTitle(sourceText, cfg.promptMaxWidth);
		if (!draft) {
			debug("跳过首条占位：未能提取有效文字");
			return;
		}

		const tabName = buildTabName(draft, ctx);
		applySessionTitle(draft, tabName, "prompt", []);
	});

	pi.on("agent_settled", async (event, ctx) => {
		if (ctx.mode === "tui") isTui = true;
		if (event.aborted) {
			debug("跳过：这一轮是 aborted");
			return;
		}
		// 必须在这里 await：handler 返回后 ctx 会失效（session replacement / reload 守卫），
		// 再做异步工作会报 "ctx is stale"。agent_settled 之后已无自动工作，阻塞它是安全的。
		try {
			await retitle(ctx, false);
		} catch (error) {
			debug(`生成失败：${(error as Error).message}`);
		}
	});

	// 用户在 pi 内用 /name 手动改名时，顺手把 tab 名也同步更新。
	pi.on("session_info_changed", (event, ctx) => {
		if (writingSessionName) return;
		if (ctx.mode === "tui") isTui = true;
		if (!isTui) return;

		const last = lastMarker(ctx);
		const extraMine = [last?.tabName, last?.name];
		if (event.name) {
			host.rename(buildTabName(event.name, ctx), extraMine);
		} else {
			host.restore(extraMine);
		}
	});

	// 恢复会话、切换会话或 herdr-app 重启后，补同步一次 tab 名；切到无名新会话则还原。
	pi.on("session_start", (_event, ctx) => {
		pendingInputText = undefined;
		isTui = ctx.mode === "tui";
		if (!isTui) return;

		const name = pi.getSessionName();
		const last = lastMarker(ctx);
		const extraMine = [last?.tabName, last?.name];
		if (name) {
			host.rename(buildTabName(name, ctx), extraMine);
		} else {
			host.restore(extraMine);
		}
	});

	// pi 退出后还原为未命名，免得 tab 留着旧会话名。
	pi.on("session_shutdown", (_event, ctx) => {
		if (!isTui) return;
		const name = pi.getSessionName();
		const last = lastMarker(ctx);
		const derived = name ? buildTabName(name, ctx) : undefined;
		host.restore([last?.tabName, last?.name, derived, name]);
	});

	pi.registerCommand("retitle", {
		description: "重新生成中文短标题并同步会话名与 tab 名（会覆盖手改的名字）",
		handler: async (_args, ctx) => {
			if (ctx.mode === "tui") isTui = true;
			try {
				const name = await retitle(ctx, true);
				ctx.ui.notify(
					name ? `标题已更新：${name}` : "标题未更新（模型不可用或对话为空）",
					name ? "info" : "warning",
				);
			} catch (error) {
				ctx.ui.notify(`标题生成失败：${(error as Error).message}`, "error");
			}
		},
	});
}
