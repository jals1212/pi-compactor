import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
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

test("the count also shows while a cycle runs and right after compacting", async () => {
	const f = await setup([user, assistant(10_000), compaction(70_000), user, assistant(15_000)]);
	f.setPercent(75);
	await f.fire("turn_end", { outcome: "completed", toolResults: [], entries: [], continue: false });
	assert.match(last(f)!, /^🗜️ 1× · (pending|preflight) 75%$/);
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
