// The test double itself: fakePi must behave like Pi 1.6.1 where the cycle depends on it.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fakePi } from "./helpers.ts";

const helpers = new URL("./helpers.ts", import.meta.url).href;

/** Records the order of the events Pi's `AgentSession.compact()` emits, and what onComplete/onError report. */
function trace(f: ReturnType<typeof fakePi>, override?: (event: any) => unknown) {
	const log: string[] = [];
	f.pi.on("agent_settled", (e: any) => void log.push(`agent_settled aborted=${e.aborted}`));
	f.pi.on("session_before_compact", (e: any) => {
		log.push(`session_before_compact ${e.reason}`);
		return override?.(e);
	});
	f.pi.on("session_compact", (e: any) => void log.push(`session_compact ${e.reason} fromExtension=${e.fromExtension} entry=${e.compactionEntry.summary}`));
	const done: { result?: any; error?: Error } = {};
	const options = { onComplete: (r: unknown) => void (log.push("onComplete"), (done.result = r)), onError: (e: Error) => void (log.push(`onError ${e.message}`), (done.error = e)) };
	return { log, done, options };
}

test("the default mode is tui, like Pi, and print/json are explicit", () => {
	assert.equal(fakePi().ctx.mode, "tui");
	assert.equal(fakePi({ mode: "print" }).ctx.mode, "print");
	assert.equal(fakePi({ mode: "json" }).ctx.mode, "json");
});

test("ctx.compact on an idle session: session_before_compact (manual), the compaction entry, session_compact, then onComplete", async () => {
	const f = fakePi();
	const t = trace(f, () => ({ compaction: { summary: "OURS", firstKeptEntryId: "k1", tokensBefore: 1234, details: { compactor: { strategy: "hybrid" } } } }));
	f.ctx.compact(t.options);
	assert.equal(f.compacts.length, 1, "recorded when requested");
	assert.deepEqual(t.log, [], "fire-and-forget: nothing has run yet");
	await f.settled();
	assert.deepEqual(t.log, ["session_before_compact manual", "session_compact manual fromExtension=true entry=OURS", "onComplete"]);
	assert.deepEqual(f.entries, [{ type: "compaction", id: "compaction-1", summary: "OURS", firstKeptEntryId: "k1", tokensBefore: 1234, details: { compactor: { strategy: "hybrid" } }, fromExtension: true }]);
	assert.deepEqual(t.done.result, { summary: "OURS", firstKeptEntryId: "k1", tokensBefore: 1234, details: { compactor: { strategy: "hybrid" } } });
});

test("ctx.compact during a run first aborts it: an aborted agent_settled precedes session_before_compact", async () => {
	const f = fakePi();
	const t = trace(f, () => ({ compaction: { summary: "OURS", firstKeptEntryId: "k1", tokensBefore: 10 } }));
	await f.fire("turn_end", { outcome: "completed", toolResults: [], entries: [] });
	f.ctx.compact(t.options);
	await f.settled();
	assert.deepEqual(t.log, ["agent_settled aborted=true", "session_before_compact manual", "session_compact manual fromExtension=true entry=OURS", "onComplete"]);
	f.ctx.compact(t.options);
	await f.settled();
	assert.equal(t.log.filter((l) => l.startsWith("agent_settled")).length, 1, "the abort emptied the run: the second compaction finds Pi idle");
});

test("without an extension result Pi's default summary is used and the entry is not fromExtension", async () => {
	const f = fakePi();
	const t = trace(f);
	f.setPercent(60);
	f.ctx.compact(t.options);
	await f.settled();
	assert.deepEqual(t.log, ["session_before_compact manual", "session_compact manual fromExtension=false entry=Pi default summary", "onComplete"]);
	assert.equal(t.done.result.tokensBefore, 60_000, "tokensBefore is Pi's measure of the context");
	assert.equal((f.entries[0] as any).fromExtension, false);
});

test("an extension cancel fails the compaction with Pi's message and appends nothing", async () => {
	const f = fakePi();
	const t = trace(f, () => ({ cancel: true }));
	f.ctx.compact(t.options);
	await f.settled();
	assert.deepEqual(t.log, ["session_before_compact manual", "onError Compaction cancelled"]);
	assert.deepEqual(f.entries, []);
});

test("refuseCompaction makes Pi fail before any extension runs", async () => {
	const f = fakePi();
	const t = trace(f);
	f.refuseCompaction(new Error("Nothing to compact (session too small)"));
	f.ctx.compact(t.options);
	await f.settled();
	assert.deepEqual(t.log, ["onError Nothing to compact (session too small)"]);
	assert.deepEqual(f.entries, []);
});

test("fakePi and test temp dirs are removed when the test file ends", () => {
	const scratch = mkdtempSync(join(tmpdir(), "compactor-cleanup-scratch-"));
	const script = mkdtempSync(join(tmpdir(), "compactor-cleanup-script-"));
	try {
		const file = join(script, "leaves-dirs.test.mjs");
		writeFileSync(
			file,
			[`import { test } from "node:test";`, `import { fakePi, tempDir } from ${JSON.stringify(helpers)};`, `test("makes dirs", () => { fakePi(); fakePi(); tempDir("compactor-extra-"); });`, `test("and again in a later test", () => { fakePi(); });`].join("\n"),
		);
		// os.tmpdir() reads TMPDIR on POSIX and TEMP/TMP on Windows: redirect all three so the check holds everywhere.
		// A nested `node --test` inherits NODE_TEST_CONTEXT and then reports through the parent instead of exiting nonzero.
		const { NODE_TEST_CONTEXT: _context, ...env } = process.env;
		const run = spawnSync(process.execPath, ["--test", file], { env: { ...env, TMPDIR: scratch, TEMP: scratch, TMP: scratch }, encoding: "utf8" });
		assert.equal(run.status, 0, run.stdout + run.stderr);
		assert.deepEqual(readdirSync(scratch), []);
	} finally {
		rmSync(scratch, { recursive: true, force: true });
		rmSync(script, { recursive: true, force: true });
	}
});
