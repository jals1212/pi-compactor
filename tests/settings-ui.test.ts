import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { test } from "node:test";
import { FIELDS, getPath, parseValue } from "../src/config.ts";
import { runSettingsEditor, type TuiLib } from "../src/settings-ui.ts";
import { registerCompactor } from "../src/wire.ts";
import { fakePi, pick, type FakePi } from "./helpers.ts";

async function setup(options: Parameters<typeof fakePi>[0] = {}) {
	const f = fakePi(options);
	const api = registerCompactor(f.pi, { agentDir: f.agentDir, stderr: (t) => void f.stderr.push(t) });
	await f.fire("session_start", { reason: "startup" });
	return { f, api };
}
const file = (path: string) => JSON.parse(readFileSync(path, "utf8"));

test("the scope choice offers global, project and the current model in both files", async () => {
	const { f } = await setup();
	f.answers(undefined);
	await f.command("settings");
	assert.equal(f.dialogs.length, 1);
	assert.equal(f.dialogs[0].kind, "select");
	assert.deepEqual(f.dialogs[0].options, ["global", "project", "model anthropic/opus (global file)", "model anthropic/opus (project file)"]);
	assert.deepEqual(f.appended, []);
});

test("without a current model only global and project are offered", async () => {
	const { f } = await setup({ model: undefined });
	f.answers(undefined);
	await f.command("settings");
	assert.deepEqual(f.dialogs[0].options, ["global", "project"]);
});

test("the list shows every setting in order with its effective and own value", async () => {
	const { f, api } = await setup();
	api.settings.store().update("global", "softThreshold", 50);
	api.settings.store().update("project", "softThreshold", 60);
	f.answers(pick("project"), undefined);
	await f.command("settings");
	const list = f.dialogs[1];
	assert.ok(list.title.includes("scope: project"), list.title);
	const rows = list.options!.slice(0, FIELDS.length);
	FIELDS.forEach((field, i) => assert.ok(rows[i].startsWith(`${field.key} = `), `${i}: ${rows[i]}`));
	assert.ok(rows.find((r) => r.startsWith("softThreshold"))!.startsWith("softThreshold = 60 · project: 60"), JSON.stringify(rows));
	assert.ok(rows.find((r) => r.startsWith("strategy"))!.startsWith("strategy = hybrid · project: inherit"));
	assert.ok(rows.find((r) => r.startsWith("preflight.template"))!.includes("built-in"));
	assert.ok(list.options!.slice(FIELDS.length).length >= 2, "has done and change-scope entries");
});

test("a number is edited in the chosen scope and applies at once", async () => {
	const { f, api } = await setup();
	const path = api.settings.store().paths.project;
	f.answers(pick("project"), pick("softThreshold"), pick("Edit"), "60", undefined);
	await f.command("settings");
	assert.deepEqual(file(path), { softThreshold: 60 });
	assert.equal(api.settings.current().softThreshold, 60);
	assert.equal(existsSync(api.settings.store().paths.global), false);
	assert.deepEqual(f.notes.at(-1), [`saved softThreshold = 60 (project: ${path})`, "info"]);
	// the list opened again afterwards shows the new value
	assert.ok(f.dialogs.at(-1)!.options!.some((o) => o.startsWith("softThreshold = 60 · project: 60")));
});

test("invalid input shows the validation error, asks again and writes nothing", async () => {
	const { f, api } = await setup();
	const path = api.settings.store().paths.project;
	f.answers(pick("project"), pick("softThreshold"), pick("Edit"), "abc", "150", undefined, undefined);
	await f.command("settings");
	const errors = f.notes.filter(([, t]) => t === "error").map(([m]) => m);
	assert.deepEqual(errors, [parseValue("softThreshold", "abc"), parseValue("softThreshold", "150")].map((r) => (r as { error: string }).error));
	assert.equal(errors[1], "softThreshold must be a number from 1 to 99 (got 150)");
	assert.equal(f.dialogs.filter((d) => d.kind === "input").length, 3, "asked again after each error");
	assert.equal(existsSync(path), false);
});

test("an enum is chosen from its values and a boolean from true/false", async () => {
	const { f, api } = await setup();
	f.answers(pick("global"), pick("strategy"), pick("handoff-only"), pick("enabled"), pick("false"), undefined);
	await f.command("settings");
	const enumDialog = f.dialogs.find((d) => d.kind === "select" && d.options!.includes("hybrid"))!;
	assert.deepEqual(enumDialog.options, ["summary", "hybrid", "handoff-only", "Reset (inherit)", "Cancel"]);
	const boolDialog = f.dialogs.find((d) => d.kind === "select" && d.options!.includes("true"))!;
	assert.deepEqual(boolDialog.options, ["true", "false", "Reset (inherit)", "Cancel"]);
	assert.deepEqual(file(api.settings.store().paths.global), { strategy: "handoff-only", enabled: false });
});

test("reset removes the setting from that scope only", async () => {
	const { f, api } = await setup();
	const s = api.settings.store();
	s.update("global", "strategy", "summary");
	s.update("project", "strategy", "handoff-only");
	f.answers(pick("project"), pick("strategy"), pick("Reset"), undefined);
	await f.command("settings");
	assert.deepEqual(file(s.paths.project), {});
	assert.deepEqual(file(s.paths.global), { strategy: "summary" });
	assert.equal(api.settings.current().strategy, "summary");
	assert.match(f.notes.at(-1)![0], /reset strategy \(project: /);
});

test("cancelling an edit leaves the value alone", async () => {
	const { f, api } = await setup();
	f.answers(pick("project"), pick("strategy"), pick("Cancel"), undefined);
	await f.command("settings");
	assert.equal(existsSync(api.settings.store().paths.project), false);
});

test("model scope edits models[provider/modelId] of the file chosen", async () => {
	const { f, api } = await setup();
	const s = api.settings.store();
	f.answers(pick("model anthropic/opus (project"), pick("softThreshold"), pick("Edit"), "40", undefined);
	await f.command("settings");
	assert.deepEqual(file(s.paths.project), { models: { "anthropic/opus": { softThreshold: 40 } } });
	assert.equal(api.settings.current().softThreshold, 40);
	await f.fire("model_select", { model: { provider: "openai", id: "gpt" } });
	assert.equal(api.settings.current().softThreshold, 70);
	assert.ok(f.dialogs[1].title.includes("scope: model anthropic/opus (project file)"), f.dialogs[1].title);
});

test("the template is edited in a multi-line editor and empty means built-in", async () => {
	const { f, api } = await setup();
	const s = api.settings.store();
	f.answers(pick("project"), pick("preflight.template"), pick("Edit"), "Write a handoff.\nBe brief.", pick("preflight.template"), pick("Edit"), "", undefined);
	await f.command("settings");
	const editors = f.dialogs.filter((d) => d.kind === "editor");
	assert.equal(editors.length, 2);
	assert.equal(editors[0].initial ?? "", "");
	assert.equal(editors[1].initial, "Write a handoff.\nBe brief.");
	assert.deepEqual(file(s.paths.project), { preflight: { template: null } });
	assert.equal(api.settings.current().preflight.template, null);
});

test("the summary model accepts provider/modelId or empty and rejects the rest", async () => {
	const { f, api } = await setup();
	const s = api.settings.store();
	f.answers(pick("project"), pick("summaryModel"), pick("Edit"), "gpt", "openai/gpt", pick("summaryModel"), pick("Edit"), "", undefined);
	await f.command("settings");
	assert.equal(f.notes.filter(([, t]) => t === "error").length, 1);
	assert.deepEqual(file(s.paths.project), { summaryModel: null });
});

test("inconsistent thresholds are saved and the adjustment is reported", async () => {
	const { f, api } = await setup();
	f.answers(pick("global"), pick("softThreshold"), pick("Edit"), "95", undefined);
	await f.command("settings");
	assert.equal(api.settings.current().softThreshold, 85);
	assert.ok(f.notes.some(([m, t]) => t === "warning" && m.includes("softThreshold 95 is not below hardThreshold 90; using 85")));
});

test("every setting can be edited from the TUI", async () => {
	for (const field of FIELDS) {
		const { f, api } = await setup();
		const kind = field.kind;
		const text = { number: kind.type === "number" ? String(kind.min) : "", boolean: "false", enum: kind.type === "enum" ? kind.values.at(-1)! : "", model: "a/b", text: "hello" }[kind.type];
		const edit = kind.type === "boolean" || kind.type === "enum" ? [pick(text)] : [pick("Edit"), text];
		f.answers(pick("project"), pick(`${field.key} =`), ...edit, undefined);
		await f.command("settings");
		const stored = getPath(api.settings.store().load().project, field.key);
		const expected = parseValue(field.key, text);
		assert.ok(expected.ok, field.key);
		assert.deepEqual(stored, expected.value, field.key);
	}
});

// ---- the settings list (menu standard): Space previews, Enter saves ----

const ENTER = "\r", SPACE = " ", UP = "\x1b[A", DOWN = "\x1b[B", ESC = "\x1b";
const STANDARD_HINT_TEXT = "↑↓ move · space change · enter save or open · esc cancel";

/** Mimics pi-tui's SettingsList: Enter and Space both activate (a values item cycles and reports at once, a submenu item opens), up/down wrap, Esc cancels. */
class FakeSettingsList {
	capturesViewportInput = true;
	selectedIndex = 0;
	sub: any = null;
	items: any[];
	onChange: (id: string, v: string) => void;
	onCancel: () => void;
	constructor(items: any[], _max: number, _theme: unknown, onChange: (id: string, v: string) => void, onCancel: () => void) {
		this.items = items;
		this.onChange = onChange;
		this.onCancel = onCancel;
	}
	selectItem(id: string) {
		const i = this.items.findIndex((item) => item.id === id);
		if (i >= 0) this.selectedIndex = i;
	}
	render(width: number) {
		if (this.sub) return this.sub.render(width);
		const item = this.items[this.selectedIndex];
		return [...this.items.map((i, n) => `${n === this.selectedIndex ? ">" : " "} ${i.label}  ${i.currentValue}`), "", `  ${item.description ?? ""}`, "  enter/space to change · escape to cancel"];
	}
	invalidate() {}
	handleInput(d: string) {
		if (this.sub) return this.sub.handleInput(d);
		const n = this.items.length;
		if (d === UP) this.selectedIndex = (this.selectedIndex + n - 1) % n;
		else if (d === DOWN) this.selectedIndex = (this.selectedIndex + 1) % n;
		else if (d === ENTER || d === SPACE) this.activate();
		else if (d === ESC) this.onCancel();
	}
	handleMouse() {
		return undefined;
	}
	activate() {
		const item = this.items[this.selectedIndex];
		if (item.submenu) {
			this.sub = item.submenu(item.currentValue, (v?: string) => {
				if (v !== undefined) {
					item.currentValue = v;
					this.onChange(item.id, v);
				}
				this.sub = null;
			});
		} else if (item.values?.length) {
			const next = item.values[(item.values.indexOf(item.currentValue) + 1) % item.values.length];
			item.currentValue = next;
			this.onChange(item.id, next);
		}
	}
}

const fakeLib = (): TuiLib => ({
	SettingsList: FakeSettingsList as any,
	getSettingsListTheme: () => ({ hint: (t: string) => t }),
	truncateToWidth: (t) => t,
	matchesKey: (data, key) => key === "enter" && data === ENTER,
});

/**
 * Gives the fake context a `ui.custom` that mounts the component, feeds it one key script per call (then Esc, if it is still open)
 * and records the render after the mount and after each key. `useReal` keeps the host's real pi-tui for `/compactor settings`.
 * Returns the frames of every list screen opened.
 */
function withCustom(f: FakePi, ...scripts: string[][]): string[][][] {
	const screens: string[][][] = [];
	(f.ctx.ui as any).custom = (factory: any) =>
		new Promise((resolve) => {
			let closed = false;
			const comp = factory({ requestRender() {} }, { fg: (_c: string, t: string) => t, bold: (t: string) => t }, {}, (r: unknown) => {
				closed = true;
				resolve(r);
			});
			const frames = [comp.render(80)];
			screens.push(frames);
			for (const key of scripts.shift() ?? []) {
				if (closed) break;
				comp.handleInput(key);
				frames.push(comp.render(80));
			}
			if (!closed) comp.handleInput(ESC);
			if (!closed) throw new Error("the list did not close on Esc");
		});
	return screens;
}

const downTo = (name: string) => Array<string>(FIELDS.findIndex((field) => field.key === name)).fill(DOWN);
const rowIn = (frame: string[], label: string) => frame.find((l) => l.slice(2).startsWith(`${label} `))!;
const selectedRow = (frame: string[]) => frame.find((l) => l.startsWith(">"))!;
const run = (f: FakePi, api: Awaited<ReturnType<typeof setup>>["api"], over: Partial<Parameters<typeof runSettingsEditor>[1]> = {}) =>
	runSettingsEditor(f.ctx as any, { store: api.settings.store, current: api.settings.current, model: "anthropic/opus", say: (t, l) => f.ctx.ui.notify(t, l ?? "info"), loadLib: async () => fakeLib(), ...over });
const savedNotes = (f: FakePi) => f.notes.filter(([m]) => m.startsWith("saved ") || m.startsWith("reset "));

test("the list shows one row per setting plus Change scope…, after the scope choice", async () => {
	const { f, api } = await setup();
	api.settings.store().update("global", "softThreshold", 50);
	api.settings.store().update("project", "softThreshold", 60);
	const screens = withCustom(f, []);
	f.answers(pick("project"));
	await run(f, api);
	assert.equal(f.dialogs.length, 1, "only the scope choice is a dialog");
	assert.equal(f.dialogs[0].kind, "select");
	const frame = screens[0][0];
	assert.ok(frame[0].includes("Compactor settings") && frame[0].includes("project"), frame[0]);
	const rows = frame.slice(2, 2 + FIELDS.length + 1);
	assert.equal(rows.length, FIELDS.length + 1);
	FIELDS.forEach((field, i) => assert.ok(rows[i].slice(2).startsWith(`${field.key} `), rows[i]));
	assert.ok(rows.at(-1)!.includes("Change scope…"));
	assert.ok(rowIn(frame, "softThreshold").endsWith("60"), rowIn(frame, "softThreshold"));
	assert.ok(rowIn(frame, "strategy").endsWith("inherit"));
	assert.ok(rowIn(frame, "enabled").endsWith("inherit"));
	assert.ok(frame.some((l) => l.includes(STANDARD_HINT_TEXT)), "the standard's hint replaces the list's");
	assert.ok(!frame.some((l) => l.includes("enter/space to change")));
});

test("a row's description gives the effective value, the scope's own value and the accepted values", async () => {
	const { f, api } = await setup();
	api.settings.store().update("global", "softThreshold", 50);
	api.settings.store().update("project", "softThreshold", 60);
	const screens = withCustom(f, [...downTo("softThreshold")]);
	f.answers(pick("project"));
	await run(f, api);
	const desc = screens[0].at(-1)!.find((l) => l.includes("Context % that starts preflight"))!;
	assert.ok(desc.includes("Effective: 60") && desc.includes("project: 60") && desc.includes("a number from 1 to 99"), desc);
});

test("Space on a setting previews the next value and writes nothing", async () => {
	const { f, api } = await setup();
	const screens = withCustom(f, [...downTo("strategy"), SPACE]);
	f.answers(pick("global"));
	await run(f, api);
	const frames = screens[0];
	assert.ok(selectedRow(frames.at(-1)!).endsWith("summary (Enter to save)"), selectedRow(frames.at(-1)!));
	assert.equal(existsSync(api.settings.store().paths.global), false);
	assert.deepEqual(savedNotes(f), []);
	assert.equal(api.settings.current().strategy, "hybrid");
});

test("Enter saves the value shown once, with today's message, and the row loses its mark", async () => {
	const { f, api } = await setup();
	const path = api.settings.store().paths.global;
	const screens = withCustom(f, [...downTo("strategy"), SPACE, ENTER, ENTER]);
	f.answers(pick("global"));
	await run(f, api);
	assert.deepEqual(file(path), { strategy: "summary" });
	assert.deepEqual(savedNotes(f), [[`saved strategy = summary (global: ${path})`, "info"]]);
	const last = screens[0].at(-1)!;
	assert.ok(selectedRow(last).endsWith("summary"), selectedRow(last));
	assert.ok(!selectedRow(last).includes("Enter to save"));
	assert.equal(api.settings.current().strategy, "summary");
});

test("Enter with nothing previewed does not cycle or write", async () => {
	const { f, api } = await setup();
	const screens = withCustom(f, [...downTo("strategy"), ENTER]);
	f.answers(pick("global"));
	await run(f, api);
	assert.ok(selectedRow(screens[0].at(-1)!).endsWith("inherit"));
	assert.equal(existsSync(api.settings.store().paths.global), false);
	assert.deepEqual(savedNotes(f), []);
});

test("a boolean cycles inherit, true, false", async () => {
	const { f, api } = await setup();
	const screens = withCustom(f, [SPACE, SPACE, ENTER]);
	f.answers(pick("global"));
	await run(f, api);
	assert.ok(selectedRow(screens[0][1]).endsWith("true (Enter to save)"), selectedRow(screens[0][1]));
	assert.ok(selectedRow(screens[0][2]).endsWith("false (Enter to save)"));
	assert.deepEqual(file(api.settings.store().paths.global), { enabled: false });
});

test("choosing inherit and pressing Enter resets the setting in that scope only", async () => {
	const { f, api } = await setup();
	const s = api.settings.store();
	s.update("global", "strategy", "summary");
	s.update("project", "strategy", "handoff-only");
	// project's own value is the last choice: Space wraps to inherit
	const screens = withCustom(f, [...downTo("strategy"), SPACE, ENTER]);
	f.answers(pick("project"));
	await run(f, api);
	assert.ok(selectedRow(screens[0].at(-1)!).endsWith("inherit"));
	assert.deepEqual(file(s.paths.project), {});
	assert.deepEqual(file(s.paths.global), { strategy: "summary" });
	assert.equal(api.settings.current().strategy, "summary");
	assert.deepEqual(savedNotes(f), [[`reset strategy (project: ${s.paths.project})`, "info"]]);
});

test("moving to another row discards the preview", async () => {
	const { f, api } = await setup();
	const screens = withCustom(f, [...downTo("strategy"), SPACE, DOWN, UP, ENTER]);
	f.answers(pick("global"));
	await run(f, api);
	const last = screens[0].at(-1)!;
	assert.ok(rowIn(last, "strategy").endsWith("inherit"), rowIn(last, "strategy"));
	assert.equal(existsSync(api.settings.store().paths.global), false);
	assert.deepEqual(savedNotes(f), []);
});

test("Esc discards the preview, writes nothing and closes the editor", async () => {
	const { f, api } = await setup();
	const screens = withCustom(f, [...downTo("strategy"), SPACE, ESC]);
	f.answers(pick("global"));
	await run(f, api);
	assert.equal(screens.length, 1);
	assert.equal(f.dialogs.length, 1, "no further dialog after Esc");
	assert.equal(existsSync(api.settings.store().paths.global), false);
	assert.deepEqual(savedNotes(f), []);
});

test("Enter on a number opens today's dialogs for it, then the list again with the new value", async () => {
	const { f, api } = await setup();
	const path = api.settings.store().paths.project;
	const screens = withCustom(f, [...downTo("softThreshold"), ENTER], []);
	f.answers(pick("project"), pick("Edit"), "abc", "60");
	await run(f, api);
	assert.deepEqual(f.dialogs.map((d) => d.kind), ["select", "select", "input", "input"]);
	assert.ok(f.dialogs[1].title.startsWith("softThreshold: ") && f.dialogs[1].title.includes("a number from 1 to 99"), f.dialogs[1].title);
	assert.deepEqual(f.dialogs[1].options, ["Edit value", "Reset (inherit)", "Cancel"]);
	assert.equal(f.notes.filter(([, t]) => t === "error").length, 1);
	assert.deepEqual(file(path), { softThreshold: 60 });
	assert.deepEqual(savedNotes(f), [[`saved softThreshold = 60 (project: ${path})`, "info"]]);
	assert.equal(screens.length, 2, "the list opened again");
	const again = screens[1][0];
	assert.ok(selectedRow(again).startsWith("> softThreshold") && selectedRow(again).endsWith("60"), selectedRow(again));
});

test("the template opens the multi-line editor from the list; Cancel and Reset (inherit) keep working", async () => {
	const { f, api } = await setup();
	const s = api.settings.store();
	s.update("project", "preflight.template", "old");
	withCustom(f, [...downTo("preflight.template"), ENTER], [ENTER], [ENTER]);
	f.answers(pick("project"), pick("Edit"), "new text", pick("Cancel"), pick("Reset"));
	await run(f, api);
	assert.equal(f.dialogs.filter((d) => d.kind === "editor").length, 1);
	assert.equal(f.dialogs.find((d) => d.kind === "editor")!.initial, "old");
	assert.deepEqual(file(s.paths.project), {});
	assert.deepEqual(savedNotes(f).map(([m]) => m.split(" (")[0]), ["saved preflight.template = new text", "reset preflight.template"]);
});

test("Change scope… goes back to the scope choice", async () => {
	const { f, api } = await setup();
	const screens = withCustom(f, [UP, ENTER]);
	f.answers(pick("global"), undefined);
	await run(f, api);
	assert.equal(screens.length, 1);
	assert.deepEqual(f.dialogs.map((d) => d.kind), ["select", "select"]);
	assert.equal(f.dialogs[1].title, "Compactor settings: scope");
});

test("an untrusted project scope is refused with the same error and no list opens for it", async () => {
	const { f, api } = await setup({ trusted: false });
	const screens = withCustom(f);
	f.answers(pick("project"), undefined);
	await run(f, api);
	assert.equal(screens.length, 0);
	assert.deepEqual(f.notes.at(-1), [`${api.settings.store().paths.project}: project not trusted; project settings cannot be changed (use the global scope or trust this project in Pi)`, "error"]);
	assert.equal(f.dialogs.length, 2, "the scope choice is asked again");
});

test("after a save the row descriptions show the new effective value", async () => {
	const { f, api } = await setup();
	const screens = withCustom(f, [...downTo("strategy"), SPACE, ENTER]);
	f.answers(pick("global"));
	await run(f, api);
	assert.ok(screens[0][3].find((l) => l.includes("What survives compaction"))!.includes("Effective: hybrid"));
	const desc = screens[0].at(-1)!.find((l) => l.includes("What survives compaction"))!;
	assert.ok(desc.includes("Effective: summary") && desc.includes("global: summary"), desc);
});

test("a save the store refuses reports the error and shows the stored value again", async () => {
	const { f, api } = await setup();
	const real = api.settings.store();
	const store = new Proxy(real, { get: (t, k) => (k === "update" ? () => ({ ok: false, error: "disk full" }) : (t as any)[k]) });
	const screens = withCustom(f, [...downTo("strategy"), SPACE, ENTER], []);
	f.answers(pick("global"));
	await run(f, api, { store: () => store });
	assert.deepEqual(f.notes.at(-1), ["disk full", "error"]);
	assert.equal(screens.length, 2);
	assert.ok(selectedRow(screens[1][0]).startsWith("> strategy") && selectedRow(screens[1][0]).endsWith("inherit"), selectedRow(screens[1][0]));
});

test("model scope: the list edits models[provider/modelId] of the file chosen", async () => {
	const { f, api } = await setup();
	const screens = withCustom(f, [...downTo("strategy"), SPACE, SPACE, ENTER]);
	f.answers(pick("model anthropic/opus (project"));
	await run(f, api);
	assert.deepEqual(file(api.settings.store().paths.project), { models: { "anthropic/opus": { strategy: "hybrid" } } });
	assert.ok(screens[0][0][0].includes("model anthropic/opus (project file)"), screens[0][0][0]);
});

test("without ui.custom, in rpc mode, or when pi-tui cannot load, the dialog editor is used", async () => {
	for (const how of ["no-custom", "rpc", "loader"] as const) {
		const { f, api } = await setup({ mode: how === "rpc" ? "rpc" : "tui" });
		let opened = 0;
		if (how !== "no-custom") (f.ctx.ui as any).custom = async () => void opened++;
		f.answers(pick("global"), pick("strategy"), pick("handoff-only"), undefined);
		await run(f, api, how === "loader" ? { loadLib: async () => Promise.reject(new Error("no pi-tui")) } : {});
		assert.equal(opened, 0, how);
		assert.deepEqual(file(api.settings.store().paths.global), { strategy: "handoff-only" }, how);
		assert.ok(f.dialogs[1].options!.some((o) => o.startsWith("strategy = ")), how);
		if (how === "loader") assert.ok(f.notes.some(([m, t]) => t === "warning" && m.includes("no pi-tui")), JSON.stringify(f.notes));
	}
});

test("through /compactor settings with the host's real pi-tui SettingsList: Space previews and Enter saves", async () => {
	const { initTheme } = await import("@earendil-works/pi-coding-agent");
	initTheme(); // Pi does this at startup; the list's theme needs it
	const plain = (line: string) => line.replace(/\x1b\[[0-9;]*m/g, "");
	const strategyRow = (frame: string[]) => frame.map(plain).find((l) => l.includes("strategy "))!;
	const { f, api } = await setup();
	const screens = withCustom(f, [...downTo("strategy"), SPACE]);
	f.answers(pick("global"));
	await f.command("settings");
	assert.equal(screens.length, 1);
	assert.ok(strategyRow(screens[0].at(-1)!).includes("summary (Enter to save)"), strategyRow(screens[0].at(-1)!));
	assert.ok(screens[0].at(-1)!.map(plain).some((l) => l.includes("enter save or open")), "the standard's hint");
	assert.equal(existsSync(api.settings.store().paths.global), false);
	const saved = withCustom(f, [...downTo("strategy"), SPACE, ENTER]);
	f.answers(pick("global"));
	await f.command("settings");
	assert.equal(saved.length, 1);
	assert.deepEqual(file(api.settings.store().paths.global), { strategy: "summary" });
	assert.ok(strategyRow(saved[0].at(-1)!).endsWith("summary"), strategyRow(saved[0].at(-1)!));
});
