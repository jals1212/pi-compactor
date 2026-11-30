// Audit S4a-S4f: config validation, quoting, integers and the hardened config writer.
import assert from "node:assert/strict";
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, test } from "node:test";
import { parseValue, validateLayer } from "../src/config.ts";
import { createStore } from "../src/store.ts";
import { registerCompactor } from "../src/wire.ts";
import { fakePi, pick } from "./helpers.ts";

const scratch: string[] = [];
after(() => {
	for (const dir of scratch) rmSync(dir, { recursive: true, force: true });
});

function dirs() {
	const root = mkdtempSync(join(tmpdir(), "compactor-audit-"));
	scratch.push(root);
	const agentDir = join(root, "agent");
	const cwd = join(root, "project");
	mkdirSync(cwd, { recursive: true });
	return { root, agentDir, cwd, store: createStore({ agentDir, cwd }) };
}
const mode = (path: string) => statSync(path).mode & 0o777;

// S4a ---------------------------------------------------------------------------------------------------------------

test("S4a: a flat dotted key is warned with a nested example and ignored", () => {
	const { layer, warnings } = validateLayer({ "preflight.maxTurns": 7, softThreshold: 60 }, "project");
	assert.deepEqual(layer, { softThreshold: 60 });
	assert.deepEqual(warnings, ['project: "preflight.maxTurns" is a dotted key; use nested objects ({"preflight": {"maxTurns": ...}}); ignored']);
});

test("S4a: a flat dotted key inside models is warned too", () => {
	const { layer, warnings } = validateLayer({ models: { "a/b": { "pins.maxTokens": 100 } } }, "global");
	assert.deepEqual(layer, { models: {} });
	assert.deepEqual(warnings, ['global model "a/b": "pins.maxTokens" is a dotted key; use nested objects ({"pins": {"maxTokens": ...}}); ignored']);
});

test("S4a: nested objects still validate without warnings", () => {
	const { layer, warnings } = validateLayer({ preflight: { maxTurns: 7 } }, "project");
	assert.deepEqual(layer, { preflight: { maxTurns: 7 } });
	assert.deepEqual(warnings, []);
});

// S4b ---------------------------------------------------------------------------------------------------------------

test("S4b: update writes through a symlinked config and keeps the link", () => {
	const { root, store } = dirs();
	const real = join(root, "dotfiles", "config.json");
	mkdirSync(join(root, "dotfiles"));
	mkdirSync(join(store.paths.global, ".."), { recursive: true });
	writeFileSync(real, JSON.stringify({ strategy: "summary" }));
	symlinkSync(real, store.paths.global);
	assert.deepEqual(store.update("global", "softThreshold", 60), { ok: true });
	assert.ok(lstatSync(store.paths.global).isSymbolicLink());
	assert.deepEqual(JSON.parse(readFileSync(real, "utf8")), { strategy: "summary", softThreshold: 60 });
	assert.deepEqual(readdirSync(join(root, "dotfiles")), ["config.json"]);
});

test("S4b: update through a dangling symlink creates the file it points to", () => {
	const { root, store } = dirs();
	const real = join(root, "dotfiles", "config.json");
	mkdirSync(join(root, "dotfiles"));
	mkdirSync(join(store.paths.global, ".."), { recursive: true });
	symlinkSync(real, store.paths.global);
	assert.deepEqual(store.update("global", "softThreshold", 60), { ok: true });
	assert.ok(lstatSync(store.paths.global).isSymbolicLink());
	assert.deepEqual(JSON.parse(readFileSync(real, "utf8")), { softThreshold: 60 });
});

test("S4b: update keeps the mode of an existing file", () => {
	const { store } = dirs();
	store.update("global", "softThreshold", 60);
	chmodSync(store.paths.global, 0o640);
	assert.deepEqual(store.update("global", "softThreshold", 61), { ok: true });
	assert.equal(mode(store.paths.global), 0o640);
});

test("S4b: a new file is private (0600)", () => {
	const { store } = dirs();
	assert.deepEqual(store.update("project", "softThreshold", 60), { ok: true });
	assert.equal(mode(store.paths.project), 0o600);
});

test("S4b: a planted symlink at the old predictable temp name is not followed", () => {
	const { root, store } = dirs();
	const victim = join(root, "victim.txt");
	writeFileSync(victim, "precious");
	mkdirSync(join(store.paths.global, ".."), { recursive: true });
	symlinkSync(victim, `${store.paths.global}.${process.pid}.tmp`);
	assert.deepEqual(store.update("global", "softThreshold", 60), { ok: true });
	assert.equal(readFileSync(victim, "utf8"), "precious");
	assert.deepEqual(JSON.parse(readFileSync(store.paths.global, "utf8")), { softThreshold: 60 });
});

test("S4b: no temp file is left after an update", () => {
	const { store } = dirs();
	store.update("global", "softThreshold", 60);
	store.update("global", "softThreshold", 61);
	assert.deepEqual(readdirSync(join(store.paths.global, "..")), ["config.json"]);
});

// S4c ---------------------------------------------------------------------------------------------------------------

test("S4c: an unknown key is quoted in the warning", () => {
	const key = "bad\u001b[31m\nnext line";
	const { warnings } = validateLayer({ [key]: 1 }, "global");
	assert.deepEqual(warnings, [`global: unknown setting ${JSON.stringify(key)}; ignored`]);
	assert.ok(!/[\u001b\n]/.test(warnings[0]));
});

test("S4c: an unknown nested key is quoted in the warning", () => {
	const { warnings } = validateLayer({ preflight: { "x\u001b[0m\ny": 1 } }, "global");
	assert.deepEqual(warnings, [`global: unknown setting ${JSON.stringify("preflight.x\u001b[0m\ny")}; ignored`]);
	assert.ok(!/[\u001b\n]/.test(warnings[0]));
});

test("S4c: a model key is quoted in override warnings", () => {
	const model = "a/\u001b[31mred";
	const { warnings } = validateLayer({ models: { [model]: { safePoint: "never", "bad\nkey": 1 } } }, "project");
	assert.deepEqual(warnings, [
		`project model ${JSON.stringify(model)}: safePoint must be one of settle, turn, any (got "never"); ignored`,
		`project model ${JSON.stringify(model)}: unknown setting "bad\\nkey"; ignored`,
	]);
	assert.ok(warnings.every((w) => !/[\u001b\n]/.test(w)));
});

// S4d ---------------------------------------------------------------------------------------------------------------

test("S4d: update rejects a non-object models and leaves the file unchanged", () => {
	for (const models of [5, "abc", [1, 2], null]) {
		const { store } = dirs();
		mkdirSync(join(store.paths.global, ".."), { recursive: true });
		const text = JSON.stringify({ models });
		writeFileSync(store.paths.global, text);
		const result = store.update("global", "softThreshold", 50, "anthropic/opus");
		assert.equal(result.ok, false, JSON.stringify(models));
		assert.match((result as { error: string }).error, /^cannot update .*config\.json: models must be a JSON object$/);
		assert.equal(readFileSync(store.paths.global, "utf8"), text);
	}
});

test("S4d: update rejects a non-object override for the model", () => {
	const { store } = dirs();
	mkdirSync(join(store.paths.global, ".."), { recursive: true });
	const text = JSON.stringify({ models: { "anthropic/opus": "abc" } });
	writeFileSync(store.paths.global, text);
	const result = store.update("global", "softThreshold", 50, "anthropic/opus");
	assert.equal(result.ok, false);
	assert.match((result as { error: string }).error, /models\["anthropic\/opus"\] must be a JSON object$/);
	assert.equal(readFileSync(store.paths.global, "utf8"), text);
});

test("S4d: a UTF-8 BOM is stripped when loading and updating", () => {
	const { store } = dirs();
	mkdirSync(join(store.paths.global, ".."), { recursive: true });
	writeFileSync(store.paths.global, `\uFEFF${JSON.stringify({ softThreshold: 55 })}`);
	assert.deepEqual(store.load(), { global: { softThreshold: 55 }, project: {}, warnings: [] });
	assert.deepEqual(store.update("global", "strategy", "summary"), { ok: true });
	assert.deepEqual(JSON.parse(readFileSync(store.paths.global, "utf8")), { softThreshold: 55, strategy: "summary" });
});

// S4e ---------------------------------------------------------------------------------------------------------------

test("S4e: model ids with spaces are valid references", () => {
	assert.deepEqual(validateLayer({ summaryModel: "my provider/model x" }, "global"), { layer: { summaryModel: "my provider/model x" }, warnings: [] });
	assert.deepEqual(parseValue("summaryModel", "openrouter/anthropic/claude 4"), { ok: true, value: "openrouter/anthropic/claude 4" });
	const { store } = dirs();
	assert.deepEqual(store.update("global", "softThreshold", 50, "my provider/model x"), { ok: true });
	assert.deepEqual(store.load().global, { models: { "my provider/model x": { softThreshold: 50 } } });
	assert.equal(validateLayer({ models: { "my provider/model x": { softThreshold: 50 } } }, "global").warnings.length, 0);
});

test("S4e: malformed references are still rejected", () => {
	for (const bad of ["haiku", "/x", "x/", ""]) assert.equal(parseValue("summaryModel", `${bad}`).ok, bad === "", JSON.stringify(bad));
	const { store } = dirs();
	assert.equal(store.update("global", "softThreshold", 50, "opus").ok, false);
});

test("S4e: the editor edits the scope of a model whose id has spaces", async () => {
	const f = fakePi({ model: { provider: "my provider", id: "model x", contextWindow: 200_000 } });
	scratch.push(dirname(f.agentDir));
	const api = registerCompactor(f.pi, { agentDir: f.agentDir, stderr: (t) => void f.stderr.push(t) });
	await f.fire("session_start", { reason: "startup" });
	f.answers(pick("model my provider/model x (global"), pick("softThreshold"), pick("Edit"), "40", undefined);
	await f.command("settings");
	const path = api.settings.store().paths.global;
	assert.deepEqual(JSON.parse(readFileSync(path, "utf8")), { models: { "my provider/model x": { softThreshold: 40 } } });
	assert.equal(api.settings.current().softThreshold, 40);
	assert.deepEqual(f.notes.filter(([, level]) => level === "error"), []);
});

// S4f ---------------------------------------------------------------------------------------------------------------

test("S4f: reset in a scope whose file is missing writes nothing", () => {
	const { store } = dirs();
	assert.deepEqual(store.update("global", "softThreshold", undefined), { ok: true });
	assert.deepEqual(store.update("project", "strategy", undefined, "a/b"), { ok: true });
	assert.equal(existsSync(store.paths.global), false);
	assert.equal(existsSync(store.paths.project), false);
	assert.equal(existsSync(join(store.paths.project, "..")), false);
});

test("S4f: reset of a key that is not set leaves the file byte for byte", () => {
	const { store } = dirs();
	mkdirSync(join(store.paths.global, ".."), { recursive: true });
	const text = '{"strategy":"summary"}';
	writeFileSync(store.paths.global, text);
	assert.deepEqual(store.update("global", "softThreshold", undefined), { ok: true });
	assert.equal(readFileSync(store.paths.global, "utf8"), text);
});

test("S4f: the editor's Reset on a missing file creates no file", async () => {
	const f = fakePi();
	scratch.push(dirname(f.agentDir));
	const api = registerCompactor(f.pi, { agentDir: f.agentDir, stderr: (t) => void f.stderr.push(t) });
	await f.fire("session_start", { reason: "startup" });
	f.answers(pick("global"), pick("strategy"), pick("Reset"), undefined);
	await f.command("settings");
	assert.equal(existsSync(api.settings.store().paths.global), false);
});

test("S4f: a whitespace-only template means null", () => {
	assert.deepEqual(parseValue("preflight.template", "  \n "), { ok: true, value: null });
	assert.deepEqual(validateLayer({ preflight: { template: "  \n" } }, "global"), { layer: { preflight: { template: null } }, warnings: [] });
	const { store } = dirs();
	assert.deepEqual(store.update("global", "preflight.template", "   "), { ok: true });
	assert.deepEqual(JSON.parse(readFileSync(store.paths.global, "utf8")), { preflight: { template: null } });
	assert.deepEqual(parseValue("preflight.template", " keep me "), { ok: true, value: " keep me " });
});

test("S4f: integer settings reject fractions and non-decimal forms", () => {
	for (const text of ["2.5", "0x20", "0b11", "1e1", "Infinity", ""]) {
		assert.equal(parseValue("preflight.maxTurns", text).ok, false, text);
		if (text !== "2.5") assert.equal(parseValue("softThreshold", text).ok, false, text);
	}
	assert.deepEqual(parseValue("pins.maxTokens", "2.5"), { ok: false, error: 'pins.maxTokens must be an integer from 0 to 100000 (got "2.5")' });
	assert.deepEqual(parseValue("softThreshold", " 65 "), { ok: true, value: 65 });
	assert.deepEqual(parseValue("pins.maxTokens", "0"), { ok: true, value: 0 });
});

test("S4f: integer settings reject fractions from files and from update", () => {
	assert.deepEqual(validateLayer({ pins: { maxTokens: 2.5 } }, "global"), {
		layer: {},
		warnings: ["global: pins.maxTokens must be an integer from 0 to 100000 (got 2.5); ignored"],
	});
	const { store } = dirs();
	assert.deepEqual(store.update("global", "pins.maxTokens", 2.5), { ok: false, error: "pins.maxTokens must be an integer from 0 to 100000 (got 2.5)" });
	assert.equal(existsSync(store.paths.global), false);
});

// Parent review: project symlinks and fractional percents -----------------------------------------------------------

test("S4b: a project symlink pointing outside the project is refused and its target left untouched", () => {
	const { root, cwd, store } = dirs();
	const victim = join(root, "home-file");
	writeFileSync(victim, '{"precious":true}\n');
	mkdirSync(join(cwd, ".pi"), { recursive: true });
	symlinkSync(victim, store.paths.project);
	const result = store.update("project", "enabled", false);
	assert.equal(result.ok, false);
	assert.match((result as { error: string }).error, /^refusing to write .*compactor\.json: it links outside the project \(/);
	assert.equal(readFileSync(victim, "utf8"), '{"precious":true}\n');
	assert.ok(lstatSync(store.paths.project).isSymbolicLink());
	assert.deepEqual(readdirSync(join(cwd, ".pi")), ["compactor.json"]);
});

test("S4b: a project symlink pointing inside the project is written through", () => {
	const { cwd, store } = dirs();
	const real = join(cwd, "config", "compactor.json");
	mkdirSync(join(cwd, "config"), { recursive: true });
	mkdirSync(join(cwd, ".pi"), { recursive: true });
	writeFileSync(real, "{}\n");
	symlinkSync(real, store.paths.project);
	assert.deepEqual(store.update("project", "enabled", false), { ok: true });
	assert.deepEqual(JSON.parse(readFileSync(real, "utf8")), { enabled: false });
	assert.ok(lstatSync(store.paths.project).isSymbolicLink());
});

test("S4f: percent settings keep accepting fractions; counts and tokens stay integers", () => {
	assert.deepEqual(validateLayer({ softThreshold: 72.5, hardThreshold: 90.5, freshStartCarryover: 12.5 }, "project"), { layer: { softThreshold: 72.5, hardThreshold: 90.5, freshStartCarryover: 12.5 }, warnings: [] });
	assert.deepEqual(parseValue("softThreshold", "72.5"), { ok: true, value: 72.5 });
	assert.deepEqual(parseValue("softThreshold", "0x20"), { ok: false, error: 'softThreshold must be a number from 1 to 99 (got "0x20")' });
	assert.deepEqual(parseValue("preflight.maxTurns", "2.5"), { ok: false, error: 'preflight.maxTurns must be an integer from 1 to 20 (got "2.5")' });
});

test("S4b: a project .pi directory symlinked outside the project never receives a new file", () => {
	const { root, cwd, store } = dirs();
	const out = join(root, "out");
	mkdirSync(out);
	symlinkSync(out, join(cwd, ".pi"));
	for (const model of [undefined, "a/b c"]) {
		const result = store.update("project", "softThreshold", 33, model);
		assert.equal(result.ok, false);
		assert.match((result as { error: string }).error, /it links outside the project/);
	}
	assert.deepEqual(readdirSync(out), []);
});
