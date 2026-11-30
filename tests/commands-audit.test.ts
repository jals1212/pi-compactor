// Audit fixes S5a (pin size warning) and S6 (commands and status text), through the registered /compactor command.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { PIN_TYPE } from "../src/cycle.ts";
import { registerCompactor } from "../src/wire.ts";
import { fakePi } from "./helpers.ts";

async function setup(options: Parameters<typeof fakePi>[0] = {}) {
	const f = fakePi(options);
	const api = registerCompactor(f.pi, { agentDir: f.agentDir, stderr: (t) => void f.stderr.push(t) });
	await f.fire("session_start", { reason: "startup" });
	return { f, api };
}
const last = (f: { notes: [string, string | undefined][] }) => f.notes.at(-1)!;

test("S5a: pin warns when the pin exceeds pins.maxTokens but still stores it", async () => {
	const { f, api } = await setup();
	const text = "x".repeat(16_004); // 4001 tokens (chars/4) against the default 4000
	await f.command(`pin ${text}`);
	assert.deepEqual(f.appended, [[PIN_TYPE, { text }]]);
	const [note, level] = last(f);
	assert.equal(level, "warning");
	assert.ok(note.includes("~4001 tokens"), note);
	assert.ok(note.includes("pins.maxTokens is 4000"), note);
	assert.ok(note.includes("truncated"), note);
	assert.ok(!note.includes("xxxx"), "the long pin is not echoed");
	// The budget is the effective one.
	api.settings.store().update("project", "pins.maxTokens", 10);
	await f.command("pin this pin has well over ten tokens of text in it, yes it does");
	assert.equal(last(f)[1], "warning");
	assert.ok(last(f)[0].includes("pins.maxTokens is 10"), last(f)[0]);
});

test("S5a: a pin within pins.maxTokens is confirmed with no warning", async () => {
	const { f } = await setup();
	await f.command(`pin ${"x".repeat(16_000)}`); // exactly 4000 tokens
	assert.equal(last(f)[1], "info");
	assert.ok(last(f)[0].startsWith("Pinned: xxx"), last(f)[0].slice(0, 40));
});

test("S6a: on/off reports which layer wins when a model override beats the project file", async () => {
	const { f, api } = await setup();
	const store = api.settings.store();
	store.update("global", "enabled", true, "anthropic/opus");
	await f.command("off");
	// The project value is written, but the effective value did not change.
	assert.deepEqual(JSON.parse(readFileSync(store.paths.project, "utf8")), { enabled: false });
	assert.equal(api.settings.current().enabled, true);
	const [text, level] = last(f);
	assert.equal(level, "warning");
	assert.ok(text.includes("automatic compaction is still on"), text);
	assert.ok(text.includes("global model override"), text);
	assert.ok(text.includes("anthropic/opus"), text);
	assert.ok(text.includes(store.paths.global), text);
	assert.ok(!text.includes("automatic compaction off"), text);
});

test("S6a: a project model override is named as the winning layer", async () => {
	const { f, api } = await setup();
	const store = api.settings.store();
	store.update("project", "enabled", false, "anthropic/opus");
	await f.command("on");
	const [text, level] = last(f);
	assert.equal(level, "warning");
	assert.ok(text.includes("automatic compaction is still off"), text);
	assert.ok(text.includes("project model override"), text);
	assert.ok(text.includes(store.paths.project), text);
});

test("S6a: on/off without an override keeps the plain success message", async () => {
	const { f, api } = await setup();
	await f.command("off");
	assert.deepEqual(last(f), [`automatic compaction off (project: ${api.settings.store().paths.project})`, "info"]);
});

test("S6d: unpin is no longer a subcommand: not completed, not in the usage, rejected as unknown", async () => {
	const { f } = await setup();
	const command = f.commands.get("compactor");
	assert.ok(!command.getArgumentCompletions("").some((i: any) => i.value === "unpin"));
	assert.deepEqual(command.getArgumentCompletions("un"), []);
	assert.ok(!command.description.includes("unpin"), command.description);
	await f.command("unpin 1");
	const [text, level] = last(f);
	assert.equal(level, "error");
	assert.ok(text.startsWith('Unknown subcommand "unpin".'), text);
	assert.ok(!text.includes("/compactor unpin"), text);
	assert.deepEqual(f.appended, []);
});

test("S6e: plan with automatic compaction off does not claim it starts at the threshold", async () => {
	const { f, api } = await setup();
	api.settings.store().update("project", "enabled", false);
	await f.command("plan");
	const text = last(f)[0];
	assert.ok(text.includes("only /compactor now compacts"), text);
	assert.ok(!text.includes("starts when the context reaches"), text);
	assert.ok(!text.includes("forced at"), text);
	assert.ok(text.includes("strategy: hybrid"), text);
});

test("S6e: plan with automatic compaction on keeps the threshold line", async () => {
	const { f } = await setup();
	await f.command("plan");
	const text = last(f)[0];
	assert.ok(text.includes("starts when the context reaches 70%; forced at 90% or after 20000 tokens of growth"), text);
	assert.ok(!text.includes("only /compactor now compacts"), text);
});

test("S6e: now says the compaction is queued when the agent is busy", async () => {
	const { f, api } = await setup();
	api.settings.store().update("project", "preflight.enabled", false);
	f.ctx.isIdle = () => false;
	await f.command("now");
	assert.equal(f.compacts.length, 0);
	const [text, level] = last(f);
	assert.equal(level, "info");
	assert.ok(text.includes("queued"), text);
	assert.ok(text.includes("agent settles"), text);
	assert.ok(!/^compacting/.test(text), text);
});
