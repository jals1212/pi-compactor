// TUI settings editor (`/compactor settings`): pick a scope (global, project, or the current model in either file),
// then view and edit every setting. In the interactive TUI the settings are one pi-tui `SettingsList` that follows the menu
// standard (src/menu-standard.ts: Space previews, Enter saves); free-text settings open Pi's dialogs (input, editor) with Enter.
// Without a usable list (no `ui.custom`, not the TUI, pi-tui failing to load) every setting is edited with dialogs only.
// Files are storage only; every write goes through the store, which validates, and every typed value through `parseValue`,
// whose error is shown as feedback. The pi-tui pieces are loaded lazily (`loadTuiLib`), never at module load.
import type { ExtensionUIContext } from "@earendil-works/pi-coding-agent";
import { describeKind, FIELDS, getPath, parseValue, type CompactorConfig, type Field } from "./config.ts";
import { createStandardMenu, type StandardItem } from "./menu-standard.ts";
import type { Scope, Store } from "./store.ts";

/** The pi-tui / pi-coding-agent pieces the list needs. */
export interface TuiLib {
	SettingsList: new (items: any[], maxVisible: number, theme: unknown, onChange: (id: string, value: string) => void, onCancel: () => void) => {
		capturesViewportInput?: boolean;
		render(width: number): readonly string[];
		invalidate(): void;
		handleInput?(data: string): void;
		handleMouse?(event: unknown): unknown;
	};
	getSettingsListTheme(): unknown;
	truncateToWidth?(text: string, width: number, ellipsis?: string): string;
	/** pi-tui's key matcher (`matchesKey("\r", "enter")`): tells Enter (save) from Space (preview). Missing: raw "\r" / "\n" is Enter. */
	matchesKey?(data: string, keyId: string): boolean;
}

/** Loads the TUI pieces from the host Pi; a failure means "no list" (the caller falls back to dialogs). */
export async function loadTuiLib(): Promise<TuiLib> {
	const [tui, pi] = await Promise.all([import("@earendil-works/pi-tui"), import("@earendil-works/pi-coding-agent")]);
	return { SettingsList: tui.SettingsList as any, truncateToWidth: tui.truncateToWidth as any, getSettingsListTheme: pi.getSettingsListTheme as any, matchesKey: tui.matchesKey as any };
}

export interface SettingsDeps {
	store(): Store;
	/** Resolved config for the session model; also reports settings warnings. */
	current(): CompactorConfig;
	/** `provider/modelId` of the current model, when known. */
	model: string | undefined;
	say(text: string, level?: "info" | "warning" | "error"): void;
	/** Defaults to `loadTuiLib`. */
	loadLib?: () => Promise<TuiLib>;
}

export type SettingsCtx = {
	ui: Pick<ExtensionUIContext, "select" | "input" | "editor"> & Partial<Pick<ExtensionUIContext, "custom">>;
	hasUI?: boolean;
	mode?: string;
};

/** The list needs the interactive terminal UI: not print/JSON/RPC mode and a `custom()` that can show a component. */
export function canOpenList(ctx: SettingsCtx): boolean {
	return typeof ctx.ui.custom === "function" && ctx.hasUI !== false && (ctx.mode === undefined || ctx.mode === "tui");
}

interface ScopeChoice {
	label: string;
	/** Short name used in rows and messages. */
	name: string;
	scope: Scope;
	model?: string;
}

const RESET = "Reset (inherit)";
const CANCEL = "Cancel";
const EDIT = "Edit value";
const CHANGE_SCOPE = "Change scope…";
const DONE = "Done";
const INHERIT = "inherit";
const SCOPE_ID = "\u0000change-scope";

/** What closing a list screen asks for next. */
type Outcome = { kind: "done" } | { kind: "scope" } | { kind: "field"; field: Field } | { kind: "reload"; select?: string };

const EMPTY: Record<string, string> = { "preflight.template": "built-in", summaryModel: "session model" };

function show(key: string, value: unknown): string {
	if (value === null || value === undefined) return EMPTY[key] ?? "empty";
	const text = typeof value === "string" ? value.replace(/\s+/g, " ").trim() : String(value);
	return text.length > 30 ? `${text.slice(0, 29)}…` : text;
}

const scopeChoices = (model: string | undefined): ScopeChoice[] => [
	{ label: "global", name: "global", scope: "global" },
	{ label: "project", name: "project", scope: "project" },
	...(model
		? [
				{ label: `model ${model} (global file)`, name: "model", scope: "global" as const, model },
				{ label: `model ${model} (project file)`, name: "model", scope: "project" as const, model },
			]
		: []),
];

const reason = (error: unknown) => (error instanceof Error ? error.message : String(error));

export async function runSettingsEditor(ctx: SettingsCtx, deps: SettingsDeps): Promise<void> {
	const { ui } = ctx;
	const choices = scopeChoices(deps.model);

	const ownValue = (choice: ScopeChoice, key: string): unknown => {
		const layer = deps.store().load()[choice.scope];
		return getPath(choice.model ? layer.models?.[choice.model] : layer, key);
	};
	const where = (choice: ScopeChoice) => (`${choice.model ? `model ${choice.model}, ` : ""}${choice.scope}: ${deps.store().paths[choice.scope]}`);

	/** Writes (or, with `undefined`, resets) one setting through the store; reports it and returns whether it was written. */
	const save = (choice: ScopeChoice, field: Field, value: unknown | undefined): boolean => {
		const result = deps.store().update(choice.scope, field.key, value, choice.model);
		if (!result.ok) {
			deps.say(result.error, "error");
			return false;
		}
		deps.current();
		deps.say(value === undefined ? `reset ${field.key} (${where(choice)})` : `saved ${field.key} = ${show(field.key, value)} (${where(choice)})`);
		return true;
	};

	const edit = async (choice: ScopeChoice, field: Field): Promise<void> => {
		const title = `${field.key}: ${field.description} [${choice.label}]`;
		const own = ownValue(choice, field.key);
		const effective = getPath(deps.current(), field.key);
		const kind = field.kind;
		if (kind.type === "boolean" || kind.type === "enum") {
			const values = kind.type === "boolean" ? ["true", "false"] : [...kind.values];
			const answer = await ui.select(title, [...values, RESET, CANCEL]);
			if (answer === undefined || answer === CANCEL) return;
			if (answer === RESET) {
				save(choice, field, undefined);
				return;
			}
			const parsed = parseValue(field.key, answer);
			if (!parsed.ok) deps.say(parsed.error, "error");
			else save(choice, field, parsed.value);
			return;
		}
		const action = await ui.select(`${title} (${describeKind(kind)})`, [EDIT, RESET, CANCEL]);
		if (action === RESET) {
			save(choice, field, undefined);
			return;
		}
		if (action !== EDIT) return;
		const initial = String(own ?? effective ?? "");
		for (;;) {
			const text = kind.type === "text" ? await ui.editor(title, initial) : await ui.input(`${title} (${describeKind(kind)})`, initial);
			if (text === undefined) return;
			const parsed = parseValue(field.key, text);
			if (!parsed.ok) {
				deps.say(parsed.error, "error");
				continue;
			}
			save(choice, field, parsed.value);
			return;
		}
	};

	/** The dialog editor for one scope (no list): a select of rows, then the dialogs of the chosen setting. */
	const dialogsForScope = async (choice: ScopeChoice): Promise<"scope" | "done"> => {
		for (;;) {
			const config = deps.current();
			const rows = FIELDS.map((f) => {
				const own = ownValue(choice, f.key);
				return `${f.key} = ${show(f.key, getPath(config, f.key))} · ${choice.name}: ${own === undefined ? "inherit" : show(f.key, own)}`;
			});
			const answer = await ui.select(`Compactor settings: scope: ${choice.label}`, [...rows, CHANGE_SCOPE, DONE]);
			if (answer === undefined || answer === DONE) return "done";
			if (answer === CHANGE_SCOPE) return "scope";
			const index = rows.indexOf(answer);
			if (index >= 0) await edit(choice, FIELDS[index]);
		}
	};

	const describe = (choice: ScopeChoice, field: Field): string => {
		const own = ownValue(choice, field.key);
		const typed = field.kind.type !== "boolean" && field.kind.type !== "enum";
		return `${field.description}. Effective: ${show(field.key, getPath(deps.current(), field.key))} · ${choice.name}: ${own === undefined ? INHERIT : show(field.key, own)}${typed ? ` · ${describeKind(field.kind)}` : ""}`;
	};

	/** One screen of the settings list for a scope; what it returns says what to do next. Rejects only when the list itself fails to show. */
	const listScreen = async (lib: TuiLib, choice: ScopeChoice, select: string | undefined): Promise<Outcome> => {
		let outcome: Outcome = { kind: "done" };
		await ui.custom!<undefined>(((tui: any, theme: any, _keybindings: unknown, done: (result: undefined) => void) => {
			const close = (next: Outcome) => {
				outcome = next;
				done(undefined);
			};
			const closedView = () => ({ render: () => [] as string[], invalidate() {}, handleInput() {} });
			const items: StandardItem[] = FIELDS.map((field) => {
				const own = ownValue(choice, field.key);
				const base = { id: field.key, label: field.key, description: describe(choice, field) };
				if (field.kind.type === "boolean" || field.kind.type === "enum") {
					const kinds = field.kind.type === "boolean" ? ["true", "false"] : [...field.kind.values];
					const current = own === undefined ? INHERIT : String(own);
					return { ...base, currentValue: current, values: [INHERIT, ...(current === INHERIT || kinds.includes(current) ? kinds : [current, ...kinds])] };
				}
				// Free text (number, model, text): Enter closes the list, today's dialogs open, then the list again (dialogs cannot open inside the component).
				return { ...base, currentValue: own === undefined ? INHERIT : show(field.key, own), submenu: () => (close({ kind: "field", field }), closedView()) };
			});
			items.push({ id: SCOPE_ID, label: CHANGE_SCOPE, description: "Go back to the scope choice.", currentValue: "", submenu: () => (close({ kind: "scope" }), closedView()) });
			const listTheme: any = lib.getSettingsListTheme();
			let view: StandardItem[] = [];
			// Menu standard: this runs on Enter for a value previewed with Space (never on Space).
			const onSave = (id: string, value: string) => {
				const field = FIELDS.find((candidate) => candidate.key === id);
				if (!field) return;
				let ok: boolean;
				if (value === INHERIT) ok = save(choice, field, undefined);
				else {
					const parsed = parseValue(field.key, value);
					if (parsed.ok) ok = save(choice, field, parsed.value);
					else {
						deps.say(parsed.error, "error");
						ok = false;
					}
				}
				// A refused save: reopen to show the stored values. A saved one: refresh what the rows say about the effective values.
				if (!ok) return close({ kind: "reload", select: id });
				for (const item of view) {
					const known = FIELDS.find((candidate) => candidate.key === item.id);
					if (known) item.description = describe(choice, known);
				}
			};
			const menu = createStandardMenu({
				items,
				createList: (viewItems, onChange, onCancel) => {
					view = viewItems;
					const list = new lib.SettingsList(viewItems, Math.min(viewItems.length + 2, 15), listTheme, onChange, onCancel);
					if (select !== undefined) (list as any).selectItem?.(select);
					return list;
				},
				onSave,
				onCancel: () => close({ kind: "done" }),
				// pi-tui's own Enter test when it is available (it also knows the Kitty protocol's Enter); otherwise raw "\r" / "\n".
				isEnter: lib.matchesKey ? (data) => { try { return lib.matchesKey!(data, "enter"); } catch { return false; } } : undefined,
				hint: (text) => (typeof listTheme?.hint === "function" ? listTheme.hint(text) : text),
			});
			const title = `Compactor settings: scope: ${choice.label}`;
			return {
				get capturesViewportInput() { return menu.capturesViewportInput; },
				render: (width: number) => [theme?.fg ? theme.fg("accent", theme.bold ? theme.bold(title) : title) : title, "", ...menu.render(width)],
				invalidate: () => menu.invalidate(),
				handleInput: (data: string) => { menu.handleInput(data); tui?.requestRender?.(); },
				handleMouse: (event: unknown) => menu.handleMouse(event),
			};
		}) as any);
		return outcome;
	};

	/** The list for a scope, reopened after each dialog or refused save. "fallback": the list failed to show, use dialogs. */
	const listForScope = async (lib: TuiLib, choice: ScopeChoice): Promise<"scope" | "done" | "fallback"> => {
		let select: string | undefined;
		for (;;) {
			let outcome: Outcome;
			try {
				outcome = await listScreen(lib, choice, select);
			} catch (error) {
				deps.say(`settings list unavailable (${reason(error)}); using dialogs instead.`, "warning");
				return "fallback";
			}
			if (outcome.kind === "done" || outcome.kind === "scope") return outcome.kind;
			if (outcome.kind === "field") {
				select = outcome.field.key;
				await edit(choice, outcome.field);
			} else select = outcome.select;
		}
	};

	let lib: TuiLib | undefined;
	if (canOpenList(ctx)) {
		try {
			lib = await (deps.loadLib ?? loadTuiLib)();
			if (typeof lib?.SettingsList !== "function" || typeof lib.getSettingsListTheme !== "function") throw new Error("pi-tui has no SettingsList");
		} catch (error) {
			lib = undefined;
			deps.say(`settings list unavailable (${reason(error)}); using dialogs instead.`, "warning");
		}
	}

	for (;;) {
		const label = await ui.select("Compactor settings: scope", choices.map((c) => c.label));
		const choice = choices.find((c) => c.label === label);
		if (!choice) return;
		if (choice.scope === "project" && !deps.store().projectTrusted) {
			deps.say(`${deps.store().paths.project}: project not trusted; project settings cannot be changed (use the global scope or trust this project in Pi)`, "error");
			continue;
		}
		let next: "scope" | "done" | "fallback" = "fallback";
		if (lib) {
			next = await listForScope(lib, choice);
			if (next === "fallback") lib = undefined;
		}
		if (next === "fallback") next = await dialogsForScope(choice);
		if (next === "done") return;
	}
}
