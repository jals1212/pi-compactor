// Settings files: global `<agentDir>/extensions/pi-compactor/config.json` and project `<cwd>/.pi/compactor.json`.
// Files are storage only; editing goes through `update`, which validates and writes atomically.
import { randomBytes } from "node:crypto";
import { closeSync, existsSync, fchmodSync, fsyncSync, lstatSync, mkdirSync, openSync, readFileSync, readlinkSync, realpathSync, renameSync, statSync, unlinkSync, writeSync } from "node:fs";
import { basename, dirname, join, resolve, sep } from "node:path";
import { checkSetting, getPath, MODEL_REF, normalizeValue, setPath, unsetPath, validateLayer, type ConfigLayer } from "./config.ts";

export type Scope = "global" | "project";

export interface StoreOptions {
	/** Pi's agent directory (`getAgentDir()`). */
	agentDir: string;
	cwd: string;
	/** `false` when Pi reports the project untrusted: the project file is neither read nor written. Defaults to true. */
	projectTrusted?: boolean;
}

export interface Loaded {
	global: ConfigLayer;
	project: ConfigLayer;
	warnings: string[];
}

export type UpdateResult = { ok: true } | { ok: false; error: string };

export interface Store {
	paths: Record<Scope, string>;
	/** Whether the project layer may be read and written. */
	projectTrusted: boolean;
	load(): Loaded;
	/** Set `key` (dotted) in `scope`, under `models[model]` when given; `undefined` removes it. */
	update(scope: Scope, key: string, value: unknown, model?: string): UpdateResult;
}

export const PROJECT_NOT_TRUSTED = "project settings ignored: project not trusted";

/** Raw parsed file: `{}` when missing; throws on unreadable or invalid JSON. */
function readRaw(path: string): unknown {
	let text: string;
	try {
		text = readFileSync(path, "utf8");
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return {};
		throw error;
	}
	text = text.replace(/^\uFEFF/, "");
	return text.trim() === "" ? {} : JSON.parse(text);
}

const isPlainObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/** Where a write to `path` must land: the file a symlink chain points to (also a dangling one), else `path`. */
function writeTarget(path: string): string {
	try {
		return realpathSync(path);
	} catch {
		let current = path;
		for (let hops = 0; hops < 40; hops++) {
			try {
				if (!lstatSync(current).isSymbolicLink()) return realMissing(current);
				current = resolve(dirname(current), readlinkSync(current));
			} catch {
				return realMissing(current);
			}
		}
		return realMissing(path);
	}
}

/** A path that does not exist yet, with the symlinks of its deepest existing ancestor resolved (a symlinked `.pi` directory included). */
function realMissing(path: string): string {
	const rest: string[] = [];
	let dir = resolve(path);
	for (;;) {
		try {
			return join(realpathSync(dir), ...rest);
		} catch {
			const parent = dirname(dir);
			if (parent === dir) return resolve(path);
			rest.unshift(basename(dir));
			dir = parent;
		}
	}
}

/** Write `text` to `target` atomically: private random temp file next to it, fsync, then rename; the target's mode is kept (default 0600). */
function writeAtomic(target: string, text: string): void {
	mkdirSync(dirname(target), { recursive: true });
	let fileMode = 0o600;
	try {
		fileMode = statSync(target).mode & 0o777;
	} catch {
		// new file
	}
	const tmp = `${target}.${randomBytes(8).toString("hex")}.tmp`;
	const fd = openSync(tmp, "wx", fileMode);
	try {
		try {
			fchmodSync(fd, fileMode);
			writeSync(fd, text);
			fsyncSync(fd);
		} finally {
			closeSync(fd);
		}
		renameSync(tmp, target);
	} catch (error) {
		try {
			unlinkSync(tmp);
		} catch {
			// already gone
		}
		throw error;
	}
}

/** Whether `target` lies inside `root` (as given or with its symlinks resolved). */
function isInside(target: string, root: string): boolean {
	const roots = [resolve(root)];
	try {
		roots.push(realpathSync(root));
	} catch {
		// missing root: the resolved path is enough
	}
	return roots.some((r) => target === r || target.startsWith(r.endsWith(sep) ? r : r + sep));
}

const message = (error: unknown) => (error instanceof Error ? error.message : String(error));

export function createStore(options: StoreOptions): Store {
	const projectTrusted = options.projectTrusted !== false;
	const paths: Record<Scope, string> = {
		global: join(options.agentDir, "extensions", "pi-compactor", "config.json"),
		project: join(options.cwd, ".pi", "compactor.json"),
	};

	const loadScope = (scope: Scope, warnings: string[]): ConfigLayer => {
		let raw: unknown;
		try {
			raw = readRaw(paths[scope]);
		} catch (error) {
			warnings.push(`${scope}: cannot read ${paths[scope]}: ${message(error)}; ignored`);
			return {};
		}
		const { layer, warnings: found } = validateLayer(raw, scope);
		warnings.push(...found);
		return layer;
	};

	const insideProject = (target: string) => isInside(target, options.cwd);

	return {
		paths,
		projectTrusted,
		load() {
			const warnings: string[] = [];
			const global = loadScope("global", warnings);
			let project: ConfigLayer = {};
			if (projectTrusted) project = loadScope("project", warnings);
			else if (existsSync(paths.project)) warnings.push(PROJECT_NOT_TRUSTED);
			return { global, project, warnings };
		},
		update(scope, key, value, model) {
			if (scope === "project" && !projectTrusted) return { ok: false, error: `refusing to write ${paths.project}: project not trusted (trust this project in Pi to change its settings)` };
			const invalid = checkSetting(key, value);
			if (invalid && (value !== undefined || invalid.startsWith("unknown"))) return { ok: false, error: invalid };
			if (model !== undefined && !MODEL_REF.test(model)) return { ok: false, error: `model must be provider/modelId (got ${JSON.stringify(model)})` };
			const path = paths[scope];
			let raw: unknown;
			try {
				raw = readRaw(path);
				if (typeof raw !== "object" || raw === null || Array.isArray(raw)) throw new Error("not a JSON object");
			} catch (error) {
				return { ok: false, error: `cannot update ${path}: ${message(error)}` };
			}
			let next: Record<string, unknown>;
			const file = raw as Record<string, unknown>;
			const stored = value === undefined ? undefined : normalizeValue(key, value);
			if (model === undefined) next = stored === undefined ? unsetPath(file, key) : setPath(file, key, stored);
			else {
				if ("models" in file && !isPlainObject(file.models)) return { ok: false, error: `cannot update ${path}: models must be a JSON object` };
				const models = (getPath(file, "models") ?? {}) as Record<string, unknown>;
				if (model in models && !isPlainObject(models[model])) return { ok: false, error: `cannot update ${path}: models[${JSON.stringify(model)}] must be a JSON object` };
				const current = (models[model] ?? {}) as object;
				const updated = stored === undefined ? unsetPath(current, key) : setPath(current, key, stored);
				const nextModels: Record<string, unknown> = { ...models, [model]: updated };
				if (Object.keys(updated).length === 0) delete nextModels[model];
				next = { ...file };
				if (Object.keys(nextModels).length === 0) delete next.models;
				else next.models = nextModels;
			}
			if (JSON.stringify(next) === JSON.stringify(file)) return { ok: true };
			try {
				const target = writeTarget(path);
				// A project's file is repository content: a symlink pointing outside the project must not redirect our write.
				if (scope === "project" && !insideProject(target)) return { ok: false, error: `refusing to write ${path}: it links outside the project (${target})` };
				writeAtomic(target, `${JSON.stringify(next, null, 2)}\n`);
			} catch (error) {
				return { ok: false, error: `cannot write ${path}: ${message(error)}` };
			}
			return { ok: true };
		},
	};
}
