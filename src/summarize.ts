// LLM summarizer for the compaction strategies: the configured summary model (else the session model) answers one
// prompt, as in Pi's custom-compaction example. Pi's serializer is injected (runtime import), so this runs under
// plain `node --test`.
import { randomUUID } from "node:crypto";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { SummarizeRequest } from "./strategy.ts";

export const SUMMARY_MAX_TOKENS = 8192;

export interface SummarizerDeps {
	ctx: Pick<ExtensionContext, "model" | "modelRegistry">;
	/** `provider/modelId`; null uses the session model. */
	summaryModel: string | null;
	signal?: AbortSignal;
	/** Messages to readable text: `serializeConversation(convertToLlm(messages))`. */
	serialize(messages: unknown[]): string;
	warn?(text: string): void;
	sessionId?(): string;
}

interface Response {
	content: { type: string; text?: string }[];
	stopReason: string;
	usage?: unknown;
	errorMessage?: string;
}

function pickModel(deps: SummarizerDeps) {
	if (deps.summaryModel) {
		const at = deps.summaryModel.indexOf("/");
		const found = at > 0 ? deps.ctx.modelRegistry.find(deps.summaryModel.slice(0, at), deps.summaryModel.slice(at + 1)) : undefined;
		if (found) return found;
		deps.warn?.(`summaryModel ${deps.summaryModel} was not found; using the session model`);
	}
	if (deps.ctx.model) return deps.ctx.model;
	throw new Error("no model available to summarize (set summaryModel or select a model)");
}

export function buildPrompt(conversation: string, request: SummarizeRequest): string {
	const parts = [
		"You are summarizing a coding-agent conversation so the work can continue after the context is compacted. The summary replaces the discarded messages, so it must contain everything needed to carry on:",
		"1. Goals and the user's requests, including constraints and corrections\n2. Decisions made and why\n3. Current state: what is done, what is in progress, blockers and open questions\n4. Next steps\n5. Files and commands that matter, with exact paths and names",
		"Be concise and factual; use structured markdown with these sections. Do not invent anything.",
	];
	if (request.previousSummary) parts.push(`Previous summary, to merge with the conversation below (keep what is still true, update the rest):\n<previous-summary>\n${request.previousSummary}\n</previous-summary>`);
	if (request.instructions) parts.push(`Additional guidance:\n${request.instructions}`);
	parts.push(`<conversation>\n${conversation}\n</conversation>`);
	return parts.join("\n\n");
}

/** Conservative characters per token when fitting the prompt to the summary model's window (code and JSON run denser than 4). */
const CHARS_PER_TOKEN = 3;
const SEPARATOR = "\n\n";

function elision(omittedChars: number): string {
	return `[…truncated by the compactor: ~${Math.ceil(omittedChars / 4)} tokens omitted, too large to summarize]`;
}
/** Longest marker the cut can add, so its length is reserved before choosing the cap. */
const MAX_ELISION = elision(Number.MAX_SAFE_INTEGER).length + 2;

function cut(text: string, cap: number): string {
	if (text.length <= cap) return text;
	const head = Math.ceil(cap / 2);
	const tail = cap - head;
	return `${text.slice(0, head)}\n${elision(text.length - cap)}\n${tail > 0 ? text.slice(text.length - tail) : ""}`;
}

/**
 * Serializes the conversation to fit `available` characters. When it does not fit, each message is serialized alone
 * and the largest ones are cut to one shared cap (head and tail kept, marker in between); smaller messages stay whole.
 * A single pasted file larger than the window then no longer makes the summary fail with "prompt is too long".
 */
export function fitConversation(messages: unknown[], serialize: (messages: unknown[]) => string, available: number | undefined): string {
	const whole = serialize(messages);
	if (available === undefined || whole.length <= available) return whole;
	const parts = messages.map((m) => serialize([m])).filter((p) => p.length > 0);
	let remaining = Math.max(0, available - parts.length * (SEPARATOR.length + MAX_ELISION));
	const sizes = parts.map((p) => p.length).sort((a, b) => a - b);
	let cap = Number.POSITIVE_INFINITY;
	for (let i = 0; i < sizes.length; i++) {
		const share = Math.floor(remaining / (sizes.length - i));
		if (sizes[i] > share) {
			cap = share;
			break;
		}
		remaining -= sizes[i];
	}
	return parts.map((p) => cut(p, cap)).join(SEPARATOR);
}

export function createSummarizer(deps: SummarizerDeps) {
	return async (request: SummarizeRequest): Promise<{ text: string; usage?: unknown }> => {
		const model = pickModel(deps);
		const window = (model as { contextWindow?: number }).contextWindow;
		const available =
			typeof window === "number" && window > 0
				? Math.max(0, (window - SUMMARY_MAX_TOKENS) * CHARS_PER_TOKEN - buildPrompt("", request).length)
				: undefined;
		const prompt = buildPrompt(fitConversation(request.messages, deps.serialize, available), request);
		const response = (await deps.ctx.modelRegistry.complete(
			model,
			{ messages: [{ role: "user", content: [{ type: "text", text: prompt }], timestamp: Date.now() }] },
			{ maxTokens: SUMMARY_MAX_TOKENS, signal: deps.signal, cacheRetention: "none", sessionId: deps.sessionId?.() ?? randomUUID() },
		)) as unknown as Response;
		if (response.stopReason === "length" || response.stopReason === "error" || response.stopReason === "aborted") {
			throw new Error(`summary ${response.stopReason}${response.errorMessage ? `: ${response.errorMessage}` : ""}`);
		}
		const text = response.content
			.filter((c) => c.type === "text" && typeof c.text === "string")
			.map((c) => c.text)
			.join("\n")
			.trim();
		return { text, usage: response.usage };
	};
}
