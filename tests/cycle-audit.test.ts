// Audit fixes (S2): cycle correctness on Pi 1.6.1's real event order, through registerCompactor + fakePi.
import assert from "node:assert/strict";
import { test } from "node:test";
import { registerCompactor } from "../src/wire.ts";
import { fakePi } from "./helpers.ts";

const turnEnd = (toolResults = 0, outcome = "completed", context?: unknown) => ({ outcome, toolResults: Array.from({ length: toolResults }, () => ({})), entries: [], continue: false, context });
const user = (id: string, text: string) => ({ type: "message", id, message: { role: "user", text, content: [{ type: "text", text }] } });
const assistant = (id: string, text: string) => ({ type: "message", id, message: { role: "assistant", text, content: [{ type: "text", text }] } });
const branch = [user("u1", "Build the parser"), assistant("a1", "ok"), user("u2", "keep the old API"), assistant("a2", "done"), user("u3", "add tests")];
const settle = (outcome = "completed", context?: unknown) => ({ outcome, entries: [], continue: false, context });
const session = () => ({ contextEntries: branch.map((e) => ({ sourceEntry: e, messages: [e.message] })) });
const compactEvent = (over: Record<string, unknown> = {}) => ({
	reason: "manual",
	willRetry: false,
	signal: new AbortController().signal,
	branchEntries: branch,
	preparation: {
		firstKeptEntryId: "u3",
		messagesToSummarize: branch.slice(0, 4).map((e) => e.message),
		turnPrefixMessages: [],
		tokensBefore: 80_000,
		previousSummary: undefined,
		fileOps: { read: new Set(["a.ts"]), written: new Set(), edited: new Set(["b.ts"]) },
	},
	...over,
});
const entryOf = (tokensBefore: number, reason: string) => ({ compactionEntry: { type: "compaction", tokensBefore, details: undefined }, fromExtension: true, reason, willRetry: false });
const doneEvents = (f: ReturnType<typeof fakePi>) => f.emitted.filter(([c]) => c === "compactor:done").map(([, d]) => d as any);

async function setup(options: Parameters<typeof fakePi>[0] = { mode: "tui" }) {
	const f = fakePi(options);
	// What Pi hands session_before_compact for our ctx.compact: the session of `branch`, cut before u3.
	f.compaction.preparation = compactEvent().preparation;
	f.compaction.branchEntries = branch;
	const api = registerCompactor(f.pi, {
		agentDir: f.agentDir,
		stderr: (t: string) => void f.stderr.push(t),
		convertToLlm: (messages: unknown[]) => messages,
		serializeConversation: (messages: unknown[]) => messages.map((m) => `[${(m as any).role}] ${(m as any).text}`).join("\n"),
		estimateTokens: () => 500,
		keepRecentTokens: () => 500,
	} as never);
	await f.fire("session_start", { reason: "startup" });
	return { f, api };
}

/** At 75%, settle preflight, then the agent's handoff: the cycle is compacting and Pi has not been asked yet. */
async function toCompacting(f: ReturnType<typeof fakePi>, handoff = "Goal: ship T2") {
	f.setPercent(75);
	await f.fire("agent_before_settle", settle());
	await f.tool("compaction_ready", { handoff });
	assert.equal(f.compacts.length, 0);
}

test("S2a tui: Pi's own abort of our turn-end compaction does not drop the resume", async () => {
	const { f, api } = await setup();
	f.setPercent(75);
	await f.fire("agent_before_settle", settle());
	for (let i = 0; i < 3; i++) await f.fire("turn_end", turnEnd(1, "completed", session()));
	assert.equal(f.compacts.length, 1);
	assert.equal(api.cycle.state().phase, "compacting", "our compaction is running");
	assert.deepEqual(f.sent as unknown[], []);
	// Pi's AgentSession.compact() begins with abort(): the aborted run settles (fakePi emits it), then Pi's hooks, then onComplete.
	let aborts = 0;
	f.pi.on("agent_settled", (e: any) => void (e.aborted && aborts++));
	await f.settled();
	assert.equal(aborts, 1, "the compaction aborted the running turn first");
	assert.equal(f.sent.length, 1);
	assert.equal(f.sent[0][0].customType, "compactor-resume");
	assert.deepEqual(f.sent[0][1], { triggerTurn: true, deliverAs: "followUp" });
	assert.equal(doneEvents(f).length, 1);
	assert.equal(api.cycle.state().phase, "idle");
});

test("S2a tui: an aborted turn_end caused by our own compaction does not cancel the cycle either", async () => {
	const { f, api } = await setup();
	f.setPercent(75);
	await f.fire("agent_before_settle", settle());
	for (let i = 0; i < 3; i++) await f.fire("turn_end", turnEnd(1, "completed", session()));
	await f.fire("turn_end", turnEnd(0, "aborted"));
	assert.equal(api.cycle.state().phase, "compacting");
	await f.settled();
	assert.equal(f.sent.length, 1);
});

test("S2b tui: Pi's threshold compaction while compacting uses the handoff, ends the cycle with done and resume", async () => {
	const { f, api } = await setup();
	api.settings.store().update("global", "safePoint", "turn");
	f.setPercent(75);
	const [pre] = (await f.fire("turn_end", turnEnd(0))) as any[];
	assert.equal(pre.continue, true);
	await f.tool("compaction_ready", { handoff: "Goal: X" });
	f.setPercent(80);
	const [result] = (await f.fire("session_before_compact", compactEvent({ reason: "threshold" }))) as any[];
	assert.equal(result.cancel, undefined);
	assert.match(result.compaction.summary, /## Handoff\nGoal: X/);
	assert.equal(result.compaction.details.compactor.handoff, true);
	assert.equal(result.compaction.details.compactor.reason, "threshold");
	assert.equal(doneEvents(f).length, 0);
	await f.fire("session_compact", entryOf(82_000, "threshold"));
	const done = doneEvents(f);
	assert.equal(done.length, 1);
	assert.equal(done[0].handoff, true);
	assert.equal(done[0].tokensBefore, 82_000);
	assert.equal(f.sent.length, 1, "the work interrupted at the turn end resumes");
	assert.equal(f.sent[0][0].customType, "compactor-resume");
	assert.deepEqual(f.sent[0][1], { triggerTurn: true, deliverAs: "followUp" });
	assert.equal(api.cycle.state().phase, "idle");
	assert.equal(api.cycle.snapshot().handoff, undefined);
	await f.fire("agent_settled", { aborted: false });
	assert.equal(f.compacts.length, 0, "never compacts twice");
});

test("S2b tui: a threshold compaction at settle with no interrupted work emits done and sends no resume", async () => {
	const { f, api } = await setup();
	await toCompacting(f);
	await f.fire("session_before_compact", compactEvent({ reason: "threshold" }));
	await f.fire("session_compact", entryOf(82_000, "threshold"));
	assert.equal(doneEvents(f).length, 1);
	assert.deepEqual(f.sent as unknown[], []);
	assert.equal(api.cycle.state().phase, "idle");
});

test("S2b tui: a threshold compaction landing while our own ctx.compact is pending ends the cycle once", async () => {
	const { f, api } = await setup();
	await toCompacting(f);
	f.refuseCompaction(new Error("Already compacted"));
	await f.fire("agent_settled", { aborted: false });
	assert.equal(f.compacts.length, 1);
	await f.fire("session_compact", entryOf(82_000, "threshold"));
	assert.equal(doneEvents(f).length, 1);
	await f.settled();
	assert.equal(api.cycle.state().phase, "idle", "the late failure of the superseded request is ignored");
	assert.equal(doneEvents(f).length, 1);
	assert.equal(f.notes.filter(([t]) => /compaction failed/.test(t)).length, 0);
});

test("S2c tui: Escape after compaction_ready with nothing in flight resets the cycle", async () => {
	const { f, api } = await setup();
	await toCompacting(f, "Goal: stale");
	await f.fire("agent_settled", { aborted: true });
	assert.equal(api.cycle.state().phase, "idle");
	assert.equal(api.cycle.snapshot().handoff, undefined);
	assert.equal(api.cycle.snapshot().why, undefined);
	// /compactor now starts a new cycle instead of reporting "already running"
	await f.command("now");
	assert.doesNotMatch(f.notes.at(-1)![0], /already running/);
	assert.equal(api.cycle.state().phase, "preflight");
});

test("S2c tui: after Escape a user /compact does not use the stale handoff and the next settle does not compact", async () => {
	const { f } = await setup();
	await toCompacting(f, "Goal: stale");
	await f.fire("agent_settled", { aborted: true });
	const [result] = (await f.fire("session_before_compact", compactEvent())) as any[];
	assert.doesNotMatch(result.compaction.summary, /stale/);
	assert.equal(result.compaction.details.compactor.handoff, false);
	await f.fire("session_compact", entryOf(80_000, "manual"));
	assert.equal(doneEvents(f).length, 0, "not our compaction");
	f.setPercent(20);
	await f.fire("agent_settled", { aborted: false });
	assert.equal(f.compacts.length, 0);
});

test("S2c tui: an aborted turn end after compaction_ready also resets the cycle", async () => {
	const { f, api } = await setup();
	await toCompacting(f);
	await f.fire("turn_end", turnEnd(0, "aborted"));
	assert.equal(api.cycle.state().phase, "idle");
});

test("S2c tui: any session_compact that is not ours ends the cycle", async () => {
	const { f, api } = await setup();
	await toCompacting(f);
	await f.fire("session_compact", entryOf(99_000, "overflow"));
	assert.equal(api.cycle.state().phase, "idle");
	assert.equal(api.cycle.snapshot().handoff, undefined);
	assert.equal(doneEvents(f).length, 0);
	assert.deepEqual(f.sent as unknown[], []);
	const preflight = await setup();
	preflight.f.setPercent(75);
	await preflight.f.fire("agent_before_settle", settle());
	assert.equal(preflight.api.cycle.state().phase, "preflight");
	await preflight.f.fire("session_compact", entryOf(80_000, "manual"));
	assert.equal(preflight.api.cycle.state().phase, "idle");
});

test("S2d tui: /compactor off stops an armed cycle at the next settle boundary", async () => {
	const { f, api } = await setup();
	f.setPercent(75);
	const [pre] = (await f.fire("agent_before_settle", settle())) as any[];
	assert.equal(pre.entries[0].customType, "compactor-preflight");
	await f.command("off");
	assert.deepEqual(await f.fire("agent_before_settle", settle()), [undefined]);
	assert.equal(api.cycle.state().phase, "idle");
	await f.fire("agent_settled", { aborted: false });
	assert.equal(f.compacts.length, 0);
	assert.deepEqual(f.sent as unknown[], []);
});

test("S2d tui: /compactor off stops a preflight at a turn end and a ready handoff at settle", async () => {
	const { f, api } = await setup();
	f.setPercent(75);
	await f.fire("agent_before_settle", settle());
	await f.command("off");
	assert.deepEqual(await f.fire("turn_end", turnEnd(1, "completed", session())), [undefined]);
	assert.equal(api.cycle.state().phase, "idle");
	assert.equal(f.compacts.length, 0);

	const second = await setup();
	await toCompacting(second.f);
	await second.f.command("off");
	assert.deepEqual(await second.f.fire("agent_before_settle", settle("completed", session())), [undefined]);
	await second.f.fire("agent_settled", { aborted: false });
	assert.equal(second.f.compacts.length, 0);
	assert.equal(second.api.cycle.state().phase, "idle");
	assert.deepEqual(await second.f.fire("session_before_compact", compactEvent({ reason: "threshold" })), [undefined], "Pi's default summary, no handoff");
});

test("S2d tui: /compactor off during a ready handoff stops the settle compaction (agent_settled alone)", async () => {
	const { f, api } = await setup();
	await toCompacting(f);
	await f.command("off");
	await f.fire("agent_settled", { aborted: false });
	assert.equal(f.compacts.length, 0);
	assert.equal(api.cycle.state().phase, "idle");
});

test("S2d: a manual cycle survives enabled false", async () => {
	const { f, api } = await setup();
	await f.command("off");
	f.setPercent(30);
	await f.command("now");
	assert.equal(api.cycle.state().phase, "preflight");
	await f.fire("agent_before_settle", settle());
	assert.equal(api.cycle.state().phase, "compacting", "the manual cycle is not stopped by the disabled config");
});

test("S2e tui: /compactor now with unknown usage does not seed 0 as a baseline", async () => {
	const { f, api } = await setup();
	f.setPercent(null);
	await f.command("now");
	assert.equal(api.cycle.state().phase, "preflight");
	assert.equal(api.cycle.state().preflightAt, undefined);
	assert.equal(f.sent.length, 1);
	assert.doesNotMatch(f.sent[0][0].content, /at 0%/);
	assert.equal(f.sent[0][0].details, undefined);
	assert.equal(f.statuses.at(-1)![1], "🗜️ preflight", "the footer shows the phase without a fake percent");
	// first boundary with real usage sets the baseline instead of exhausting the budget
	f.setPercent(40);
	await f.fire("turn_end", turnEnd(1, "completed", session()));
	assert.equal(f.compacts.length, 0);
	assert.equal(api.cycle.state().phase, "preflight");
	assert.equal(api.cycle.state().preflightAt, 40_000);
	assert.equal(f.statuses.at(-1)![1], "🗜️ preflight 40%");
	f.setPercent(49);
	await f.fire("turn_end", turnEnd(1, "completed", session()));
	assert.equal(f.compacts.length, 1, "the budget counts from the first real measurement");
	await f.settled();
});

test("S2f tui: after a failed compaction Pi's threshold compaction is allowed", async () => {
	const { f, api } = await setup();
	await toCompacting(f);
	f.refuseCompaction(new Error("boom"));
	await f.fire("agent_settled", { aborted: false });
	await f.settled();
	assert.equal(api.cycle.state().phase, "cooldown");
	f.setPercent(85);
	const [result] = (await f.fire("session_before_compact", compactEvent({ reason: "threshold" }))) as any[];
	assert.equal(result.cancel, undefined);
	assert.ok(result.compaction);
	assert.equal(result.compaction.details.compactor.handoff, false);
});

test("S2g tui: done.tokensBefore is the CompactionResult's, with lastUsage only as the fallback", async () => {
	const { f } = await setup();
	f.compaction.preparation = { ...compactEvent().preparation, tokensBefore: 91_000 };
	await toCompacting(f);
	await f.fire("agent_settled", { aborted: false });
	await f.settled();
	assert.equal(doneEvents(f)[0].tokensBefore, 91_000, "Pi's measure, not the cached 75% usage");

	// Pi's result always carries tokensBefore; the fallback only guards against one that does not.
	const second = await setup();
	await toCompacting(second.f);
	second.f.ctx.compact = (o) => o?.onComplete?.({ details: { compactor: { strategy: "hybrid" } } });
	await second.f.fire("agent_settled", { aborted: false });
	assert.equal(doneEvents(second.f)[0].tokensBefore, 75_000);
});

test("S2g tui: a cached usage of 0 never wins over the result", async () => {
	const { f } = await setup();
	f.compaction.preparation = { ...compactEvent().preparation, tokensBefore: 64_000 };
	f.setPercent(0);
	await f.command("now");
	// preflight at 0% (real usage 0); the handoff and Pi's own compaction follow
	await f.tool("compaction_ready", { handoff: "H" });
	await f.fire("agent_settled", { aborted: false });
	await f.settled();
	assert.equal(doneEvents(f)[0].tokensBefore, 64_000);
});

for (const mode of ["tui", "rpc"] as const) {
	test(`S2h ${mode}: /compactor now with enabled false still applies the strategy`, async () => {
		const { f, api } = await setup({ mode });
		api.settings.store().update("global", "enabled", false);
		api.settings.store().update("global", "preflight.enabled", false);
		f.setPercent(75);
		await f.command("now");
		assert.equal(f.compacts.length, 1);
		await f.settled();
		const entry = f.entries.at(-1) as any;
		assert.equal(entry.fromExtension, true, "not Pi's default summary");
		assert.equal(entry.details.compactor.strategy, "hybrid");
		assert.equal(entry.details.compactor.reason, "manual");
		assert.match(entry.summary, /Original request: Build the parser/);
		assert.match(entry.summary, /<modified-files>\nb\.ts\n<\/modified-files>/);
		assert.equal(f.completions.length, 1);
	});
}

test("S2h tui: with enabled false and no cycle Pi compacts as usual", async () => {
	const { f, api } = await setup();
	api.settings.store().update("global", "enabled", false);
	assert.deepEqual(await f.fire("session_before_compact", compactEvent()), [undefined]);
	assert.equal(f.completions.length, 0);
});
