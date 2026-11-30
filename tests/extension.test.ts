// Smoke test: loads extensions/compactor.ts, the only file that imports Pi runtime values, on a fake ExtensionAPI.
import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { getAgentDir, SettingsManager } from "@earendil-works/pi-coding-agent";
import extension from "../extensions/compactor.ts";
import { bigSession, fakePi } from "./helpers.ts";

/** Points Pi's agent dir (what `getAgentDir()` reads) at the test's temp dir, so nothing reads the real ~/.pi. */
function load(t: TestContext, options: Parameters<typeof fakePi>[0] = {}) {
	const f = fakePi(options);
	const before = process.env.PI_CODING_AGENT_DIR;
	process.env.PI_CODING_AGENT_DIR = f.agentDir;
	// The extension asks getAgentDir() again when the cut needs keepRecentTokens, so the variable stays set for the whole test.
	t.after(() => {
		if (before === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = before;
	});
	assert.equal(getAgentDir(), f.agentDir, "the env var the extension's getAgentDir() honors");
	extension(f.pi);
	return f;
}

test("the extension registers its tools, command and lifecycle handlers on load", (t) => {
	const f = load(t);
	assert.deepEqual([...f.tools.keys()].sort(), ["compaction_defer", "compaction_ready"]);
	assert.deepEqual([...f.commands.keys()], ["compactor"]);
	assert.deepEqual(
		[...f.handlers.keys()].sort(),
		["agent_before_settle", "agent_settled", "model_select", "session_before_compact", "session_compact", "session_start", "turn_end"],
	);
});

test("loaded for real, a session starts and /compactor status answers", async (t) => {
	const f = load(t);
	await f.fire("session_start", { reason: "startup" });
	await f.command("status");
	assert.ok(f.notes.some(([text]) => text.startsWith("phase: idle")), JSON.stringify(f.notes));
});

/** Settle preflight at 75%, then the agent's handoff, then the compaction boundary in print mode, where the extension reads Pi's keepRecentTokens. */
async function compactAtBoundary(f: ReturnType<typeof fakePi>) {
	await f.fire("session_start", { reason: "startup" });
	f.setPercent(75);
	await f.fire("agent_before_settle", { outcome: "completed", entries: [], continue: false });
	await f.tool("compaction_ready", { handoff: "Goal: ship" });
	await f.fire("agent_before_settle", { outcome: "completed", entries: [], continue: false, context: bigSession() });
}

for (const [trusted, expected] of [
	[false, { projectTrusted: false }],
	[true, { projectTrusted: true }],
] as const) {
	test(`keepRecentTokens asks Pi's SettingsManager with projectTrusted ${trusted} when the project is ${trusted ? "" : "not "}trusted`, async (t) => {
		const calls: unknown[][] = [];
		t.mock.method(SettingsManager, "create", (...args: unknown[]) => {
			calls.push(args);
			return { getCompactionSettings: () => ({ keepRecentTokens: 20_000 }) } as never;
		});
		const f = load(t, { mode: "print", trusted });
		await compactAtBoundary(f);
		assert.equal(calls.length, 1, "the cut asked Pi's settings once");
		assert.deepEqual(calls[0], [f.ctx.cwd, f.agentDir, expected]);
	});
}

test("without isProjectTrusted (older Pi) the project stays trusted", async (t) => {
	const calls: unknown[][] = [];
	t.mock.method(SettingsManager, "create", (...args: unknown[]) => {
		calls.push(args);
		return { getCompactionSettings: () => ({ keepRecentTokens: 20_000 }) } as never;
	});
	const f = load(t, { mode: "print" });
	await compactAtBoundary(f);
	assert.deepEqual(calls[0]?.[2], { projectTrusted: true });
});
