/**
 * Plan first, then build from a clean context. For a code change bigger than a quick fix, the model
 * writes a plan file under docs/plans/ and calls `handoff`, which reads the session's state and picks
 * where the build runs: a new session when this one is full or compacted (or the model says it is
 * messy), else here, through the worker subagent. The plan file carries the work across sessions, and
 * the review gate checks its ticked steps. Only interactive sessions (and print mode under the eval,
 * PI_EVAL=1) get the tool, so a subagent's own pi never plans or hands off. `/handoff <plan>` starts a
 * plan in a new session by hand.
 */

import { execFileSync } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { basename, dirname, resolve } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { stripTerminalSequences, Text, truncateToWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui";
import { Type } from "typebox";
import { gated, lintPlan, parsePlan } from "./checks.ts";
import { KICKOFF_START, kickoff, PARALLEL, PLAN_BODY } from "./handoff-kickoff.ts";

export const FULL_PERCENT = 50;
export const PLAN_ENTRY = "handoff-plan";
export const PLANS_DIR = "docs/plans/";

type Entry = { type: string; customType?: string; data?: any; message?: any };

/**
 * What the session shows about its own state: context use, compactions, failed tool calls, review-gate BLOCKs.
 * Failed tool calls and BLOCKs count since `path` became the active plan; with no path, or none recorded, the whole branch counts.
 */
export function signals(branch: Entry[], percent: number | null | undefined, path?: string) {
	let start = -1;
	if (path !== undefined) {
		const other = branch.findLastIndex((e) => e.type === "custom" && e.customType === PLAN_ENTRY && e.data?.path !== path);
		start = branch.findIndex((e, i) => i > other && e.type === "custom" && e.customType === PLAN_ENTRY && e.data?.path === path);
	}
	let compactions = 0;
	let toolErrors = 0;
	let blocks = 0;
	for (const [i, e] of branch.entries()) {
		if (e.type === "compaction") compactions++;
		else if (i < start) continue;
		else if (e.type === "message" && e.message?.role === "toolResult" && e.message.isError) toolErrors++;
		else if (e.type === "custom" && e.customType === "review-gate" && String(e.data?.verdict).startsWith("BLOCK")) blocks++;
	}
	return { percent: percent ?? null, compactions, toolErrors, blocks };
}

/** Why the build must leave this session, or undefined when it may stay. */
export function forcedReason(s: ReturnType<typeof signals>): string | undefined {
	if (s.percent != null && s.percent >= FULL_PERCENT) return `context is ${Math.round(s.percent)}% full`;
	if (s.compactions > 0) return `the session was compacted ${s.compactions} time(s), so details are already lost`;
	return undefined;
}

/**
 * Keeps plan files out of git in this repository only, through .git/info/exclude, so they are never
 * committed and the review gate does not review a plan as a change.
 */
export function ignorePlans(cwd: string) {
	const git = (...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
	try {
		git("rev-parse", "--git-dir");
	} catch {
		return; // not a repository
	}
	try {
		git("check-ignore", "-q", `${PLANS_DIR}plan.md`);
		return; // already ignored
	} catch {}
	// Exclude patterns are relative to the repository root, and pi may start below it.
	const line = `/${git("rev-parse", "--show-prefix")}${PLANS_DIR}`.replace(/[*?[\\]/g, "\\$&");
	const exclude = resolve(cwd, git("rev-parse", "--git-path", "info/exclude"));
	mkdirSync(dirname(exclude), { recursive: true });
	appendFileSync(exclude, `\n${line}\n`);
}

/** A plan file's ticked and open checkbox steps, or undefined when the file is gone. */
export function steps(cwd: string, path: string): { done: number; open: number } | undefined {
	let text: string;
	try {
		text = readFileSync(resolve(cwd, path), "utf8");
	} catch {
		return undefined;
	}
	return { done: text.match(/^\s*[-*] \[[xX]\]/gm)?.length ?? 0, open: text.match(/^\s*[-*] \[ \]/gm)?.length ?? 0 };
}

/** The latest plan this session works from, for the review gate. */
export function activePlan(branch: Entry[]): string | undefined {
	return branch.findLast((e) => e.type === "custom" && e.customType === PLAN_ENTRY)?.data?.path;
}

const accepted = (branch: Entry[], path: string) => branch.some((e) => e.type === "custom" && e.customType === PLAN_ENTRY && e.data?.path === path);

/** A plan reviewed by plan-reviewer in this session, or one this session already builds from (accepted earlier, or opened by /handoff). */
export function reviewed(branch: Entry[], path: string): boolean {
	return branch.some(
		(e) =>
			(e.type === "custom" && e.customType === PLAN_ENTRY && e.data?.path === path) ||
			(e.type === "message" &&
				e.message?.role === "toolResult" &&
				e.message.toolName === "subagent" &&
				(e.message.details?.results ?? []).some(
					(r: any) => r.agent === "plan-reviewer" && r.exitCode === 0 && r.stopReason !== "error" && r.stopReason !== "aborted",
				)),
	);
}

export { kickoff };

// Rows the approval dialog takes besides its body: the frame's 10 (border, blank, title, blank, Yes, No, blank,
// hint, blank, border) + the footer's 2 + 4 spare for statuses and widgets. Holds when the title and the hint
// are one line each; it does not cover every case.
export const RESERVED = 16;

/**
 * The approval dialog's text: the model's summary, then each step's number and title with its files under it (`+` new, `~` changed).
 * Given the terminal's size, a body taller than it drops the file lines for a count and the plan path, then later steps; the summary stays whole.
 */
export function approvalBody(text: string, summary: string, fit?: { path: string; rows?: number; columns?: number }): string {
	const steps = parsePlan(text).steps;
	const titles = text.split("\n").flatMap((l) => {
		const m = l.match(/^\s*[-*] \[( |x|X)\] (\d+)\. /);
		return m ? [l.slice(m[0].length).split(/ - (?:files|check): /, 1)[0]!.trimEnd()] : [];
	});
	const path = (f: string) => f.replace(/ \(new\)$/, "");
	const name = (p: string) => basename(p) + (p.endsWith("/") ? "/" : "");
	const paths = [...new Set(steps.flatMap((s) => s.files.map(path)))];
	const label = (p: string) => (paths.some((o) => o !== p && name(o) === name(p)) ? p : name(p));
	const heads = steps.map((s, i) => `${s.n}. ${stripTerminalSequences(truncateToWidth((titles[i] ?? "").replace(/^\(parallel [^)]*\)\s*/, ""), 60, "…"))}`);
	const full = [
		summary.trim(),
		steps.map((s, i) => [heads[i], ...s.files.map((f) => `   ${f.endsWith(" (new)") ? "+ " : "~ "}${label(path(f))}`)].join("\n")).join("\n"),
	].join("\n\n");
	if (fit?.rows === undefined || fit.columns === undefined) return full;
	// Count rows as the dialog's Text renders them: tabs as 3 spaces, wrapped inside its padding.
	const paddingX = Math.min(1, Math.max(0, Math.floor((fit.columns - 1) / 2)));
	const width = Math.max(1, fit.columns - paddingX * 2);
	const budget = fit.rows - RESERVED;
	const fits = (candidate: string) => wrapTextWithAnsi(candidate.replace(/\t/g, "   "), width).length <= budget;
	if (fits(full)) return full;
	const added = new Set(steps.flatMap((s) => s.files.filter((f) => f.endsWith(" (new)")).map(path)));
	const tail = `Files: ${paths.length} (${paths.length - added.size} changed, ${added.size} new)\nFull plan: ${fit.path}`;
	const shrunk = (k: number) =>
		[summary.trim(), [...heads.slice(0, k), ...(k < heads.length ? [`… ${heads.length - k} more steps`] : [])].join("\n"), tail].join("\n\n");
	for (let k = heads.length; k > 0; k--) if (fits(shrunk(k))) return shrunk(k);
	return shrunk(0);
}

// Sent beside each user message: as the tool's guidelines the model read them as applying only once a plan
// existed, and as a system prompt section it overlooked them; next to the request it weighs them.
export const PLAN_FIRST = [
	"Before you edit code for this message, decide whether it needs a plan.",
	"- A quick fix is one change you can state in one sentence with no design choice: a typo, a one-line bug, a rename, a small isolated addition. Build it directly.",
	"- Any other code change gets a plan before you edit code, even when it fits in one or two files: several requirements, a data or file format change, a migration, or a choice between designs. Read the code (the scout subagent for wide searches; scouts on separate areas run at once in one parallel subagent call), look up outside APIs or docs with web search if you have it, run the planner then plan-reviewer agents on what you found (the subagent tool; find it with tool_search if it is not listed), and write the reviewed plan to docs/plans/<short-name>.md, keeping in its step lines every concrete detail the planner and plan-reviewer drafts name (fields, mappings, cases, values; the reviewer's corrections win), since the worker reads only the plan file: each checkbox step line ends with ``- files: a.ts, b.ts (new) - check: `<command>` ``, and `## Success criteria` has one `` - `<command>` `` line per command. Its `## Assumptions` lines end ` — checked: <file:line>`, ` — agreed: <who, date>` (the user accepted what the code cannot show) or ` — unchecked: <why>`, and handoff refuses an unchecked one.",
	"- Write the plan's prose (title, step text, assumptions, notes) in the language the user writes in, and ask the planner to draft it in that language, even where project instructions say artifacts are in English. Keep the format words in English exactly as written here, since handoff and the review gate read them: the section headings (`## Plan`, `## Success criteria`, `## Sources`, `## Requirements`, `## Assumptions`), `- files:`, `(new)`, `- check:`, `(parallel A)`, `— checked:`, `— agreed:`, `— unchecked:`, `— src:`, `- step:` and `- out:`. Keep the requirement and assumption IDs (`R1`, `A1`) as they are, and quote source requirements in their original language.",
	"- When the request rests on documents (a PRD, an API or server spec, Notion or Figma pages), read them yourself and give the plan `## Sources` (one `- <path or URL>` line each) and `## Requirements` before `## Plan`: one `- R1. \"<quote>\" — src: <where> - step: N` line per requirement, quoted, not summarised, ending ` - out: <reason, who agreed>` instead when it is left out. Each error code, allowed format, response field, expiry or retry rule, and Figma icon or button placement is its own line. A Figma value that looks like a component default (its layer still named with the component's placeholder text) is `out: unconfirmed`: ask the user and replace it with a step or `out: <their answer>`, since handoff refuses an unconfirmed requirement. Give the planner each source's path, or for one it cannot open (a URL) its text as you read it, never your summary. If a source cannot be read, tell the user before planning instead of leaving that part for later.",
	"- If the plan touches three or more files, handoff asks the user to approve it in a dialog (skipped under PI_EVAL=1), so call it without waiting and pass it `summary`: about 5 short lines in the language the user writes in, with the goal, what changes, what stays untouched and anything the user must decide; if the user declines, ask what to change and end your turn. If it changes a stored data format or a public interface with fewer files, show the user a short summary and wait for their go-ahead. Otherwise go straight on. Write either summary from the plan file as written.",
	"- Then call the handoff tool with the plan file; it decides whether the build moves to a new session, and you follow what it returns.",
	"- While building from a plan, tick each step ([x]) in the plan file once its check passes, call handoff between steps, and do not finish until every success criteria command passes; show their output.",
].join("\n");

// tab-follow-up asks at a settle whether a new session opens after it. pi loads each extension in its own module
// instance, so the answer lives on globalThis; set from the handoff call to the next run's start, it does not depend on
// which extension's agent_settled handler runs first.
const OPENS_SESSION = Symbol.for("pi-halfmoon-setup/handoff-opens-session");
/** Whether the run settling now ends by opening a new session for a plan (unless it was aborted). */
export const handoffOpensSession = (): boolean => (globalThis as any)[OPENS_SESSION] === true;

export default function (pi: ExtensionAPI) {
	let pending: string | undefined; // the plan to open in a new session once this run settles

	pi.on("before_agent_start", (event, ctx) => {
		(globalThis as any)[OPENS_SESSION] = false;
		if (!gated(ctx.mode) || event.messageType !== "user") return;
		if (event.prompt.startsWith(KICKOFF_START)) {
			// A kickoff typed or passed in (pi -p under the eval) records its plan, as /handoff does, for the review gate.
			const path = event.prompt.match(/^Implement the plan in (\S+?)\.(?:\s|$)/)?.[1];
			if (path && !accepted(ctx.sessionManager.getBranch() as Entry[], path)) pi.appendEntry(PLAN_ENTRY, { path });
			return;
		}
		// Under the eval no one answers, so a run that waited for a go-ahead would end with nothing built.
		const content = process.env.PI_EVAL === "1" ? PLAN_FIRST.replace(/show the user a short summary and wait for their go-ahead/, "no one is there to approve it, so write the summary in your final reply and go straight on") : PLAN_FIRST;
		return { message: { customType: "plan-first", content, display: false } };
	});

	pi.on("session_start", (_event, ctx) => {
		if (!gated(ctx.mode)) return;
		ignorePlans(ctx.cwd);
		pi.registerTool({
			name: "handoff",
			label: "Handoff",
			description:
				"Call with a plan file before building it, and between its steps. Moves the build to a new session when this one is full or compacted, or when you pass newSession; otherwise says to continue here.",
			promptSnippet: "Decide whether a plan's build runs in this session or a new one",
			// Models often write or tick the plan and call handoff in one batch; run in order, so it reads the file as written.
			executionMode: "sequential",
			parameters: Type.Object({
				plan: Type.String({ description: "Plan file path, e.g. docs/plans/theme-option.md" }),
				summary: Type.Optional(
					Type.String({
						description:
							"For a plan touching three or more files: about 5 short lines in the language the user writes in, from the plan file as written: the goal, what changes, what stays untouched, anything the user must decide. Shown to the user in the approval dialog.",
					}),
				),
				newSession: Type.Optional(
					Type.Boolean({ description: "true when this session is messy: many failed attempts, abandoned approaches, or course corrections from the user" }),
				),
			}),
			async execute(_id, params, signal, _onUpdate, ctx: ExtensionContext) {
				const path = params.plan.replace(/^@/, "");
				if (!existsSync(resolve(ctx.cwd, path))) throw new Error(`no plan file at ${path}; write the plan there first`);
				const branch = ctx.sessionManager.getBranch() as Entry[];
				if (!reviewed(branch, path)) throw new Error(`${path} was not reviewed: run the plan-reviewer subagent on it, write the reviewed plan to ${path}, then call handoff again`);
				// A plan this session already accepted, or one /handoff opened, is exempt.
				if (!accepted(branch, path)) {
					const text = readFileSync(resolve(ctx.cwd, path), "utf8");
					const problems = lintPlan(ctx.cwd, text);
					if (problems.length) throw new Error(`${path} is not in the plan format:\n- ${problems.join("\n- ")}\nFix the plan file and call handoff again`);
					// A new plan touching three or more files needs the user's Yes; No, dismissing or aborting resolve to false.
					const files = [...new Set(parsePlan(text).steps.flatMap((s) => s.files.map((f) => f.replace(/ \(new\)$/, ""))))];
					if (files.length >= 3 && process.env.PI_EVAL !== "1") {
						if (!ctx.hasUI) throw new Error(`${path} touches ${files.length} files and needs the user's approval, but this session has no UI to ask; do not build it`);
						const summary = params.summary?.trim() ?? "";
						if (!summary)
							throw new Error(
								`${path} touches ${files.length} files, so the user approves it in a dialog: call handoff again with summary, about 5 short lines in the language the user writes in, from the plan file as written`,
							);
						const ok = await ctx.ui.confirm(`Build this plan? (${files.length} files)`, approvalBody(text, summary, { path, rows: process.stdout.rows, columns: process.stdout.columns }), { signal });
						if (!ok) throw new Error(`The user declined the plan in ${path}: ask the user what to change, then end your turn; do not build it`);
					}
				}
				pi.appendEntry(PLAN_ENTRY, { path });

				const s = signals(ctx.sessionManager.getBranch() as Entry[], ctx.getContextUsage()?.percent, path);
				// ponytail: under the eval the build never moves, so the one-shot measured run stays in one session rather than relying on a queued post-settle /handoff.
				const reason = process.env.PI_EVAL === "1" ? undefined : (forcedReason(s) ?? (params.newSession ? "you judged this session messy" : undefined));
				if (reason) {
					pending = path;
					(globalThis as any)[OPENS_SESSION] = true;
					const text = `A new session opens after this turn and builds ${path} (${reason}). Stop here.`;
					return { content: [{ type: "text", text }], details: s, terminate: true };
				}
				const left = steps(ctx.cwd, path)?.open ?? 0;
				const text = [
					`Continue in this session (context ${s.percent == null ? "unknown" : `${Math.round(s.percent)}%`}, ${s.toolErrors} failed tool calls and ${s.blocks} review BLOCKs since this plan started; ${left} plan step(s) left).`,
					// A worker's pi has no handoff tool, so it stops when compacted, and its next step goes to a fresh worker from here.
					`In the session you planned in, hand the build to the worker subagent: "${kickoff(path).split("\n")[0]} Build the steps not yet ticked, in order, and tick each one ([x]) once its check passes. Stop before a step tagged (parallel ...) and report the steps left. If your context gets compacted, finish and tick the step you are on, then stop and report the steps left. Once all are ticked, run every success criteria command and report its output." When the next step not yet ticked is in a parallel group, or the worker stopped at one, run that group here. ${PARALLEL} When the worker returns with steps left, call handoff again before running a fresh worker on them. In a session handoff opened, keep building yourself.`,
					"If this session is messy (many failed attempts, abandoned approaches, the user correcting course), call handoff again with newSession: true instead.",
				].join("\n");
				return { content: [{ type: "text", text }], details: s };
			},
			// The rest is instructions for the model; the user sees the verdict line, ctrl+o shows all, errors show whole.
			renderResult(result, { expanded }, theme, ctx) {
				const block = result.content[0];
				const text = block?.type === "text" ? block.text : "";
				return new Text(theme.fg("toolOutput", expanded || ctx.isError ? text : text.split("\n")[0]!), 0, 0);
			},
		});
	});

	// Tools cannot replace the session, and pi cannot while the agent runs; the command does it once idle.
	pi.on("agent_settled", (event) => {
		const path = pending;
		pending = undefined;
		if (path && !event.aborted) pi.sendUserMessage(`/handoff ${path}`, { expandPromptTemplates: true });
	});

	pi.registerCommand("handoff", {
		description: "Build a plan file in a new session: /handoff <plan>",
		async handler(args, ctx) {
			const path = args.trim().replace(/^@/, "");
			if (!path || !existsSync(resolve(ctx.cwd, path))) return ctx.ui.notify(`usage: /handoff <plan file> (no file at ${path || "?"})`, "warning");
			// The router classifies a session from its first message, so the plan rides along; the file stays the one to tick.
			const message = `${kickoff(path)}${PLAN_BODY}${readFileSync(resolve(ctx.cwd, path), "utf8")}`;
			await ctx.newSession({
				parentSession: ctx.sessionManager.getSessionFile(),
				setup: async (sm) => {
					sm.appendCustomEntry(PLAN_ENTRY, { path });
				},
				withSession: async (next) => {
					await next.sendUserMessage(message);
				},
			});
		},
	});
}
