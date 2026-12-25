/**
 * auto-title: dynamic session titles for pi.
 *
 * - Automatically names an unnamed session after its first real user turn.
 * - After every user turn settles, asks a decision model (classifier) whether
 *   the work moved on to a different task; if so, regenerates the title.
 * - Manual renames (/name, --name) are respected: only titles this extension
 *   set are eligible for automatic renaming.
 * - Titles are generated with a normal chat model; the session id is passed to
 *   every title request so providers like opencode-go accept it.
 *
 * Model config: ~/.pi/agent/configs/auto-title.json (both fields optional)
 *   {
 *     "titleModel": "provider/model",   // null or omitted = current session model
 *     "classifierModel": "provider/model" // "auto" or omitted = best available Jev
 *   }
 */

import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

const CUSTOM_TYPE = "auto-title";
const CONFIG_FILE = "auto-title.json";
const RENAME_THRESHOLD = 0.85;
const MAX_TITLE_CHARS = 32;
const MIN_PROMPT_CHARS = 2;
const MAX_RECENT_PROMPTS = 6;
const MAX_PROMPT_CHARS = 400;
const MAX_REPLY_CHARS = 400;
const MAX_STATE_PROMPTS = 4;

type Config = {
	titleModel: string | null;
	classifierModel: string;
};

const DEFAULT_CONFIG: Config = {
	titleModel: null,
	classifierModel: "auto",
};

function agentDir(): string {
	return process.env.PI_CODING_AGENT_DIR || join(homedir(), ".pi", "agent");
}

function loadConfig(): Config {
	let raw: Record<string, unknown> = {};
	try {
		const parsed = JSON.parse(readFileSync(join(agentDir(), "configs", CONFIG_FILE), "utf8"));
		if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) raw = parsed as Record<string, unknown>;
	} catch {
		// missing or invalid config: use defaults
	}
	const cfg: Config = { ...DEFAULT_CONFIG };
	if (raw.titleModel === null) cfg.titleModel = null;
	else if (typeof raw.titleModel === "string") cfg.titleModel = raw.titleModel.trim() || null;
	if (typeof raw.classifierModel === "string" && raw.classifierModel.trim()) cfg.classifierModel = raw.classifierModel.trim();
	return cfg;
}

type State = {
	autoTitle: string | undefined;
	locked: boolean;
	checkPending: boolean;
	sessionFile: string | undefined;
	shutDown: boolean;
	busy: boolean;
	pending: boolean;
	lastCtx: any;
	abort: AbortController | undefined;
	classifier: any;
	config: Config;
};

const state: State = {
	autoTitle: undefined,
	locked: false,
	checkPending: false,
	sessionFile: undefined,
	shutDown: false,
	busy: false,
	pending: false,
	lastCtx: undefined,
	abort: undefined,
	classifier: undefined,
	config: loadConfig(),
};

let api: ExtensionAPI | undefined;

// ── Conversation helpers ────────────────────────────────────────────────

function contentText(content: unknown): string {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	return content
		.filter((b: any) => b?.type === "text" && typeof b.text === "string")
		.map((b: any) => b.text)
		.join("\n");
}

/** Skill invocations arrive as an expanded <skill ...>...</skill> block; name from the args. */
function stripSkillBlock(text: string): string {
	const m = text.match(/^<skill\s+name="([^"]+)"[^>]*>\n[\s\S]*?\n<\/skill>(?:\n\n([\s\S]+))?$/);
	if (!m) return text;
	const args = (m[2] ?? "").trim();
	return args || m[1];
}

function userTextOf(message: any): string | undefined {
	const text = stripSkillBlock(contentText(message?.content)).trim();
	if (!text) return undefined;
	const compact = text.replace(/\s+/g, "");
	if (compact.length < MIN_PROMPT_CHARS) return undefined;
	if (!/[\p{L}\p{N}]/u.test(compact)) return undefined;
	return text;
}

function clip(s: string, max: number): string {
	return s.length > max ? `${s.slice(0, max - 1).trimEnd()}…` : s;
}

function branchMessages(ctx: any): { prompts: string[]; lastReply: string } {
	const prompts: string[] = [];
	let lastReply = "";
	for (const entry of ctx.sessionManager.getBranch()) {
		if (entry.type !== "message") continue;
		const msg = entry.message;
		if (msg?.role === "user") {
			const text = userTextOf(msg);
			if (text) prompts.push(text);
		} else if (msg?.role === "assistant") {
			const text = contentText(msg.content).trim();
			if (text) lastReply = text;
		}
	}
	return { prompts, lastReply };
}

function titleInput(ctx: any): string | undefined {
	const { prompts, lastReply } = branchMessages(ctx);
	if (prompts.length === 0) return undefined;
	const recent = prompts.slice(-MAX_RECENT_PROMPTS);
	const parts = ["User messages (oldest to newest):", ...recent.map((p, i) => `${i + 1}. ${clip(p, MAX_PROMPT_CHARS)}`)];
	if (lastReply) parts.push("", `Latest assistant reply (excerpt): ${clip(lastReply, MAX_REPLY_CHARS)}`);
	return parts.join("\n");
}

// ── Title generation ────────────────────────────────────────────────────

function sanitizeTitle(raw: string): string | undefined {
	let title = raw
		.split(/\r?\n/)
		.map((l) => l.trim())
		.find((l) => l.length > 0);
	if (!title) return undefined;
	title = title
		.replace(/^```[a-zA-Z]*\s*/, "")
		.replace(/```$/, "")
		.trim()
		.replace(/^(?:title|标题|会话标题)\s*[:：]\s*/i, "")
		.replace(/^["'`“”‘’「」『』《》#*\-\s]+/, "")
		.replace(/["'`“”‘’「」『』*]+$/, "")
		.replace(/[\p{Cc}\p{Bidi_Control}]/gu, " ")
		.replace(/\s+/g, " ")
		.replace(/[.。!！?？,，;；:：、\s]+$/u, "")
		.trim();
	if (!title) return undefined;
	if (title.length > MAX_TITLE_CHARS) title = title.slice(0, MAX_TITLE_CHARS).trimEnd();
	return title || undefined;
}

function splitSpec(spec: string): { provider: string; id: string } | undefined {
	const i = spec.indexOf("/");
	if (i <= 0 || i === spec.length - 1) return undefined;
	return { provider: spec.slice(0, i), id: spec.slice(i + 1) };
}

function resolveTitleModel(ctx: any): any {
	const cur = ctx.model;
	const spec = splitSpec(state.config.titleModel ?? "");
	if (!spec) return cur;
	try {
		return ctx.modelRegistry.find(spec.provider, spec.id) ?? cur;
	} catch {
		return cur;
	}
}

async function requestTitle(ctx: any, input: string, signal: AbortSignal): Promise<string | undefined> {
	const systemPrompt =
		`You name chat sessions. Write a single short noun-phrase title for the conversation shown, in the same language as the user's messages. ` +
		`Prefer at most 6 words in English, or about 16 Chinese characters. ` +
		`Focus on the user's current task or topic. No quotes, no markdown, no trailing punctuation, no explanation. Output only the title.`;
	const messages = [
		{
			role: "user" as const,
			content: [{ type: "text" as const, text: `${input}\n\nOutput only the title.` }],
			timestamp: Date.now(),
		},
	];
	const preferred = resolveTitleModel(ctx);
	const candidates: any[] = [];
	if (preferred) candidates.push(preferred);
	if (ctx.model && (!preferred || ctx.model !== preferred)) candidates.push(ctx.model);

	for (const model of candidates) {
		try {
			const response = await ctx.modelRegistry.complete(
				model,
				{ systemPrompt, messages },
				{
					signal,
					maxTokens: 512,
					cacheRetention: "none",
					sessionId: ctx.sessionManager.getSessionId(),
				},
			);
			if (signal.aborted) return undefined;
			if (response.stopReason === "error" || response.stopReason === "aborted") continue;
			const text = (response.content ?? [])
				.filter((c: any) => c.type === "text" && typeof c.text === "string")
				.map((c: any) => c.text)
				.join("\n");
			const title = sanitizeTitle(text);
			if (title) return title;
		} catch {
			// try the next candidate
		}
	}
	return undefined;
}

// ── Classifier drift check ──────────────────────────────────────────────

function versionScore(id: string): number {
	const m = id.match(/(\d+(?:\.\d+)+)/);
	return m ? Number.parseFloat(m[1]) : 0;
}

async function resolveClassifier(ctx: any): Promise<any> {
	if (state.classifier) return state.classifier;
	let available: any[] = [];
	try {
		available = await ctx.modelRegistry.getAvailableOfType("classifier");
	} catch {
		return undefined;
	}
	if (!Array.isArray(available) || available.length === 0) return undefined;
	const spec = state.config.classifierModel;
	let chosen: any;
	if (spec && spec !== "auto") {
		chosen = available.find((m) => `${m.provider}/${m.id}` === spec);
	} else {
		const jevs = available.filter((m) => /jev/i.test(m.id));
		const pool = jevs.length > 0 ? jevs : available;
		chosen = [...pool].sort((a, b) => versionScore(b.id) - versionScore(a.id) || (a.cost?.input ?? Infinity) - (b.cost?.input ?? Infinity))[0];
	}
	if (chosen) state.classifier = chosen;
	return chosen;
}

async function classifyDrift(ctx: any, sessionName: string, signal: AbortSignal): Promise<number | undefined> {
	const classifier = await resolveClassifier(ctx);
	if (!classifier || signal.aborted) return undefined;
	const { prompts, lastReply } = branchMessages(ctx);
	if (prompts.length === 0) return undefined;
	const statePayload = {
		sessionName,
		recentUserPrompts: prompts.slice(-MAX_STATE_PROMPTS).map((p) => clip(p, MAX_PROMPT_CHARS)),
		lastAssistantReply: clip(lastReply, MAX_REPLY_CHARS),
	};
	try {
		const result = await ctx.modelRegistry.classify(
			classifier,
			{
				state: statePayload,
				questions: {
					q: {
						type: "bool",
						instructions:
							"A coding-agent session is named after the task it started with. Judge whether the recent work has moved on to a different task than the one the session name describes.",
						criteria: {
							true: "The recent prompts are about a different task than the session name describes.",
							false:
								"The recent prompts continue the named task, including related subtasks, follow-ups, fixes, refinements or reviews of the same work.",
						},
					},
				},
			},
			{ signal },
		);
		if (result.stopReason !== "stop") return undefined;
		const answer = result.answers?.q;
		return answer?.type === "bool" ? answer.probability : undefined;
	} catch {
		return undefined;
	}
}

// ── Session naming operations ───────────────────────────────────────────

function isCurrentSession(ctx: any): boolean {
	return !state.shutDown && ctx.sessionManager.getSessionFile() === state.sessionFile;
}

function applyTitle(ctx: any, title: string, kind: "named" | "renamed"): void {
	if (!api || !isCurrentSession(ctx)) return;
	if (state.locked) return;
	state.autoTitle = title;
	state.locked = false;
	api.setSessionName(title);
	api.appendEntry(CUSTOM_TYPE, { title });
	if (ctx.hasUI) {
		ctx.ui.notify(`${kind === "named" ? "Session named" : "Session renamed"}: ${title}`, "info");
	}
}

export default function (pi: ExtensionAPI) {
	api = pi;

	pi.on("session_start", async (_event, ctx) => {
		state.abort?.abort();
		state.config = loadConfig();
		state.autoTitle = undefined;
		state.locked = false;
		state.checkPending = false;
		state.sessionFile = ctx.sessionManager.getSessionFile();
		state.shutDown = false;
		state.busy = false;
		state.pending = false;
		state.abort = undefined;
		state.classifier = undefined;

		for (const entry of ctx.sessionManager.getBranch()) {
			if (entry.type === "custom" && entry.customType === CUSTOM_TYPE) {
				const title = (entry as any).data?.title;
				if (typeof title === "string") state.autoTitle = title;
			}
		}
		const current = pi.getSessionName();
		state.locked = !!current && current !== state.autoTitle;
	});

	pi.on("session_info_changed", async (event) => {
		// Ignore the name we just set ourselves.
		if (event.name && event.name === state.autoTitle) return;
		if (event.name) {
			state.locked = true;
		} else {
			state.locked = false;
			state.autoTitle = undefined;
		}
	});

	pi.on("session_shutdown", async () => {
		state.shutDown = true;
		state.abort?.abort();
		state.abort = undefined;
		state.busy = false;
	});

	pi.on("before_agent_start", async (event: any) => {
		if ("messageType" in event && event.messageType !== "user") return;
		state.checkPending = true;
	});

	pi.on("agent_settled", async (event: any, ctx: any) => {
		if (event.aborted) return;
		tick(ctx);
	});

	function tick(ctx: any): void {
		if (!ctx.hasUI || !isCurrentSession(ctx)) return;
		if (state.busy) {
			state.pending = true;
			state.lastCtx = ctx;
			return;
		}
		const name = pi.getSessionName();
		if (name && name !== state.autoTitle) {
			// Manually named (e.g. /name or --name): never touch it.
			state.locked = true;
			return;
		}
		if (!name) {
			const { prompts } = branchMessages(ctx);
			if (prompts.length === 0) return;
			state.checkPending = false;
			void runInitial(ctx);
			return;
		}
		if (!state.checkPending) return;
		state.checkPending = false;
		void runDriftCheck(ctx, name);
	}

	async function withBusy(ctx: any, fn: (signal: AbortSignal) => Promise<void>): Promise<void> {
		state.busy = true;
		state.pending = false;
		const controller = new AbortController();
		state.abort = controller;
		try {
			await fn(controller.signal);
		} catch {
			// best-effort
		} finally {
			if (state.abort === controller) state.abort = undefined;
			state.busy = false;
			if (state.pending && !state.shutDown) {
				state.pending = false;
				const nextCtx = state.lastCtx ?? ctx;
				state.lastCtx = undefined;
				queueMicrotask(() => tick(nextCtx));
			}
		}
	}

	async function runInitial(ctx: any): Promise<void> {
		const input = titleInput(ctx);
		if (!input) return;
		await withBusy(ctx, async (signal) => {
			const title = await requestTitle(ctx, input, signal);
			if (!title || signal.aborted || !isCurrentSession(ctx)) return;
			if (pi.getSessionName()) return; // named meanwhile
			applyTitle(ctx, title, "named");
		});
	}

	async function runDriftCheck(ctx: any, oldName: string): Promise<void> {
		await withBusy(ctx, async (signal) => {
			const probability = await classifyDrift(ctx, oldName, signal);
			if (probability === undefined || signal.aborted || !isCurrentSession(ctx)) return;
			if (probability < RENAME_THRESHOLD) return;
			if (pi.getSessionName() !== oldName) return;
			const input = titleInput(ctx);
			if (!input) return;
			const title = await requestTitle(ctx, input, signal);
			if (!title || title === oldName || signal.aborted || !isCurrentSession(ctx)) return;
			if (pi.getSessionName() !== oldName || state.locked) return;
			applyTitle(ctx, title, "renamed");
		});
	}
}
