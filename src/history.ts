// Session history derived from the branch entries alone (nothing stored): how many compactions the session went
// through and how much context the last one carries over, to advise when a fresh session would be better.
// The floor is the context of the session's first assistant turn (system prompt, tools, first request); the baseline is
// the context of the first assistant turn after the last compaction. The carry-over is the share of a fresh session's
// room (threshold - floor) that the baseline still uses: with a high carry-over each compaction buys less work.

export interface SessionHistory {
	compactions: number;
	/** Context of the branch's first assistant turn, when measured. */
	floor?: number;
	/** Context of the first assistant turn after the last compaction, when measured. */
	baseline?: number;
}

type Entry = { type?: string; message?: { role?: string; usage?: { input?: number; cacheRead?: number; cacheWrite?: number } } };

/** Tokens the assistant turn was sent: input plus cached input. */
function contextOf(entry: Entry): number | undefined {
	const m = entry.message;
	if (entry.type !== "message" || m?.role !== "assistant" || !m.usage) return undefined;
	const { input = 0, cacheRead = 0, cacheWrite = 0 } = m.usage;
	const total = input + cacheRead + cacheWrite;
	return total > 0 ? total : undefined;
}

export function sessionHistory(branch: readonly unknown[]): SessionHistory {
	const history: SessionHistory = { compactions: 0 };
	let awaitingBaseline = false;
	for (const e of branch as Entry[]) {
		if (e?.type === "compaction") {
			history.compactions++;
			history.baseline = undefined;
			awaitingBaseline = true;
			continue;
		}
		const context = contextOf(e);
		if (context === undefined) continue;
		if (history.floor === undefined) history.floor = context;
		if (awaitingBaseline) {
			history.baseline = context;
			awaitingBaseline = false;
		}
	}
	return history;
}

/** Percent of a fresh session's room the last compaction carries over, or undefined when it cannot be measured. */
export function carryOver(history: SessionHistory, thresholdTokens: number): number | undefined {
	const { floor, baseline } = history;
	// No compaction means no baseline, so this also covers a session that never compacted.
	if (floor === undefined || baseline === undefined) return undefined;
	const room = thresholdTokens - floor;
	// No room at all (the floor is at or above the threshold): whatever the compaction kept is all of it.
	if (room <= 0) return 100;
	return Math.max(0, ((baseline - floor) / room) * 100);
}

/** The latest compaction entry's recorded details (`details.compactor`), or undefined when none carries them. */
export function lastCompaction(branch: readonly unknown[]): { tokensBefore?: number; compactor: Record<string, unknown> } | undefined {
	for (let i = branch.length - 1; i >= 0; i--) {
		const e = branch[i] as { type?: string; tokensBefore?: unknown; details?: { compactor?: unknown } } | undefined;
		if (e?.type !== "compaction") continue;
		const compactor = e.details?.compactor;
		if (typeof compactor !== "object" || compactor === null || Array.isArray(compactor)) continue;
		return { ...(typeof e.tokensBefore === "number" ? { tokensBefore: e.tokensBefore } : {}), compactor: compactor as Record<string, unknown> };
	}
	return undefined;
}

export interface SessionMeasure {
	compactions: number;
	/** Carry-over as the whole percent that is shown; undefined until a turn after the last compaction measured it. */
	carryOver?: number;
	/** The shown carry-over reached the limit (and the limit is not 0). */
	freshStart: boolean;
}

/**
 * The single place that turns the branch and the config into what the footer and `/compactor status` show.
 * The advice is decided on the rounded percent, so the shown number and the advice never disagree.
 */
export function measureSession(
	branch: readonly unknown[],
	options: { softThreshold: number; contextWindow: number; freshStartCarryover: number },
): SessionMeasure {
	const history = sessionHistory(branch);
	const raw = carryOver(history, (options.softThreshold / 100) * options.contextWindow);
	const shown = raw === undefined ? undefined : Math.round(raw);
	const freshStart = options.freshStartCarryover > 0 && shown !== undefined && shown >= options.freshStartCarryover;
	return { compactions: history.compactions, carryOver: shown, freshStart };
}
