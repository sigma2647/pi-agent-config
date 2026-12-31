/**
 * Auto Title 核心纯逻辑：配置、标题清洗与显示宽度、首条 prompt 截断、
 * git root / 文件夹名解析、tab 名格式化、模型提示词与校验、以及 herdr-app / herdr 目标解析。
 *
 * 零 pi 运行时依赖，便于独立测试。
 */

import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";

/** 会话里记录本扩展写入标题的 custom entry 类型。 */
export const MARKER = "auto-title";

export type TitleSource = "prompt" | "llm";

export type MarkerData = {
	name: string;
	/** 实际写到 tab / pane 的完整名字（可能包含目录后缀），用于保护手改与退出还原。 */
	tabName?: string;
	/** "prompt" = 首条用户消息即时占位；"llm"（或旧记录缺省）= 模型总结。 */
	source?: TitleSource;
};

export type Config = {
	/** 距上次 LLM 总结累计新增多少 token 后再次刷新。 */
	refreshTokens: number;
	/** 标题显示宽度上限（终端列宽：ASCII 算 1 列，中文/全角/Emoji 算 2 列）。 */
	maxWidth: number;
	/** 首条用户消息即时占位的显示宽度上限。 */
	promptMaxWidth: number;
	/** 是否允许标题里保留常见英文/数字技术词（如 git、API、herdr-app）。 */
	allowAscii: boolean;
	/** 喂给模型的对话摘录长度上限（字符）。 */
	excerptChars: number;
	/** 是否在 tab / pane 名称中附加项目目录名（优先 git root，否则当前目录名）。 */
	includeFolder: boolean;
};

export const DEFAULTS: Config = {
	refreshTokens: 20_000,
	maxWidth: 20,
	promptMaxWidth: 20,
	allowAscii: true,
	excerptChars: 6_000,
	includeFolder: true,
};

/** 兼容旧版 auto-title.json（含 maxChars 字段）。 */
export type RawConfig = Partial<Config> & {
	maxChars?: unknown;
};

function positive(value: unknown, fallback: number): number {
	return typeof value === "number" && Number.isFinite(value) && value > 0
		? value
		: fallback;
}

function bool(value: unknown, fallback: boolean): boolean {
	return typeof value === "boolean" ? value : fallback;
}

/** 解析配置对象，缺失或非法字段回退默认值。 */
export function parseConfig(raw: RawConfig | null | undefined): Config {
	const data = raw ?? {};
	// 兼容旧配置：如果只配了 maxChars 而没配 maxWidth，按中文每字 2 列折算。
	const legacyWidth =
		data.maxWidth === undefined && typeof data.maxChars === "number"
			? positive(data.maxChars, 8) * 2
			: DEFAULTS.maxWidth;
	const maxWidth = positive(data.maxWidth, legacyWidth);
	const promptMaxWidth = positive(data.promptMaxWidth, maxWidth);
	return {
		refreshTokens: positive(data.refreshTokens, DEFAULTS.refreshTokens),
		maxWidth,
		promptMaxWidth,
		allowAscii: bool(data.allowAscii, DEFAULTS.allowAscii),
		excerptChars: positive(data.excerptChars, DEFAULTS.excerptChars),
		includeFolder: bool(data.includeFolder, DEFAULTS.includeFolder),
	};
}

/** 估算单个 Unicode 码点的终端显示列宽（ASCII 为 1，CJK / 全角 / Emoji 为 2）。 */
export function charWidth(ch: string): number {
	const cp = ch.codePointAt(0);
	if (cp === undefined) return 0;
	if (cp <= 0x1f || (cp >= 0x7f && cp <= 0x9f)) return 0;
	// 组合变音符号 / 零宽连接符 / 变体选择符
	if (
		(cp >= 0x0300 && cp <= 0x036f) ||
		cp === 0x200d ||
		(cp >= 0xfe00 && cp <= 0xfe0f)
	) {
		return 0;
	}
	if (cp < 0x7f) return 1;
	// 常见全角、CJK 统一表意文字、假名、韩文、Emoji 区段
	if (
		(cp >= 0x1100 && cp <= 0x115f) ||
		cp === 0x2329 ||
		cp === 0x232a ||
		(cp >= 0x2e80 && cp <= 0xa4cf && cp !== 0x303f) ||
		(cp >= 0xac00 && cp <= 0xd7a3) ||
		(cp >= 0xf900 && cp <= 0xfaff) ||
		(cp >= 0xfe10 && cp <= 0xfe19) ||
		(cp >= 0xfe30 && cp <= 0xfe6f) ||
		(cp >= 0xff00 && cp <= 0xff60) ||
		(cp >= 0xffe0 && cp <= 0xffe6) ||
		(cp >= 0x1f300 && cp <= 0x1faff) ||
		(cp >= 0x20000 && cp <= 0x3fffd)
	) {
		return 2;
	}
	return 1;
}

/** 计算字符串的终端显示列宽。 */
export function displayWidth(text: string): number {
	let total = 0;
	for (const ch of Array.from(text)) {
		total += charWidth(ch);
	}
	return total;
}

/** 按显示列宽截断字符串；超出时保留末尾省略号 `…`（1 列）。 */
export function truncateByWidth(text: string, maxWidth: number): string {
	const trimmed = text.trim();
	if (displayWidth(trimmed) <= maxWidth) return trimmed;
	if (maxWidth <= 1) return "…";

	const budget = maxWidth - 1;
	let out = "";
	let width = 0;
	for (const ch of Array.from(trimmed)) {
		const w = charWidth(ch);
		if (width + w > budget) break;
		out += ch;
		width += w;
	}
	const cleaned = out.replace(/[\s，,、。；;：:！!？?~～\-/]+$/, "").trim();
	return cleaned ? `${cleaned}…` : `${out.trim()}…`;
}

/**
 * 把用户第一条消息清洗并截断为即时占位标题。
 * 适合在用户刚发出消息、模型尚未回复前立即写进会话名和 tab 名。
 */
export function extractPromptTitle(
	raw: string,
	maxWidth: number,
): string | undefined {
	if (!raw) return undefined;

	// 去掉最外层的 <hc ...>...</hc> 包装标签（保留里面的正文）
	const unwrapped = raw
		.replace(/^\s*<hc\b[^>]*>([\s\S]*?)<\/hc>\s*$/i, "$1")
		.trim();
	if (!unwrapped) return undefined;

	// 按行扫描，跳过空行和代码围栏，取第一段有意义的文本
	const lines = unwrapped.split(/\r?\n/);
	let candidate = "";
	let inFence = false;
	for (const rawLine of lines) {
		const line = rawLine.trim();
		if (line.startsWith("```")) {
			inFence = !inFence;
			continue;
		}
		if (inFence || !line) continue;
		// 跳过纯 XML / 系统标记行
		if (/^<\/?[a-zA-Z][\w:-]*(?:\s[^>]*)?>$/.test(line)) continue;
		candidate = line;
		break;
	}
	if (!candidate) return undefined;

	// 去掉开头常见 markdown 列表 / 引用 / 标题记号，合并多余空白
	const normalized = candidate
		.replace(/^[#>*\s]+/, "")
		.replace(/^(?:[-•*]|\d+[.)])\s+/, "")
		.replace(/[`*_]/g, "")
		.replace(/\s+/g, " ")
		.replace(/[。.，,、；;：:！!？?~～]+$/, "")
		.trim();

	if (!normalized) return undefined;
	return truncateByWidth(normalized, maxWidth);
}

/** 去掉模型输出里的引号、句末标点、markdown 记号。 */
export function cleanTitle(raw: string): string | undefined {
	const cleaned = raw
		.split("\n")[0]
		.replace(/[`*_#>]/g, "")
		.replace(/^[\s「『“”"'《》【】\[(]+/, "")
		.replace(/[\s」』“”"'《》【】\])]+$/, "")
		.replace(/[。.，,、；;：:！!？?~～-]+$/, "")
		.replace(/\s+/g, " ")
		.trim();
	return cleaned || undefined;
}

/** 标题不合格的原因，合格返回 undefined。 */
export function problemOf(title: string, cfg: Config): string | undefined {
	if (!cfg.allowAscii && /[A-Za-z]/.test(title)) {
		return "混进了英文字母，换成中文说法";
	}
	const width = displayWidth(title);
	if (width > cfg.maxWidth) {
		return `显示宽度 ${width} 列，超过上限 ${cfg.maxWidth} 列（中文每字 2 列、英文 1 列），删掉次要的词`;
	}
	return undefined;
}

/** 生成标题总结的系统提示词。 */
export function titlePrompt(cfg: Config): string {
	const maxZh = Math.max(4, Math.floor(cfg.maxWidth / 2));
	const langRule = cfg.allowAscii
		? "以中文为主，常见技术词（如 git、API、herdr-app、PR）可直接保留英文，无需生硬翻译。"
		: "只用中文，英文术语换成中文说法。";
	const examples = cfg.allowAscii
		? "例：修复标题截断、优化 herdr-app 改名、排查 API 超时。"
		: "例：修复标题截断、加听写热键、排查搜索超时。";
	return [
		"给一段编程对话写标题。标题显示在终端 tab 上，让人一眼认出这个会话在干什么。",
		`它是一句极短的任务简报：动词加对象，只说当前的主要目标，总显示宽度不超过 ${cfg.maxWidth} 列（约 ${maxZh} 个中文字，中文占 2 列、英文和数字占 1 列）。`,
		"不写过程、结论、进展，不加修饰词，不附加项目目录名。",
		langRule,
		"只输出标题本身，不加引号、标点或解释。",
		examples,
	].join("\n");
}

/**
 * 向上查找 git root（支持普通仓库 .git 目录与 worktree .git 文件）。
 * 找到则返回 git root 文件夹名；否则返回当前目录名（家目录返回 `~`）。
 */
export function projectFolderName(
	cwd: string,
	options?: {
		exists?: (path: string) => boolean;
		home?: string;
	},
): string | undefined {
	if (!cwd) return undefined;
	const checkExists = options?.exists ?? existsSync;
	const home = resolve(options?.home ?? homedir());
	const start = resolve(cwd);

	let dir = start;
	while (true) {
		if (checkExists(join(dir, ".git"))) {
			const name = basename(dir);
			return name || undefined;
		}
		const parent = dirname(dir);
		if (parent === dir) break;
		dir = parent;
	}

	if (start === home) return "~";
	const name = basename(start);
	return name || start;
}

/**
 * 把标题格式化为写给 herdr-app / herdr tab 的最终展示名。
 * 启用 includeFolder 且有目录名时拼为 `标题 · 目录名`；若标题本身已包含该目录名则不重复拼接。
 */
export function formatTabName(
	title: string,
	folder: string | undefined,
	includeFolder: boolean,
): string {
	const trimmed = title.trim();
	if (!includeFolder || !folder) return trimmed;
	const cleanFolder = folder.trim();
	if (!cleanFolder) return trimmed;
	if (trimmed.toLowerCase().includes(cleanFolder.toLowerCase())) {
		return trimmed;
	}
	return `${trimmed} · ${cleanFolder}`;
}

/** 判断一个已存在的 tab / pane 名称是否仍可由本扩展接管（未被用户手改）。 */
export function canRenameLabel(
	currentLabel: string | null | undefined,
	defaults: string[],
	knownMine: Iterable<string | undefined>,
): boolean {
	const label = (currentLabel ?? "").trim();
	if (!label) return true;
	if (defaults.includes(label)) return true;
	for (const mine of knownMine) {
		if (mine && label === mine) return true;
	}
	return false;
}

// ------------------------------------------------------------------ herdr-app ls 解析

export type HerdrAppTerminal = {
	terminal?: string;
	pane?: string;
	app?: string | null;
	name?: string | null;
};

export type HerdrAppTab = {
	id?: string;
	name?: string;
	active?: boolean;
	terminals?: HerdrAppTerminal[];
};

export type HerdrAppSpace = {
	id?: string;
	name?: string;
	machine?: string | null;
	tabs?: HerdrAppTab[];
};

export type HerdrAppLsResult = {
	spaces?: HerdrAppSpace[];
};

export type HerdrAppLocation = {
	spaceId: string;
	tabId: string;
	tabName: string;
	tabNumber: string;
	paneId: string;
	paneName: string | null;
	/** 当前 tab 里共有多少个终端 pane（>1 表示分屏）。 */
	terminalCount: number;
};

/**
 * 从 `herdr-app ls` 的 JSON 输出中按 `HC_TERMINAL_ID` 定位当前终端所在的 tab 和 pane。
 * 优先匹配本机 space（`machine == null`）的精确 terminal ID，避免与远程机器上的同名 ID 冲突。
 */
export function findHerdrAppLocation(
	ls: HerdrAppLsResult,
	terminalId: string,
): HerdrAppLocation | undefined {
	if (!terminalId || !Array.isArray(ls?.spaces)) return undefined;

	const scan = (localOnly: boolean): HerdrAppLocation | undefined => {
		for (const space of ls.spaces ?? []) {
			const isLocal = space.machine === null || space.machine === undefined;
			if (localOnly && !isLocal) continue;
			const tabs = space.tabs ?? [];
			for (let i = 0; i < tabs.length; i += 1) {
				const tab = tabs[i];
				const terminals = tab.terminals ?? [];
				for (const item of terminals) {
					const matched = localOnly
						? item.terminal === terminalId
						: item.terminal === terminalId ||
							Boolean(item.terminal?.endsWith(`/${terminalId}`));
					if (!matched) continue;
					if (!space.id || !tab.id || !item.pane) continue;
					return {
						spaceId: space.id,
						tabId: tab.id,
						tabName: tab.name ?? "",
						tabNumber: String(i + 1),
						paneId: item.pane,
						paneName: item.name ?? null,
						terminalCount: terminals.length,
					};
				}
			}
		}
		return undefined;
	};

	return scan(true) ?? scan(false);
}
