import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { carryOver } from "../src/history.ts";
import { registerCompactor } from "../src/wire.ts";
import { fakePi } from "./helpers.ts";

// Window 100k, softThreshold 70 -> 70k threshold. A fresh session starts at the first assistant turn's context (floor);
// the carry-over is how much of a fresh session's room (threshold - floor) the last compaction's baseline still uses.
const assistant = (context: number) => ({ type: "message", message: { role: "assistant", usage: { input: context - 1000, cacheRead: 1000, cacheWrite: 0, output: 500 } } });
const user = { type: "message", message: { role: "user", content: [{ type: "text", text: "hi" }] } };
const compaction = (tokensBefore: number) => ({ type: "compaction", summary: "S", tokensBefore, details: { compactor: { pins: 0 } } });

async function setup(entries: unknown[], project?: Record<string, unknown>) {
	const f = fakePi();
	if (project) {
		mkdirSync(join(f.ctx.cwd, ".pi"), { recursive: true });
		writeFileSync(join(f.ctx.cwd, ".pi", "compactor.json"), JSON.stringify(project));
	}
	f.entries.push(...entries);
	registerCompactor(f.pi, { agentDir: f.agentDir, stderr: () => {} });
	await f.fire("session_start", { reason: "startup" });
	return f;
}

const last = (f: ReturnType<typeof fakePi>) => f.statuses.at(-1)?.[1];

test("the footer counts the compactions of the session branch", async () => {
	const f = await setup([user, assistant(10_000), compaction(70_000), user, assistant(15_000), compaction(70_000), user, assistant(15_000)]);
	assert.equal(last(f), "🗜️ 2× · 60k to compact");
});

test("without compactions the footer is unchanged", async () => {
	const f = await setup([user, assistant(10_000)]);
	assert.equal(last(f), "🗜️ 60k to compact");
});

test("the footer advises a fresh start when the carry-over reaches freshStartCarryover", async () => {
	// floor 10k, baseline 25k: (25-10)/(70-10) = 25% >= default 25
	const f = await setup([user, assistant(10_000), compaction(70_000), user, assistant(25_000)]);
	assert.equal(last(f), "🗜️ 1× · start fresh · 60k to compact");
});

test("below freshStartCarryover the footer only counts", async () => {
	// (24-10)/(70-10) = 23.3% < 25
	const f = await setup([user, assistant(10_000), compaction(70_000), user, assistant(24_000)]);
	assert.equal(last(f), "🗜️ 1× · 60k to compact");
});

test("the carry-over is measured after the last compaction only", async () => {
	// first compaction left 40k (50%), the last one 12k (3%): no advice
	const f = await setup([user, assistant(10_000), compaction(70_000), assistant(40_000), compaction(70_000), assistant(12_000)]);
	assert.equal(last(f), "🗜️ 2× · 60k to compact");
});

test("no advice until a turn after the last compaction measured its baseline", async () => {
	const f = await setup([user, assistant(10_000), compaction(70_000), user, assistant(40_000), compaction(70_000)]);
	assert.equal(last(f), "🗜️ 2× · 60k to compact");
});

test("freshStartCarryover 0 turns the advice off", async () => {
	const f = await setup([user, assistant(10_000), compaction(70_000), user, assistant(40_000)], { freshStartCarryover: 0 });
	assert.equal(last(f), "🗜️ 1× · 60k to compact");
});

test("the count also shows while a cycle runs", async () => {
	const f = await setup([user, assistant(10_000), compaction(70_000), user, assistant(15_000)]);
	f.setPercent(75);
	await f.fire("turn_end", { outcome: "completed", toolResults: [], entries: [], continue: false });
	assert.match(last(f)!, /^🗜️ 1× · (pending|preflight) 75%$/);
});

test("the count also shows right after compacting, before usage is known again", async () => {
	const f = await setup([user, assistant(10_000), compaction(70_000), user, assistant(15_000)]);
	f.entries.push(compaction(70_000));
	f.setPercent(null);
	await f.fire("session_compact", { reason: "manual" });
	assert.equal(last(f), "🗜️ 2× · compacted");
});

test("the advice is decided on the shown percent, so 24.6% shown as 25% advises", async () => {
	// (24,760 - 10,000) / 60,000 = 24.6%
	const f = await setup([user, assistant(10_000), compaction(70_000), user, assistant(24_760)]);
	assert.equal(last(f), "🗜️ 1× · start fresh · 60k to compact");
	await f.command("status");
	const text = f.notes.at(-1)![0];
	assert.ok(text.includes("carry-over 25% of a fresh session's room (start fresh at 25%) · start fresh advised"), text);
});

test("24.4% shows as 24% and does not advise", async () => {
	// (24,640 - 10,000) / 60,000 = 24.4%
	const f = await setup([user, assistant(10_000), compaction(70_000), user, assistant(24_640)]);
	assert.equal(last(f), "🗜️ 1× · 60k to compact");
	await f.command("status");
	const text = f.notes.at(-1)![0];
	assert.ok(text.includes("session: 1 compaction · carry-over 24% of a fresh session's room (start fresh at 25%)"), text);
	assert.ok(!text.includes("start fresh advised"), text);
});

test("/compactor status explains a carry-over not measured yet", async () => {
	const f = await setup([user, assistant(10_000), compaction(70_000)]);
	await f.command("status");
	const text = f.notes.at(-1)![0];
	assert.ok(text.includes("session: 1 compaction · carry-over measured after the next turn"), text);
});

test("/compactor status reports the session's compactions and carry-over", async () => {
	const f = await setup([user, assistant(10_000), compaction(70_000), user, assistant(25_000)]);
	await f.command("status");
	const text = f.notes.at(-1)![0];
	assert.ok(text.includes("session: 1 compaction · carry-over 25% of a fresh session's room (start fresh at 25%) · start fresh advised"), text);
});

test("/compactor status without compactions says so", async () => {
	const f = await setup([user, assistant(10_000)]);
	await f.command("status");
	const text = f.notes.at(-1)![0];
	assert.ok(text.includes("session: 0 compactions"), text);
});

// Audit S6b: "last compaction" survives /reload because it is derived from the branch.
const compactorEntry = (compactor: Record<string, unknown>, tokensBefore = 65_000) => ({ type: "compaction", summary: "S", tokensBefore, details: { compactor } });

test("S6b: /compactor status derives the last compaction from the latest compaction entry, with no event", async () => {
	const f = await setup([
		user,
		assistant(10_000),
		compactorEntry({ reason: "manual", strategy: "summary", fallback: "none", handoff: false, pins: 1, tokensBefore: 40_000 }),
		compactorEntry({ reason: "threshold", why: "preflight-budget", strategy: "handoff-only", fallback: "none", handoff: true, pins: 2, tokensBefore: 65_000 }),
		user,
		assistant(15_000),
	]);
	await f.command("status");
	const text = f.notes.at(-1)![0];
	assert.ok(text.includes("last compaction: threshold (preflight-budget) · strategy handoff-only · fallback: none · 65000 tokens before · 2 pins · handoff yes"), text);
	assert.ok(!text.includes("none yet"), text);
	assert.ok(text.includes("session: 2 compactions"), text);
});

test("S6b: the branch entry wins over an older compactor:done event", async () => {
	const f = await setup([user, assistant(10_000), compactorEntry({ reason: "manual", strategy: "summary", fallback: "none", handoff: false, pins: 0 })]);
	f.emit("compactor:done", { reason: "threshold", compactor: { strategy: "hybrid", handoff: true } });
	await f.command("status");
	const text = f.notes.at(-1)![0];
	assert.ok(text.includes("last compaction: manual · strategy summary"), text);
});

test("S6b: without compactor details on the branch the event is the fallback, and with neither it is none yet", async () => {
	const f = await setup([user, assistant(10_000), { type: "compaction", summary: "S", tokensBefore: 1 }]);
	await f.command("status");
	assert.ok(f.notes.at(-1)![0].includes("last compaction: none yet"), f.notes.at(-1)![0]);
	f.emit("compactor:done", { reason: "manual", compactor: { strategy: "hybrid", fallback: "none", handoff: false, pins: 0 }, tokensBefore: 5 });
	await f.command("status");
	assert.ok(f.notes.at(-1)![0].includes("last compaction: manual · strategy hybrid"), f.notes.at(-1)![0]);
});

// Audit S6c: a floor above the soft threshold leaves no room; a measured baseline then carries over everything.
test("S6c: carryOver is at least 100% when the floor is at or above the threshold and a baseline is measured", () => {
	assert.equal(carryOver({ compactions: 1, floor: 80_000, baseline: 85_000 }, 70_000), 100);
	assert.equal(carryOver({ compactions: 1, floor: 70_000, baseline: 70_000 }, 70_000), 100);
	assert.equal(carryOver({ compactions: 1, floor: 80_000 }, 70_000), undefined, "still unmeasured without a baseline");
	assert.equal(carryOver({ compactions: 0, floor: 10_000 }, 70_000), undefined);
	assert.equal(carryOver({ compactions: 1, floor: 10_000, baseline: 25_000 }, 70_000), 25, "room above zero is unchanged");
});

test("S6c: the footer and /compactor status advise a fresh start when the floor is above the soft threshold", async () => {
	const f = await setup([user, assistant(80_000), compaction(90_000), user, assistant(85_000)]);
	assert.match(last(f)!, /^🗜️ 1× · start fresh · /);
	await f.command("status");
	const text = f.notes.at(-1)![0];
	assert.ok(text.includes("session: 1 compaction · carry-over 100% of a fresh session's room (start fresh at 25%) · start fresh advised"), text);
	assert.ok(!text.includes("measured after the next turn"), text);
});

test("S6c: with the advice turned off a floor above the threshold still reports 100% without advising", async () => {
	const f = await setup([user, assistant(80_000), compaction(90_000), user, assistant(85_000)], { freshStartCarryover: 0 });
	assert.equal(last(f), "🗜️ 1× · 60k to compact");
	await f.command("status");
	const text = f.notes.at(-1)![0];
	assert.ok(text.includes("carry-over 100% of a fresh session's room"), text);
	assert.ok(!text.includes("start fresh advised"), text);
});
