// Fake Pi extension API: records handlers, tools, commands, messages, events and UI calls; tests fire events through it.
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after } from "node:test";

const temps: string[] = [];

// Registered when the file loads (not on first use, which may be inside a test and would end with that test):
// the hook belongs to the importing test file, whose directories are all gone when it ends.
after(() => {
	for (const dir of temps.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** A fresh temp dir, removed when the test file ends. */
export function tempDir(prefix: string): string {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	temps.push(dir);
	return dir;
}

export interface CompactCall {
	options: { customInstructions?: string; onComplete?: (r: unknown) => void; onError?: (e: Error) => void };
}

export interface Completion {
	model: unknown;
	context: { messages: { role: string; content: { type: string; text: string }[]; timestamp: number }[] };
	options: { maxTokens?: number; signal?: AbortSignal; cacheRetention?: string; sessionId?: string };
}

export interface FakeResponse {
	content: { type: string; text?: string }[];
	stopReason: string;
	usage?: unknown;
	errorMessage?: string;
}

export const reply = (text: string, over: Partial<FakeResponse> = {}): FakeResponse => ({
	content: [{ type: "text", text }],
	stopReason: "stop",
	usage: { input: 10, output: 5 },
	...over,
});

export interface FakeCtx {
	cwd: string;
	hasUI: boolean;
	model: { provider: string; id: string; contextWindow?: number } | undefined;
	ui: {
		notify(text: string, type?: string): void;
		setStatus(key: string, text: string | undefined): void;
		select(title: string, options: string[]): Promise<string | undefined>;
		input(title: string, placeholder?: string): Promise<string | undefined>;
		editor(title: string, prefill?: string): Promise<string | undefined>;
	};
	sessionManager: { getBranch(): unknown[] };
	getContextUsage(): { tokens: number | null; contextWindow: number; percent: number | null } | undefined;
	compact(options?: CompactCall["options"]): void;
	mode: "tui" | "rpc" | "json" | "print";
	isIdle(): boolean;
	modelRegistry: { find(provider: string, id: string): unknown; complete(model: unknown, context: Completion["context"], options: Completion["options"]): Promise<FakeResponse> };
	[key: string]: unknown;
}

/** A dialog the extension opened (`ctx.ui.select/input/editor`). */
export interface Dialog {
	kind: "select" | "input" | "editor";
	title: string;
	options?: string[];
	/** Placeholder (input) or prefill (editor). */
	initial?: string;
}

/** What a dialog answers: text, `undefined` (cancelled) or a function of the dialog. An empty script cancels. */
export type Answer = string | undefined | ((dialog: Dialog) => string | undefined);

/** Answer a select with the first option that starts with `prefix`. */
export const pick =
	(prefix: string): Answer =>
	(dialog) => {
		const found = dialog.options?.find((o) => o.startsWith(prefix));
		if (found === undefined) throw new Error(`no option starting with ${JSON.stringify(prefix)} in ${JSON.stringify(dialog.options)}`);
		return found;
	};

export interface FakePi {
	pi: any;
	handlers: Map<string, ((event: any, ctx: any) => unknown)[]>;
	tools: Map<string, any>;
	commands: Map<string, any>;
	notes: [string, string | undefined][];
	statuses: [string, string | undefined][];
	stderr: string[];
	sent: [any, any][];
	emitted: [string, unknown][];
	compacts: CompactCall[];
	/** Calls to ctx.modelRegistry.complete, in order. */
	completions: Completion[];
	/** Models ctx.modelRegistry.find knows, keyed `provider/id`. */
	registry: Map<string, unknown>;
	/** What ctx.modelRegistry.complete answers next; a function receives the call. */
	setReply(next: FakeResponse | Error | ((call: Completion) => FakeResponse)): void;
	ctx: FakeCtx;
	agentDir: string;
	/** Dialogs opened so far, in order. */
	dialogs: Dialog[];
	/** Queue the answers for the next dialogs. */
	answers(...answers: Answer[]): void;
	/** Session entries `ctx.sessionManager.getBranch()` returns; `pi.appendEntry` adds custom entries here. */
	entries: unknown[];
	appended: [string, unknown][];
	/**
	 * What Pi hands `session_before_compact` for `ctx.compact`: `preparation` (default: cut at `k1`, `tokensBefore` the current usage)
	 * and `branchEntries` (default: `entries`).
	 */
	compaction: { preparation?: Record<string, unknown>; branchEntries?: unknown[] };
	/** Resolves when every `ctx.compact` sequence started so far has ended (onComplete or onError called). */
	settled(): Promise<void>;
	/** Make Pi refuse the next compactions before any extension runs (Pi's "Nothing to compact", "Already compacted"). */
	refuseCompaction(error: Error | undefined): void;
	/** Run `/compactor <args>` through its registered handler. */
	command(args?: string): Promise<void>;
	/** Set the context usage percent the next events will report (window 100k tokens). */
	setPercent(percent: number | null): void;
	fire(event: string, payload?: Record<string, unknown>): Promise<unknown[]>;
	/** Run a registered tool through its execute(). */
	tool(name: string, params: Record<string, unknown>): Promise<any>;
	emit(channel: string, data: unknown): void;
}

export const WINDOW = 100_000;

/** A boundary projection larger than Pi's default keepRecentTokens (20000, chars/4): the cut keeps the second turn. */
export const bigSession = () => ({
	contextEntries: ["u1", "u2"].map((id) => {
		const message = { role: "user", content: [{ type: "text", text: `${id} ${"x".repeat(100_000)}` }] };
		return { sourceEntry: { type: "message", id, message }, messages: [message] };
	}),
});

export function fakePi(options: { hasUI?: boolean; model?: FakeCtx["model"]; mode?: "tui" | "rpc" | "json" | "print"; trusted?: boolean } = {}): FakePi {
	const root = tempDir("compactor-wire-");
	const agentDir = join(root, "agent");
	const cwd = join(root, "project");
	mkdirSync(cwd, { recursive: true });
	const handlers = new Map<string, ((event: any, ctx: any) => unknown)[]>();
	const listeners = new Map<string, ((data: unknown) => void)[]>();
	const tools = new Map<string, any>();
	const commands = new Map<string, any>();
	const notes: [string, string | undefined][] = [];
	const statuses: [string, string | undefined][] = [];
	const stderr: string[] = [];
	const sent: [any, any][] = [];
	const emitted: [string, unknown][] = [];
	const compacts: CompactCall[] = [];
	const completions: Completion[] = [];
	const registry = new Map<string, unknown>();
	const dialogs: Dialog[] = [];
	const script: Answer[] = [];
	const entries: unknown[] = [];
	const appended: [string, unknown][] = [];
	const ask = async (dialog: Dialog) => {
		dialogs.push(dialog);
		const answer = script.shift();
		return typeof answer === "function" ? answer(dialog) : answer;
	};
	let next: FakeResponse | Error | ((call: Completion) => FakeResponse) = reply("SUMMARY");
	let percent: number | null = 10;
	/** A run is in progress (from the first turn event until `agent_settled`); Pi's `compact()` aborts it first. */
	let running = false;
	let refusal: Error | undefined;
	const sequences = new Set<Promise<void>>();
	const piCompaction: FakePi["compaction"] = {};
	const ctx: FakeCtx = {
		cwd,
		hasUI: options.hasUI ?? true,
		// Real Pi always sets the mode; interactive is the default, print/json are asked for explicitly.
		mode: options.mode ?? "tui",
		...(options.trusted === undefined ? {} : { isProjectTrusted: () => options.trusted }),
		model: "model" in options ? options.model : { provider: "anthropic", id: "opus", contextWindow: WINDOW },
		ui: {
			notify: (text, type) => void notes.push([text, type]),
			setStatus: (key, text) => void statuses.push([key, text]),
			select: (title, options) => ask({ kind: "select", title, options }),
			input: (title, placeholder) => ask({ kind: "input", title, initial: placeholder }),
			editor: (title, prefill) => ask({ kind: "editor", title, initial: prefill }),
		},
		sessionManager: { getBranch: () => entries },
		getContextUsage: () => ({ tokens: percent === null ? null : (percent / 100) * WINDOW, contextWindow: WINDOW, percent }),
		compact: (o = {}) => {
			compacts.push({ options: o });
			const run = new Promise<void>((resolve) => setImmediate(resolve)).then(() => compaction(o));
			const tracked = run.finally(() => void sequences.delete(tracked));
			sequences.add(tracked);
		},
		isIdle: () => !running,
		modelRegistry: {
			find: (provider, id) => registry.get(`${provider}/${id}`),
			async complete(model, context, opts) {
				const call = { model, context, options: opts };
				completions.push(call);
				if (next instanceof Error) throw next;
				return typeof next === "function" ? next(call) : next;
			},
		},
	};
	const emit = (channel: string, data: unknown) => {
		emitted.push([channel, data]);
		for (const l of listeners.get(channel) ?? []) {
			try {
				l(data);
			} catch {}
		}
	};
	const dispatch = async (event: string, payload: Record<string, unknown>) => {
		const results = [];
		for (const h of handlers.get(event) ?? []) results.push(await h({ type: event, ...payload }, ctx));
		return results;
	};
	const fire = async (event: string, payload: Record<string, unknown> = {}) => {
		if (event === "agent_settled") running = false;
		else if (event === "turn_end") running = true;
		return dispatch(event, payload);
	};
	/**
	 * Pi 1.6.1 `AgentSession.compact()`: abort a running agent (its `agent_settled` has `aborted: true`), `session_before_compact`
	 * (reason manual; an extension may cancel or supply the compaction), append the compaction entry, `session_compact`, then
	 * `onComplete(result)`; any failure, including an exception thrown by `onComplete`, goes to `onError`.
	 */
	const compaction = async (options: CompactCall["options"]) => {
		try {
			if (running) {
				running = false;
				await dispatch("agent_settled", { aborted: true });
			}
			if (refusal) throw refusal;
			const usage = ctx.getContextUsage();
			const preparation = piCompaction.preparation ?? {
				firstKeptEntryId: "k1",
				messagesToSummarize: [],
				turnPrefixMessages: [],
				tokensBefore: usage?.tokens ?? 0,
				previousSummary: undefined,
				fileOps: { read: new Set(), written: new Set(), edited: new Set() },
			};
			const results = (await dispatch("session_before_compact", {
				preparation,
				branchEntries: piCompaction.branchEntries ?? entries,
				customInstructions: options.customInstructions,
				reason: "manual",
				willRetry: false,
				signal: new AbortController().signal,
			})) as ({ cancel?: boolean; compaction?: Record<string, any> } | undefined)[];
			if (results.some((r) => r?.cancel)) throw new Error("Compaction cancelled");
			const fromExtension = results.some((r) => r?.compaction);
			const provided = results.findLast((r) => r?.compaction)?.compaction;
			const summary: string = provided?.summary ?? "Pi default summary";
			const firstKeptEntryId = provided?.firstKeptEntryId ?? (preparation.firstKeptEntryId as string);
			const tokensBefore = provided?.tokensBefore ?? (preparation.tokensBefore as number);
			const result: Record<string, unknown> = { summary, firstKeptEntryId, tokensBefore };
			if (provided?.details !== undefined) result.details = provided.details;
			if (provided?.usage !== undefined) result.usage = provided.usage;
			const entry = { type: "compaction", id: `compaction-${entries.filter((e) => (e as { type?: string }).type === "compaction").length + 1}`, ...result, fromExtension };
			entries.push(entry);
			await dispatch("session_compact", { compactionEntry: entry, fromExtension, reason: "manual", willRetry: false });
			options.onComplete?.(result);
		} catch (error) {
			options.onError?.(error instanceof Error ? error : new Error(String(error)));
		}
	};
	const pi = {
		on(event: string, handler: (event: any, ctx: any) => unknown) {
			handlers.set(event, [...(handlers.get(event) ?? []), handler]);
			return () => {};
		},
		registerTool: (def: any) => void tools.set(def.name, def),
		registerCommand: (name: string, def: any) => void commands.set(name, def),
		sendMessage: (message: any, opts: any) => void sent.push([message, opts]),
		appendEntry: (customType: string, data?: unknown) => {
			appended.push([customType, data]);
			entries.push({ type: "custom", customType, data });
		},
		events: {
			emit,
			on(channel: string, handler: (data: unknown) => void) {
				listeners.set(channel, [...(listeners.get(channel) ?? []), handler]);
				return () => listeners.set(channel, (listeners.get(channel) ?? []).filter((h) => h !== handler));
			},
		},
	};
	return {
		pi,
		handlers,
		tools,
		commands,
		notes,
		statuses,
		stderr,
		sent,
		emitted,
		compacts,
		completions,
		registry,
		setReply: (r) => void (next = r),
		ctx,
		agentDir,
		dialogs,
		answers: (...a) => void script.push(...a),
		entries,
		appended,
		async command(args = "") {
			await commands.get("compactor").handler(args, ctx);
		},
		setPercent: (p) => void (percent = p),
		fire,
		compaction: piCompaction,
		async settled() {
			while (sequences.size > 0) await Promise.all([...sequences]);
		},
		refuseCompaction: (error) => void (refusal = error),
		async tool(name, params) {
			return tools.get(name).execute("call-1", params, undefined, undefined, ctx);
		},
		emit,
	};
}
