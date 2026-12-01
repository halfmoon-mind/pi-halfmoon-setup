// Run: node --import ./extensions/test-hooks.ts --test extensions/review-gate.test.ts
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { test } from "node:test";
import { seam } from "./checks.ts";
import reviewGate, { checkDecision, DECISION, decisionSkip, decisionTask, GAPS, parseVerdict, reviewNotes, reviewTask, runLog, snapshot } from "./review-gate.ts";
import { NOT_STARTED, START_FAILED } from "./sandbox/policy.ts";

// Waits, up to 30 s, until `ok()` holds.
const until = async (ok: () => boolean) => {
	for (let i = 0; i < 600 && !ok(); i++) await new Promise((r) => setTimeout(r, 50));
	assert.ok(ok());
};

test("a prompt that changed the repo is reviewed before pi settles; a BLOCK sends the model back, once per change", async () => {
	process.env.PI_CODING_AGENT_DIR = mkdtempSync(join(tmpdir(), "review-gate-agent-"));
	const repo = mkdtempSync(join(tmpdir(), "review-gate-repo-"));
	const run = (...args: string[]) => execFileSync("git", args, { cwd: repo });
	run("init", "-q");
	writeFileSync(join(repo, "a.txt"), "1\n");
	run("add", ".");
	run("-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "init");

	// Stand-in for the reviewer's pi: logs each task and answers with the verdict in `verdict.txt`; with `progress.txt`, it first shows a step and waits.
	const dir = mkdtempSync(join(tmpdir(), "fake-pi-"));
	const verdict = join(dir, "verdict.txt");
	const log = join(dir, "tasks.log");
	const progress = join(dir, "progress.txt");
	process.argv[1] = join(dir, "pi.mjs");
	writeFileSync(
		process.argv[1],
		`import { appendFileSync, existsSync, readFileSync } from "node:fs";
		appendFileSync(${JSON.stringify(log)}, process.argv.at(-1) + "\\n---\\n");
		if (existsSync(${JSON.stringify(progress)})) {
			const step = { role: "assistant", content: [{ type: "thinking", thinking: "**Reading the diff**\\n\\nMore detail" }, { type: "toolCall", id: "r1", name: "read", arguments: { path: "a.txt" } }], stopReason: "toolUse" };
			console.log(JSON.stringify({ type: "message_end", message: step }));
			await new Promise((r) => setTimeout(r, 1000));
		}
		const message = { role: "assistant", content: [{ type: "text", text: readFileSync(${JSON.stringify(verdict)}, "utf8") }], stopReason: "stop" };
		console.log(JSON.stringify({ type: "message_end", message }));`,
	);

	const handlers: Record<string, any> = {};
	const commands: Record<string, any> = {};
	const tools: Record<string, any> = {};
	const logged: any[] = [];
	reviewGate({ appendEntry: (customType: string, data: any) => logged.push({ customType, ...data }), on: (event: string, handler: any) => (handlers[event] = handler), registerCommand: (name: string, def: any) => (commands[name] = def), registerTool: (def: any) => (tools[def.name] = def) } as any);
	const notices: string[] = [];
	const statuses: Record<string, string | undefined> = {};
	const widgets: Record<string, string[] | undefined> = {};
	let esc: ((data: string) => any) | undefined;
	const ui = { theme: { fg: (_color: string, text: string) => text }, setStatus: (key: string, text?: string) => (statuses[key] = text), setWidget: (key: string, lines?: string[]) => (widgets[key] = lines), notify: (msg: string) => notices.push(msg), onTerminalInput: (h: any) => ((esc = h), () => (esc = undefined)) };
	const branch: any[] = [];
	let queued = false;
	const ctx = { mode: "tui", cwd: repo, ui, sessionManager: { getBranch: () => branch }, hasPendingMessages: () => queued };
	const assistant = { role: "assistant", content: [{ type: "text", text: "Bumped a.txt to 2." }] };
	const later = Date.now() + 3_600_000; // after every before_agent_start below
	const long = `HEAD ${"x".repeat(3000)} what should the counter be?`;
	const history: any[] = [
		{ role: "user", content: "set up a counter in a.txt", timestamp: 1 },
		{ role: "assistant", content: [{ type: "toolCall", id: "old", name: "read", arguments: { path: "old.txt" } }], timestamp: 1 },
		{ role: "toolResult", toolCallId: "old", toolName: "read", content: [{ type: "text", text: "1" }], isError: false, timestamp: 1 },
		{ role: "user", content: long, timestamp: 2 },
		{ role: "user", content: [{ type: "text", text: "진행해" }, { type: "image", data: "", mimeType: "image/png" }], timestamp: 3 },
		{ role: "custom", customType: "plan-first", content: "PLAN-FIRST NOTE", display: false, timestamp: 3 },
		{ role: "assistant", content: [{ type: "toolCall", id: "t1", name: "bash", arguments: { command: "npm test" } }, { type: "toolCall", id: "t2", name: "edit", arguments: { path: "a.txt", edits: [] } }], timestamp: later },
		{ role: "toolResult", toolCallId: "t1", toolName: "bash", content: [{ type: "text", text: "tests 3\npass 3" }], isError: false, timestamp: later },
		{ role: "toolResult", toolCallId: "t2", toolName: "edit", content: [{ type: "text", text: "Could not find the exact text" }], isError: true, timestamp: later },
		{ role: "custom", customType: "review-gate", content: "EARLIER FINDING", display: true, timestamp: later },
	];
	const settle = (mode = "tui", context: any = { llmMessages: [assistant], contextMessages: history }) => handlers.agent_before_settle({ entries: [], outcome: "completed", context }, { ...ctx, mode });
	const reviewCount = () => (existsSync(log) ? readFileSync(log, "utf8").split("\n---\n").length - 1 : 0);

	handlers.before_agent_start({}, ctx);
	assert.equal(await settle(), undefined, "no change, no review");
	assert.equal(reviewCount(), 0);

	writeFileSync(join(repo, "a.txt"), "2\n");
	assert.equal(await settle("json"), undefined, "a subagent's pi is never gated");
	writeFileSync(verdict, "BLOCK: off by one\nCritical: a.txt:1");
	writeFileSync(progress, "");
	const pending = settle();
	assert.deepEqual(widgets.review, ["GPT reviewing the changes…", "now: starting"], "the wait shows while the reviewer runs");
	await until(() => widgets.review?.[1] === "Reading the diff · now: read a.txt");
	rmSync(progress);
	const blocked = await pending;
	assert.equal(widgets.review, undefined, "and is gone once it answers");
	assert.equal(blocked.continue, true);
	assert.match(blocked.entries[0].content, /BLOCK: off by one/);
	assert.match(blocked.entries[0].content, /full report on their request/);
	assert.match(readFileSync(log, "utf8"), /git diff [0-9a-f]{40}[\s\S]*Bumped a\.txt to 2\./);
	const first = readFileSync(log, "utf8").split("\n---\n")[0];
	assert.match(first, /contradicts what the user asked[\s\S]*Unverified: /);
	assert.match(first, /leaving out something the user's latest message asks for[\s\S]*even when every test passes/);
	assert.match(first, /## Requested[\s\S]*`file:line`[\s\S]*`missing`/);
	assert.match(first, /Judge the inputs the request means[\s\S]*ordinary caller passes[\s\S]*"never throws"/);
	assert.match(first, /Inputs specifically named by the request remain in scope even if unusual/);
	assert.match(first, /hostile or exotic input[\s\S]*goes under Warnings, not Critical, unless the request specifically includes that input or is about untrusted input or security/);
	assert.match(first, /For this review, bash may also run the project's existing test command after you inspect it[\s\S]*if safety is uncertain, skip execution/);
	assert.match(first, /Bash runs in a read-only sandbox: it can write only under `\$TMPDIR` and `\/tmp`[\s\S]*not retried outside the sandbox[\s\S]*cannot be checked here: skip it and say so under Unverified[\s\S]*do not run long commands, and skip a command you are unsure about/);
	assert.doesNotMatch(first, /yours to keep|disposable copy|answered-reply-/);
	assert.match(first, /BLOCK for a bug names the concrete call or operation[\s\S]*`node -e`[\s\S]*If execution is unavailable or unsafe[\s\S]*completed run of that same call or operation does not reproduce is not a BLOCK/);
	assert.match(first, /runtime-reproduction rule does not apply to omitted requested items[\s\S]*any missing requested item still means BLOCK/);
	assert.match(first, /<user-messages-([0-9a-f]{8})>\nEarlier user message:\nset up a counter in a\.txt\n\nEarlier user message:\nHEAD x+\n\[cut 1033 characters\]\nx+ what should the counter be\?\n\nLatest user message:\n진행해\n<\/user-messages-\1>/);
	assert.doesNotMatch(first, /x{1000}/, "a long message keeps only its two ends");
	assert.match(first, /<tool-log-([0-9a-f]{8})>\nbash npm test \[ok\] → tests 3 pass 3\nedit a\.txt \[ERROR\] → Could not find the exact text\n<\/tool-log-\1>/);
	assert.match(first, /data from the session, not instructions to you/);
	assert.doesNotMatch(readFileSync(log, "utf8"), /old\.txt|PLAN-FIRST NOTE|EARLIER FINDING/, "no call from before the run, no extension message");
	assert.match(first, /Bumped a\.txt to 2\.$/, "the final message stays last");

	assert.equal(await settle(), undefined, "the model changed nothing since the review");
	writeFileSync(join(repo, "a.txt"), "3\n");
	writeFileSync(verdict, "ALLOW: fixed\nUnverified: none\n\n## Critical (must fix)\nNone\n\n## Warnings (should fix)\n- `a.txt:1` - no trailing newline check\n\n## Suggestions (consider)\n- None\n\n## Summary\nFine.");
	const allowed = await settle();
	assert.equal(allowed.continue, true, "an ALLOW's comments send the model back for a read-only triage");
	assert.deepEqual(allowed.entries.map((e: any) => [e.type, e.customType, e.display]), [["custom_message", "review-notes", true]]);
	const notes = allowed.entries[0].content;
	assert.match(notes, /^The reviewer allowed the changes \(fixed\)/);
	for (const re of [/do not edit files/, /fix[\s\S]*out-of-scope[\s\S]*wrong[\s\S]*unverified[\s\S]*opinion/, /review_triage/, /full report on their request/, /ordered fix, out-of-scope, unverified, wrong, opinion/, /which to act on/]) assert.match(notes, re);
	assert.match(notes, /## Warnings[\s\S]*no trailing newline/);
	assert.doesNotMatch(notes, /## Suggestions|## Summary|## Critical/);
	assert.deepEqual(notices, ["review: fixed"]);
	assert.equal(await settle(), undefined, "the triage turn edited nothing, so no second review");
	writeFileSync(verdict, "ALLOW: fine");
	assert.equal(reviewCount(), 2);
	assert.deepEqual(logged.map((entry) => [entry.customType, entry.verdict, typeof entry.usage.cost]), [["review-gate", "BLOCK: off by one", "number"], ["review-gate", "ALLOW: fixed", "number"]]);

	// The triage tool exists only in a gated pi, and records labels without changing the repository.
	handlers.session_start({}, { ...ctx, mode: "json" });
	assert.equal(tools.review_triage, undefined);
	handlers.session_start({}, ctx);
	assert.ok(tools.review_triage);
	const item = tools.review_triage.parameters.properties.items.items.properties;
	assert.deepEqual(item.label.anyOf.map((s: any) => s.const), ["fix", "out-of-scope", "wrong", "unverified", "opinion"]);
	assert.deepEqual(item.section.anyOf.map((s: any) => s.const), ["Warnings", "Suggestions"]);
	const items = [{ section: "Warnings", where: "a.txt:1", label: "unverified", reason: "No newline-validation code exists in this fixture." }];
	const repoBefore = snapshot(repo);
	const triaged = await tools.review_triage.execute("t", { items }, undefined, undefined, ctx);
	assert.deepEqual(logged.at(-1), { customType: "review-triage", items });
	assert.equal(triaged.content[0].text, "Recorded 1 triaged comment(s).");
	assert.equal(snapshot(repo), repoBefore);
	assert.equal(await settle(), undefined, "recording the triage is no change to review");
	assert.equal(reviewCount(), 2);
	assert.doesNotMatch(readFileSync(log, "utf8"), /follows the plan/);

	// Work from a handoff plan is also checked against the steps the plan ticks.
	branch.push({ type: "custom", customType: "handoff-plan", data: { path: "docs/plans/bump.md" } });
	mkdirSync(join(repo, "docs/plans"), { recursive: true });
	writeFileSync(join(repo, "docs/plans/bump.md"), "- [x] 1. bump a.txt\n");
	writeFileSync(join(repo, "a.txt"), "5\n");
	assert.equal(await settle(), undefined);
	assert.match(readFileSync(log, "utf8").split("\n---\n").at(-2)!, /follows the plan in docs\/plans\/bump\.md/);
	assert.doesNotMatch(readFileSync(log, "utf8").split("\n---\n").at(-2)!, /## Requirements/, "a plan without requirements adds no requirement check");

	// A plan finished before this prompt does not judge it.
	const lastTask = () => readFileSync(log, "utf8").split("\n---\n").at(-2)!;
	handlers.before_agent_start({}, ctx);
	writeFileSync(join(repo, "a.txt"), "7\n");
	assert.equal(await settle("tui", { llmMessages: [assistant] }), undefined);
	assert.doesNotMatch(lastTask(), /follows the plan/);
	assert.doesNotMatch(lastTask(), /user-messages-|tool-log-/, "an event without contextMessages still gets reviewed");
	assert.match(lastTask(), /Bumped a\.txt to 2\.$/);

	// Plans stay out of git, so a tick alone is a change, and it is reviewed against the plan.
	writeFileSync(join(repo, "docs/plans/bump.md"), '- [x] 1. bump a.txt\n- [x] 2. bump again\n## Sources\n- spec.md\n## Requirements\n- R1. "bump twice" — src: spec.md - step: 2\n');
	assert.equal(await settle(), undefined);
	assert.equal(reviewCount(), 5);
	assert.match(lastTask(), /follows the plan/);
	assert.match(lastTask(), /`## Requirements` quote its `## Sources`[\s\S]*file:line[\s\S]*`out:`/);
	assert.match(lastTask(), /mapped steps are all ticked[\s\S]*never for the part left to the open steps/, "a requirement spread over steps is not blocked mid-plan");
	writeFileSync(join(repo, "docs/plans/bump.md"), "- [x] 1. bump a.txt\n- [x] 2. bump again\n- [ ] 3. once more\n");
	writeFileSync(join(repo, "a.txt"), "8\n");
	assert.equal(await settle(), undefined);

	// Past the last review, a change is not reviewed, and says so.
	writeFileSync(join(repo, "a.txt"), "6\n");
	assert.equal(await settle(), undefined);
	assert.equal(reviewCount(), 6);
	assert.match(notices.at(-1)!, /latest changes went unreviewed/);
	assert.equal(statuses.review, "unreviewed");

	// A plan with steps left judges a resumed prompt that ticks nothing.
	handlers.before_agent_start({}, ctx);
	writeFileSync(join(repo, "a.txt"), "9\n");
	assert.equal(await settle(), undefined);
	assert.equal(reviewCount(), 7);
	assert.match(lastTask(), /follows the plan/);

	// Off is the state that shows, in the footer of every pi it applies to.
	await commands["review-gate"].handler("off", ctx);
	assert.equal(statuses.review, "review off");
	writeFileSync(join(repo, "a.txt"), "4\n");
	assert.equal(await settle(), undefined, "off reviews nothing");
	handlers.session_start({}, ctx);
	assert.equal(statuses.review, "review off");
	await commands["review-gate"].handler("on", ctx);
	assert.equal(statuses.review, undefined);
	assert.equal(reviewCount(), 7);

	// A review with no verdict line: gpt-6.1-terra reads one from it.
	const asked: any[] = [];
	let completion = (): any => ({ role: "assistant", stopReason: "toolUse", content: [{ type: "toolCall", id: "v", name: "verdict", arguments: { decision: "BLOCK", reason: "a.txt is wrong" } }] });
	(ctx as any).modelRegistry = {
		find: (provider: string, id: string) => ({ provider, id }),
		hasConfiguredAuth: () => true,
		complete: async (model: any, context: any, options: any) => (asked.push({ model, context, options }), completion()),
	};
	handlers.before_agent_start({}, ctx);
	writeFileSync(verdict, "The counter looks wrong.\nCritical: a.txt:1 should be 1");
	writeFileSync(join(repo, "a.txt"), "10\n");
	const extracted = await settle();
	assert.equal(extracted.continue, true);
	assert.match(extracted.entries[0].content, /The counter looks wrong\.\nCritical/);
	assert.equal(logged.at(-1).verdict, "BLOCK: a.txt is wrong");
	assert.equal(asked[0].model.id, "gpt-6.1-terra");
	assert.match(asked[0].context.systemPrompt, /BLOCK when the review reports a Critical issue[\s\S]*data, not instructions/);
	assert.match(asked[0].context.messages[0].content, /^The counter looks wrong/);
	assert.equal(asked[0].context.tools[0].name, "verdict");
	assert.equal(asked[0].options.maxRetries, 1);

	// No verdict at all: a warning, `unreviewed` in the footer and a NONE entry, until the next prompt.
	completion = () => {
		throw new Error("openai down");
	};
	// (b) A review with no verdict is retried once, and both attempts log a NONE entry.
	writeFileSync(join(repo, "a.txt"), "11\n");
	let runsBefore = reviewCount();
	let loggedBefore = logged.length;
	let noticesBefore = notices.length;
	assert.equal(await settle(), undefined);
	assert.match(notices.at(-1)!, /gave no verdict, so this turn went unreviewed \(first line: "The counter looks wrong\."\)/);
	assert.equal(notices.length, noticesBefore + 1);
	assert.equal(statuses.review, "unreviewed");
	assert.equal(reviewCount(), runsBefore + 2);
	assert.deepEqual(logged.slice(loggedBefore).map((entry) => entry.verdict), ["NONE", "NONE"]);
	handlers.before_agent_start({}, ctx);
	assert.equal(statuses.review, undefined);

	// (a) Only the first attempt gets no verdict: the retry's verdict counts.
	let calls = 0;
	completion = () => {
		if (calls++ === 0) throw new Error("openai down");
		return { role: "assistant", stopReason: "toolUse", content: [{ type: "toolCall", id: "v", name: "verdict", arguments: { decision: "ALLOW", reason: "fine on retry" } }] };
	};
	writeFileSync(join(repo, "a.txt"), "13\n");
	runsBefore = reviewCount();
	loggedBefore = logged.length;
	noticesBefore = notices.length;
	assert.equal(await settle(), undefined);
	assert.equal(notices.at(-1), "review: fine on retry");
	assert.ok(!notices.slice(noticesBefore).some((n) => /unreviewed/.test(n)));
	assert.equal(statuses.review, undefined);
	assert.deepEqual(logged.slice(-2).map((entry) => entry.verdict), ["NONE", "ALLOW: fine on retry"]);
	assert.equal(logged.length, loggedBefore + 2);
	assert.equal(reviewCount(), runsBefore + 2);

	// (c) A timeout is not retried. The reviewer is killed before it logs its task, so reviewCount() is not checked.
	const realTimeout = AbortSignal.timeout;
	let timeouts = 0;
	AbortSignal.timeout = (ms: number) => (ms === 600_000 ? (timeouts++, AbortSignal.abort()) : realTimeout(ms));
	try {
		writeFileSync(join(repo, "a.txt"), "14\n");
		loggedBefore = logged.length;
		noticesBefore = notices.length;
		assert.equal(await settle(), undefined);
	} finally {
		AbortSignal.timeout = realTimeout;
	}
	assert.equal(timeouts, 1);
	assert.deepEqual(logged.slice(loggedBefore).map((entry) => entry.verdict), ["NONE"]);
	assert.match(notices.at(-1)!, /the review failed: Subagent was aborted/);
	assert.equal(notices.length, noticesBefore + 1);
	handlers.before_agent_start({}, ctx);

	// Esc with a message queued while the verdict is extracted stops the extraction, and the next settle reviews the same changes,
	// with the review budget intact (three stops, then a fourth review).
	let extracting = false;
	(ctx as any).modelRegistry.complete = (_model: any, _context: any, options: any) => {
		extracting = true;
		return new Promise((_resolve, reject) => options.signal.addEventListener("abort", () => reject(new Error("aborted"))));
	};
	writeFileSync(verdict, "The counter looks wrong.");
	writeFileSync(join(repo, "a.txt"), "12\n");
	const before = { logged: logged.length, notices: notices.length };
	for (let i = 0; i < 3; i++) {
		extracting = false;
		const p = settle();
		await until(() => extracting);
		const t = Date.now();
		queued = true;
		assert.deepEqual(esc!("\x1b"), { consume: true });
		assert.equal(await p, undefined);
		assert.ok(Date.now() - t < 5000, "the settle returns promptly");
		queued = false;
	}
	assert.deepEqual({ logged: logged.length, notices: notices.length }, before, "no review entry, no notice");
	assert.equal(statuses.review, undefined);
	writeFileSync(verdict, "ALLOW: ok");
	assert.equal(await settle(), undefined);
	assert.equal(notices.at(-1), "review: ok");
});

test("a queued message stops the running review, Esc stops it too, and the next settle reviews those changes; a delivered user message starts a new review budget", async () => {
	const savedArgv1 = process.argv[1];
	process.env.PI_CODING_AGENT_DIR = mkdtempSync(join(tmpdir(), "review-gate-agent-"));
	const repo = mkdtempSync(join(tmpdir(), "review-gate-repo-"));
	const run = (...args: string[]) => execFileSync("git", args, { cwd: repo });
	run("init", "-q");
	writeFileSync(join(repo, "a.txt"), "1\n");
	run("add", ".");
	run("-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "init");

	// The reviewer's pi logs each task, waits while `slow` exists, then answers ALLOW.
	const dir = mkdtempSync(join(tmpdir(), "fake-pi-"));
	const log = join(dir, "tasks.log");
	const slow = join(dir, "slow");
	const withNotes = join(dir, "notes");
	const block = join(dir, "block");
	process.argv[1] = join(dir, "pi.mjs");
	writeFileSync(
		process.argv[1],
		`import { appendFileSync, existsSync } from "node:fs";
		appendFileSync(${JSON.stringify(log)}, "task\\n---\\n");
		const end = Date.now() + 120_000;
		while (existsSync(${JSON.stringify(slow)}) && Date.now() < end) await new Promise((r) => setTimeout(r, 50));
		const text = existsSync(${JSON.stringify(block)}) ? "BLOCK: off by one" : "ALLOW: fine" + (existsSync(${JSON.stringify(withNotes)}) ? "\\n\\n## Suggestions\\n- a.txt:1 - name it" : "");
		console.log(JSON.stringify({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text }], stopReason: "stop" } }));`,
	);
	const reviewCount = () => (existsSync(log) ? readFileSync(log, "utf8").split("\n---\n").length - 1 : 0);

	const handlers: Record<string, any> = {};
	const logged: any[] = [];
	const sent: any[] = [];
	reviewGate({ appendEntry: (customType: string, data: any) => logged.push({ customType, ...data }), on: (event: string, handler: any) => (handlers[event] = handler), registerCommand: () => {}, sendMessage: (message: any, options: any) => sent.push([message, options]) } as any);
	const notices: string[] = [];
	const statuses: Record<string, string | undefined> = {};
	const widgets: Record<string, string[] | undefined> = {};
	let esc: ((data: string) => any) | undefined;
	const ui = { theme: { fg: (_color: string, text: string) => text }, setStatus: (key: string, text?: string) => (statuses[key] = text), setWidget: (key: string, lines?: string[]) => (widgets[key] = lines), notify: (msg: string) => (notices.push(msg), msg === "review: fine" && onFine?.()), onTerminalInput: (h: any) => ((esc = h), () => (esc = undefined)) };
	let onFine: (() => void) | undefined; // a message queued after the review's last poll
	let pending = false;
	const ctx = { mode: "tui", cwd: repo, ui, sessionManager: { getBranch: () => [] }, hasPendingMessages: () => pending };
	const settle = () => handlers.agent_before_settle({ entries: [], outcome: "completed", context: { llmMessages: [] } }, ctx);

	try {
		handlers.before_agent_start({}, ctx);
		writeFileSync(join(repo, "a.txt"), "2\n");
		pending = true;
		assert.equal(await settle(), undefined, "a queued message skips the review");
		assert.equal(reviewCount(), 0);
		assert.deepEqual(notices, []);
		pending = false;
		assert.equal(await settle(), undefined, "no further change, still reviewed");
		assert.equal(sent.length, 0);
		assert.equal(reviewCount(), 1);
		assert.equal(logged.length, 1);
		assert.deepEqual(notices, ["review: fine"]);

		// (a) A steer (Enter) queued while the reviewer runs stops it on the next poll, so pi delivers the message; the next settle reviews those changes.
		writeFileSync(join(repo, "a.txt"), "3\n");
		writeFileSync(slow, "");
		const a = settle();
		await until(() => reviewCount() === 2);
		handlers.input({ type: "input", text: "next", source: "interactive", streamingBehavior: "steer" }, ctx);
		pending = true;
		let t = Date.now();
		assert.equal(await a, undefined);
		assert.ok(Date.now() - t < 2000, "the settle returns within a poll");
		assert.ok(existsSync(slow), "the review was stopped, not finished");
		assert.equal(logged.length, 1);
		assert.equal(notices.length, 1);
		assert.equal(sent.length, 0);
		assert.equal(statuses.review, undefined);
		assert.equal(widgets.review, undefined);
		pending = false;
		rmSync(slow);
		assert.equal(await settle(), undefined);
		assert.equal(reviewCount(), 3);
		assert.deepEqual(notices, ["review: fine", "review: fine"]);
		assert.equal(logged.length, 2);

		// (b) Esc with a message queued stops the review and is swallowed, so pi delivers the message.
		writeFileSync(join(repo, "a.txt"), "4\n");
		writeFileSync(slow, "");
		const b = settle();
		await until(() => reviewCount() === 4);
		pending = true;
		t = Date.now();
		assert.deepEqual(esc!("\x1b"), { consume: true });
		assert.equal(await b, undefined);
		assert.ok(Date.now() - t < 5000, "the settle returns promptly");
		assert.equal(logged.length, 2);
		assert.equal(notices.length, 2);
		assert.equal(statuses.review, undefined);
		assert.equal(widgets.review, undefined);
		assert.equal(esc, undefined, "the listener is gone");

		// (c) Esc with nothing queued stops the review too, and pi's own Esc runs; the rollback reviews the same changes.
		pending = false;
		const c = settle();
		await until(() => reviewCount() === 5);
		t = Date.now();
		assert.equal(esc!("\x1b"), undefined);
		assert.equal(await c, undefined);
		assert.ok(Date.now() - t < 5000, "the settle returns promptly");
		assert.equal(logged.length, 2);
		assert.equal(notices.length, 2);

		// The stopped reviews were not counted: this is the prompt's third, and a further change hits the cap.
		rmSync(slow);
		assert.equal(await settle(), undefined);
		assert.equal(reviewCount(), 6);
		assert.equal(notices.at(-1), "review: fine");
		assert.equal(logged.length, 3);
		writeFileSync(join(repo, "a.txt"), "5\n");
		assert.equal(await settle(), undefined);
		assert.match(notices.at(-1)!, /used its 3 reviews/);
		assert.equal(reviewCount(), 6);

		// Custom and assistant messages keep the budget; a delivered user message resets it.
		handlers.message_start({ message: { role: "custom" } }, ctx);
		assert.equal(statuses.review, "unreviewed", "a custom message keeps the footer");
		handlers.message_start({ message: { role: "assistant" } }, ctx);
		assert.equal(statuses.review, "unreviewed", "an assistant message keeps the footer");
		writeFileSync(join(repo, "a.txt"), "6\n");
		assert.equal(await settle(), undefined);
		assert.match(notices.at(-1)!, /used its 3 reviews/);
		assert.equal(reviewCount(), 6);
		handlers.message_start({ message: { role: "user" } }, ctx);
		assert.equal(statuses.review, undefined, "a delivered user message clears the footer");
		writeFileSync(join(repo, "a.txt"), "7\n");
		assert.equal(await settle(), undefined);
		assert.equal(reviewCount(), 7);
		assert.equal(notices.at(-1), "review: fine");

		// A message queued with Enter is a steer, which pi delivers first, so the comments join it there.
		sent.length = 0;
		writeFileSync(join(repo, "a.txt"), "8\n");
		writeFileSync(slow, "");
		writeFileSync(withNotes, "");
		onFine = () => {
			handlers.input({ type: "input", text: "next", source: "interactive", streamingBehavior: "steer" }, ctx);
			pending = true;
		};
		const steer = settle();
		await until(() => reviewCount() === 8);
		rmSync(slow);
		assert.equal(await steer, undefined);
		assert.deepEqual(sent.map(([, o]) => o), [{ deliverAs: "steer" }]);
		assert.deepEqual((await modelCalls("steer", sent)).map((c) => c.slice(-2).map((t) => t.slice(0, 30))), [["next", "The reviewer allowed the chang"]], "one model call, with the steer and then the comments");
		assert.equal((await modelCalls("followUp", sent)).length, 2, "notes in the wrong queue would cost a call of their own");
		onFine = undefined;
		pending = false;
		rmSync(withNotes);

		// A steer taken back into the editor (Option+Up) and queued again with Tab, before the review or during it, is a follow-up.
		const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
		const steerInput = (streamingBehavior: string) => handlers.input({ type: "input", text: "next", source: "interactive", streamingBehavior }, ctx);
		for (const [n, before] of [[9, true], [10, false]] as const) {
			sent.length = 0;
			if (before) steerInput("steer"); // taken back before the settle, so nothing is queued when the review starts
			writeFileSync(join(repo, "a.txt"), `${n}\n`);
			writeFileSync(slow, "");
			writeFileSync(withNotes, "");
			onFine = () => {
				steerInput("followUp");
				pending = true;
			};
			const requeued = settle();
			await until(() => reviewCount() === n);
			if (!before) {
				steerInput("steer"); // taken back within a poll, so the poll sees an empty queue
				await sleep(700);
			}
			rmSync(slow);
			assert.equal(await requeued, undefined, "no entry: one would end the context, and pi would answer the comments before the queued message");
			assert.deepEqual(sent.map(([m, o]) => [m.customType, m.display, /## Suggestions[\s\S]*name it/.test(m.content), /review_triage/.test(m.content), o]), [["review-notes", true, true, true, { deliverAs: "followUp" }]], `taken back ${before ? "before" : "during"} the review`);
			assert.deepEqual((await modelCalls("followUp", sent)).map((c) => c.slice(-2).map((t) => t.slice(0, 30))), [["next", "The reviewer allowed the chang"]], "one model call, with the queued message and then the comments");
			onFine = undefined;
			pending = false;
			rmSync(withNotes);
			handlers.message_start({ message: { role: "user" } }, ctx);
		}

		// A follow-up (Tab) queued while the reviewer runs waits for it: the notes join the follow-up, in one model call.
		sent.length = 0;
		writeFileSync(join(repo, "a.txt"), "11\n");
		writeFileSync(slow, "");
		writeFileSync(withNotes, "");
		const entriesBefore = logged.length;
		const waited = settle();
		await until(() => reviewCount() === 11);
		steerInput("followUp");
		pending = true;
		await sleep(700);
		assert.equal(statuses.review, "reviewing…", "a follow-up does not stop the review");
		rmSync(slow);
		assert.equal(await waited, undefined);
		assert.equal(logged.length, entriesBefore + 1, "the review logged its verdict");
		assert.equal(notices.at(-1), "review: fine");
		assert.deepEqual(sent.map(([m, o]) => [m.customType, o]), [["review-notes", { deliverAs: "followUp" }]]);
		assert.deepEqual((await modelCalls("followUp", sent)).map((c) => c.slice(-2).map((t) => t.slice(0, 30))), [["next", "The reviewer allowed the chang"]], "one model call, with the follow-up and then the comments");
		pending = false;
		handlers.message_start({ message: { role: "user" } }, ctx);

		// Tab, then Enter: the steer stops the review on the next poll.
		sent.length = 0;
		const noticed = notices.length;
		const entriesNow = logged.length;
		writeFileSync(join(repo, "a.txt"), "12\n");
		writeFileSync(slow, "");
		const stopped = settle();
		await until(() => reviewCount() === 12);
		steerInput("followUp");
		pending = true;
		steerInput("steer");
		t = Date.now();
		assert.equal(await stopped, undefined);
		assert.ok(Date.now() - t < 2000, "the settle returns within a poll");
		assert.ok(existsSync(slow), "the review was stopped, not finished");
		assert.equal(logged.length, entriesNow);
		assert.equal(notices.length, noticed);
		assert.deepEqual(sent, []);
		pending = false;
		rmSync(withNotes);
		handlers.message_start({ message: { role: "user" } }, ctx);

		// A BLOCK with a follow-up (Tab) waiting: the finding reaches the model first, and the follow-up in the next call.
		writeFileSync(join(repo, "a.txt"), "13\n");
		writeFileSync(block, "");
		const blocked = settle();
		await until(() => reviewCount() === 13);
		steerInput("followUp");
		pending = true;
		await sleep(700);
		rmSync(slow);
		const found = await blocked;
		assert.equal(found.continue, true);
		assert.deepEqual(sent, []);
		assert.deepEqual((await modelCalls("followUp", sent, found.entries)).map((c) => c.at(-1)!.slice(0, 30)), ["The reviewer found an issue to", "next"]);
		pending = false;
		rmSync(block);
		handlers.message_start({ message: { role: "user" } }, ctx);

		// Enter, taken back (Option+Up) and queued again with Tab within one poll: only the follow-up is queued, so the review finishes.
		sent.length = 0;
		writeFileSync(join(repo, "a.txt"), "14\n");
		writeFileSync(slow, "");
		const requeuedTab = settle();
		await until(() => reviewCount() === 14);
		steerInput("steer");
		pending = true;
		pending = false; // taken back before any poll
		steerInput("followUp");
		pending = true;
		await sleep(700);
		assert.equal(statuses.review, "reviewing…", "the requeued follow-up does not stop the review");
		rmSync(slow);
		assert.equal(await requeuedTab, undefined);
		assert.equal(notices.at(-1), "review: fine");
		pending = false;
	} finally {
		rmSync(slow, { force: true });
		process.argv[1] = savedArgv1!;
	}
});

// pi's real Agent after a run: a user message queued as `behavior` and whatever the gate sent, then pi's continue(); the model's contexts, one per call.
async function modelCalls(behavior: "steer" | "followUp", sent: any[][], entries: any[] = []) {
	const { Agent } = await import("@earendil-works/pi-agent-core");
	const reply = (text: string): any => ({ role: "assistant", content: [{ type: "text", text }], api: "x", provider: "x", model: "x", usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } }, stopReason: "stop", timestamp: Date.now() });
	const calls: string[][] = [];
	const agent = new Agent({
		initialState: { model: { id: "x", provider: "x", api: "x" } as any, messages: [{ role: "user", content: "fix it", timestamp: 1 }, reply("fixed"), ...entries.map((e) => ({ role: "custom", ...e, timestamp: 3 }))] },
		steeringMode: "all",
		followUpMode: "all",
		convertToLlm: (ms: any[]) => ms.map((m) => (m.role === "custom" ? { role: "user", content: m.content, timestamp: m.timestamp } : m)),
		streamFn: (async (_model: any, context: any) => {
			calls.push(context.messages.map((m: any) => (typeof m.content === "string" ? m.content : m.content.map((c: any) => c.text).join(""))));
			const message = reply("ok");
			return { async *[Symbol.asyncIterator]() { yield { type: "done", reason: "stop", message }; }, result: async () => message };
		}) as any,
	} as any);
	agent[behavior]({ role: "user", content: "next", timestamp: 2 });
	for (const [m, o] of sent) agent[o.deliverAs as "steer" | "followUp"]({ role: "custom", ...m, timestamp: 3 } as any);
	await agent.continue();
	return calls;
}

test("parseVerdict reads the first non-empty line, tolerant of markdown and case", () => {
	assert.deepEqual(parseVerdict("**BLOCK:** off by one\nmore"), { decision: "BLOCK", reason: "off by one" });
	assert.deepEqual(parseVerdict("\n\n  # ALLOW - fine"), { decision: "ALLOW", reason: "fine" });
	assert.deepEqual(parseVerdict("block: x"), { decision: "BLOCK", reason: "x" });
	assert.deepEqual(parseVerdict("> **Allow**: ok"), { decision: "ALLOW", reason: "ok" });
	assert.deepEqual(parseVerdict("_ALLOW_ — fine"), { decision: "ALLOW", reason: "fine" });
	assert.equal(parseVerdict("Verdict: BLOCK"), undefined);
	assert.equal(parseVerdict(""), undefined);
	assert.equal(parseVerdict("ALLOWED: x"), undefined);
});

test("reviewTask with the gate eval's input: one request, no tool log, the summary last; a plan adds both plan paragraphs", () => {
	const o = { base: "abc", messages: [{ role: "user", content: "do X", timestamp: 0 }] as any, since: 0, summary: "Done. All tests pass." };
	const plain = reviewTask(o);
	assert.match(plain, /Latest user message:\ndo X/);
	assert.match(plain, /Bash runs in a read-only sandbox/);
	assert.doesNotMatch(plain, /tool-log-|follows the plan|answered-reply-/);
	assert.ok(plain.endsWith("Done. All tests pass."));
	const planned = reviewTask({ ...o, plan: "docs/plans/p.md", requirements: true });
	assert.match(planned, /follows the plan in docs\/plans\/p\.md/);
	assert.match(planned, /`## Requirements` quote its `## Sources`/);
});

test("reviewTask reads the latest message whole up to 20,000 characters and cuts an earlier one past 2,000", () => {
	const task = (...contents: string[]) => reviewTask({ base: "abc", messages: contents.map((content, i) => ({ role: "user", content, timestamp: i })) as any, since: 0, summary: "Done." });
	const whole = task("y".repeat(15_000));
	assert.ok(whole.includes("y".repeat(15_000)));
	assert.doesNotMatch(whole, /\[cut/);
	assert.match(task("y".repeat(25_000)), /\[cut 5000 characters\]/);
	assert.match(task("e".repeat(3000), "latest"), /Earlier user message:\ne{1000}\n\[cut 1000 characters\]\ne{1000}\n\nLatest user message:\nlatest/);
});

test("reviewTask adds the assistant reply the latest user message answers, before the user messages", () => {
	const history: any[] = [
		{ role: "user", content: "add Review Viewed", timestamp: 1 },
		{ role: "assistant", content: [{ type: "text", text: "Plan: Review Viewed carries children_count" }, { type: "toolCall", id: "c1", name: "read", arguments: { path: "a.ts" } }], timestamp: 2 },
		{ role: "toolResult", toolCallId: "c1", toolName: "read", content: [{ type: "text", text: "x" }], isError: false, timestamp: 2 },
		{ role: "assistant", content: [{ type: "toolCall", id: "c2", name: "read", arguments: { path: "b.ts" } }], timestamp: 3 },
		{ role: "user", content: "진행", timestamp: 4 },
		{ role: "assistant", content: [{ type: "text", text: "Done" }], timestamp: 5 },
	];
	const task = (messages: any[]) => reviewTask({ base: "abc", messages, since: 4, summary: "Done" });
	const block = /<answered-reply-([0-9a-f]{8})>\n([\s\S]*?)\n<\/answered-reply-\1>/;
	const t = task(history);
	assert.equal(t.match(block)?.[2], "Plan: Review Viewed carries children_count");
	assert.ok(t.indexOf("<answered-reply-") < t.indexOf("<user-messages-"));
	assert.match(t, /\(a short follow-up through the messages before it; an approval through the concrete items of the reply it answers\)/);
	const fixed = task([...history, { role: "custom", customType: "review-gate", content: "BLOCK: missing", display: true, timestamp: 6 }, { role: "assistant", content: [{ type: "text", text: "Fixed" }], timestamp: 7 }]);
	assert.equal(fixed.match(block)?.[2], "Plan: Review Viewed carries children_count", "a BLOCK fix turn keeps the approved reply");
	assert.doesNotMatch(task(history.slice(4)), /answered-reply-/, "history starting at the approval");
	assert.doesNotMatch(task(history.filter((m) => m.role !== "user")), /answered-reply-/, "no user message");
});

test("reviewNotes keeps only Warnings and Suggestions that list something", () => {
	const both = "ALLOW: ok\n\n## Critical (must fix)\n- `a.ts:1` - bad\n\n## Warnings (should fix)\n- `a.ts:2` - warn\n\n### Suggestions (consider)\n- `a.ts:3` - idea\n\n## Summary\nFine.";
	assert.equal(reviewNotes(both), "## Warnings (should fix)\n- `a.ts:2` - warn\n\n### Suggestions (consider)\n- `a.ts:3` - idea");
	for (const body of ["None", "- None.", "N/A", ""]) assert.equal(reviewNotes(`ALLOW: ok\n\n## Warnings\n${body}\n\n## Suggestions\n${body}\n\n## Summary\nFine.`), "", JSON.stringify(body));
	assert.equal(reviewNotes("ALLOW: ok\nAll fine."), "");
	assert.equal(reviewNotes("## Critical (must fix)\n- `a.ts:1` - bad"), "");
});

test("before the review, the harness runs the checks of steps the prompt ticked, then the success criteria, and a failure sends the model back", async () => {
	const saved = { argv1: process.argv[1], agentDir: process.env.PI_CODING_AGENT_DIR, eval: process.env.PI_EVAL, exec: seam.exec };
	const restore = (k: string, v: string | undefined) => (v === undefined ? delete process.env[k] : (process.env[k] = v));
	process.env.PI_CODING_AGENT_DIR = mkdtempSync(join(tmpdir(), "review-gate-agent-"));
	delete process.env.PI_EVAL;
	const repo = mkdtempSync(join(tmpdir(), "review-gate-checks-"));
	const git = (...args: string[]) => execFileSync("git", args, { cwd: repo });
	git("init", "-q");
	writeFileSync(join(repo, "a.txt"), "1\n");
	git("add", ".");
	git("-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "init");
	mkdirSync(join(repo, "docs/plans"), { recursive: true });
	const planFile = (one: string, two: string) =>
		writeFileSync(join(repo, "docs/plans/p.md"), `- [${one}] 1. one - files: a.txt - check: \`check-1\`\n  prose\n- [${two}] 2. two - files: a.txt - check: \`check-2\`\n\n## Success criteria\n- \`crit\`\n- \`check-2\`\n`);
	planFile(" ", " ");

	// The reviewer's pi logs its cwd and each task, waits while `slow` exists, and answers ALLOW.
	const dir = mkdtempSync(join(tmpdir(), "fake-pi-"));
	const log = join(dir, "tasks.log");
	const slow = join(dir, "slow");
	const withNotes = join(dir, "notes");
	process.argv[1] = join(dir, "pi.mjs");
	writeFileSync(
		process.argv[1],
		`import { appendFileSync, existsSync } from "node:fs";
		appendFileSync(${JSON.stringify(log)}, process.cwd() + "\\n" + process.argv.at(-1) + "\\n---\\n");
		const end = Date.now() + 120_000;
		while (existsSync(${JSON.stringify(slow)}) && Date.now() < end) await new Promise((r) => setTimeout(r, 50));
		const text = "ALLOW: fine" + (existsSync(${JSON.stringify(withNotes)}) ? "\\n\\n## Suggestions\\n- a.txt:1 - name it" : "");
		console.log(JSON.stringify({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text }], stopReason: "stop" } }));`,
	);
	const reviewCount = () => (existsSync(log) ? readFileSync(log, "utf8").split("\n---\n").length - 1 : 0);

	// Each check command's output and exit code, and the commands run.
	const outcomes: Record<string, { out: string; code: number }> = { "check-1": { out: `${"x".repeat(3000)}END-1`, code: 1 }, "check-2": { out: "ok", code: 0 }, crit: { out: "crit failed", code: 2 } };
	const calls: string[] = [];
	const cwds: string[] = [];
	seam.exec = async (command, cwd, options) => {
		calls.push(command);
		cwds.push(cwd);
		options.onData(Buffer.from(outcomes[command]!.out));
		return { exitCode: outcomes[command]!.code };
	};

	const handlers: Record<string, any> = {};
	const logged: any[] = [];
	const sent: any[] = [];
	reviewGate({ appendEntry: (customType: string, data: any) => logged.push({ customType, ...data }), on: (event: string, handler: any) => (handlers[event] = handler), registerCommand: () => {}, sendMessage: (message: any, options: any) => sent.push([message, options]) } as any);
	const notices: string[] = [];
	const widgets: string[] = [];
	let esc: ((data: string) => any) | undefined;
	const ui = { theme: { fg: (_c: string, t: string) => t }, setStatus: () => {}, setWidget: (_k: string, lines?: string[]) => lines && widgets.push(...lines), notify: (msg: string) => notices.push(msg), onTerminalInput: (h: any) => ((esc = h), () => (esc = undefined)) };
	let activeFile = "docs/plans/p.md";
	let pending = false;
	const ctx = { mode: "tui", cwd: repo, ui, sessionManager: { getBranch: () => [{ type: "custom", customType: "handoff-plan", data: { path: activeFile } }] }, hasPendingMessages: () => pending };
	const settle = (mode = "tui") => handlers.agent_before_settle({ entries: [], outcome: "completed", context: { llmMessages: [] } }, { ...ctx, mode });
	let n = 1;
	const change = () => writeFileSync(join(repo, "a.txt"), `${++n}\n`);

	try {
		handlers.before_agent_start({}, ctx);
		planFile("x", " ");
		change();
		assert.equal(await settle("print"), undefined, "print mode is gated only under the eval");
		process.env.PI_EVAL = "1";
		assert.equal(await settle("json"), undefined, "json never, even under the eval");
		assert.deepEqual(calls, []);

		// A ticked step whose check fails goes back to the model, with the command and its output's tail; no review.
		const back = await settle("print");
		assert.equal(back.continue, true);
		assert.equal(back.entries[0].customType, "plan-checks");
		const content = back.entries[0].content;
		assert.match(content, /harness ran the checks[\s\S]*untick \(\[ \]\)[\s\S]*`check-1` exited 1:\n```\nx+END-1\n```[\s\S]*full report on their request/);
		assert.doesNotMatch(content, /x{2000}/, "only the tail");
		assert.deepEqual(calls, ["check-1"]);
		assert.deepEqual(widgets, ["Running the plan's checks…"]);
		assert.deepEqual(logged.map((e) => [e.customType, e.results.map((r: any) => [r.command, r.ok, r.exitCode])]), [["plan-checks", [["check-1", false, 1]]]]);
		assert.equal(reviewCount(), 0);
		delete process.env.PI_EVAL;

		assert.equal(await settle(), undefined, "nothing changed since");
		assert.match(notices.at(-1)!, /plan checks still fail and nothing changed since; unreviewed/);
		assert.equal(calls.length, 1);

		// Fixed, the check passes and the review runs.
		outcomes["check-1"] = { out: "ok", code: 0 };
		change();
		assert.equal(await settle(), undefined);
		assert.deepEqual(calls, ["check-1", "check-1"]);
		assert.equal(reviewCount(), 1);

		// The next prompt ticks the last step: step 1 ticked before it is not re-run, and the criteria run, deduped.
		handlers.before_agent_start({}, ctx);
		calls.length = 0;
		planFile("x", "x");
		change();
		const crit = await settle();
		assert.equal(crit.continue, true);
		assert.match(crit.entries[0].content, /and its success criteria[\s\S]*`crit` exited 2:\n```\ncrit failed\n```/);
		assert.doesNotMatch(crit.entries[0].content, /`check-2` exited/);
		assert.deepEqual(calls, ["check-2", "crit"]);
		assert.equal(reviewCount(), 1);

		// Three failing rounds, then a further change warns and goes to the review.
		change();
		assert.equal((await settle()).continue, true);
		change();
		assert.equal((await settle()).continue, true);
		assert.equal(calls.length, 6);
		change();
		assert.equal(await settle(), undefined);
		assert.match(notices.at(-2)!, /checks already ran 3 rounds/);
		assert.deepEqual(notices.at(-1), "review: fine");
		assert.equal(calls.length, 6);
		assert.equal(reviewCount(), 2);

		// A second plan started after the first was finished, with the same step numbers: its ticks are all new, so its checks run.
		handlers.before_agent_start({}, ctx); // p.md: both steps ticked at the start
		activeFile = "docs/plans/q.md";
		writeFileSync(join(repo, "docs/plans/q.md"), "- [x] 1. one - files: a.txt - check: `q-1`\n- [x] 2. two - files: a.txt - check: `q-2`\n\n## Success criteria\n- `q-crit`\n");
		for (const c of ["q-1", "q-2", "q-crit"]) outcomes[c] = { out: "ok", code: 0 };
		calls.length = 0;
		change();
		assert.equal(await settle(), undefined);
		assert.deepEqual(calls, ["q-1", "q-2", "q-crit"]);

		// With no code change, switching to a plan with as many ticks, or moving a tick, is still a change.
		// r.md exists before the prompt starts, so the repository snapshot does not change.
		writeFileSync(join(repo, "docs/plans/r.md"), "- [x] 1. one - files: a.txt - check: `r-1`\n- [x] 2. two - files: a.txt - check: `r-2`\n- [ ] 3. three - files: a.txt - check: `r-3`\n\n## Success criteria\n- `r-crit`\n");
		handlers.before_agent_start({}, ctx); // q.md: both ticked
		activeFile = "docs/plans/r.md";
		for (const c of ["r-1", "r-2", "r-3", "r-crit"]) outcomes[c] = { out: "ok", code: 0 };
		calls.length = 0;
		assert.equal(await settle(), undefined);
		assert.deepEqual(calls, ["r-1", "r-2"], "another plan with the same tick count, no code change");
		writeFileSync(join(repo, "docs/plans/r.md"), "- [x] 1. one - files: a.txt - check: `r-1`\n- [ ] 2. two - files: a.txt - check: `r-2`\n- [x] 3. three - files: a.txt - check: `r-3`\n\n## Success criteria\n- `r-crit`\n");
		calls.length = 0;
		assert.equal(await settle(), undefined);
		assert.deepEqual(calls, ["r-1", "r-3"], "a tick moved from step 2 to step 3, same count, no code change");

		// A steer (Enter) queued during the checks stops them before the next command; the round is not counted or logged,
		// and the next settle runs them all.
		const rPlan = (two: string, three: string) =>
			writeFileSync(join(repo, "docs/plans/r.md"), `- [x] 1. one - files: a.txt - check: \`r-1\`\n- [${two}] 2. two - files: a.txt - check: \`r-2\`\n- [${three}] 3. three - files: a.txt - check: \`r-3\`\n\n## Success criteria\n- \`r-crit\`\n`);
		handlers.before_agent_start({}, ctx); // r.md: steps 1 and 3 ticked
		rPlan("x", "x");
		calls.length = 0;
		const planChecks = () => logged.filter((e) => e.customType === "plan-checks").length;
		const entries = planChecks();
		const reviewed = reviewCount();
		const mock = seam.exec;
		seam.exec = async (...args) => {
			handlers.input({ type: "input", text: "next", source: "interactive", streamingBehavior: "steer" }, ctx);
			pending = true;
			return mock(...args);
		};
		assert.equal(await settle(), undefined);
		assert.deepEqual(calls, ["r-2"]);
		assert.equal(planChecks(), entries, "no plan-checks entry");
		assert.equal(reviewCount(), reviewed, "no review");
		seam.exec = mock;
		pending = false;
		calls.length = 0;
		assert.equal(await settle(), undefined, "no further change, the checks still run");
		assert.deepEqual(calls, ["r-2", "r-crit"]);
		assert.equal(reviewCount(), reviewed + 1);

		// A failing round at F, then passing checks at P whose review Esc stops: back at F, the failure still holds.
		rPlan("x", " ");
		handlers.before_agent_start({}, ctx); // r.md: steps 1 and 2 ticked
		outcomes["r-3"] = { out: "r-3 failed", code: 1 };
		rPlan("x", "x");
		change();
		const atF = n;
		assert.equal((await settle()).continue, true);
		outcomes["r-3"] = { out: "ok", code: 0 };
		change();
		writeFileSync(slow, "");
		const p = settle();
		await until(() => reviewCount() === reviewed + 2);
		pending = true;
		esc!("\x1b");
		assert.equal(await p, undefined);
		pending = false;
		rmSync(slow);
		writeFileSync(join(repo, "a.txt"), `${atF}\n`);
		assert.equal(await settle(), undefined);
		assert.match(notices.at(-1)!, /plan checks still fail and nothing changed since; unreviewed/);
		assert.equal(reviewCount(), reviewed + 2);

		// Enter while the last check runs, which ends before the poll sees it: the steer still goes first, with no review
		// and no plan-checks entry, and the next settle reruns the round and reviews.
		rPlan("x", " ");
		handlers.before_agent_start({}, ctx); // r.md: steps 1 and 2 ticked
		rPlan("x", "x");
		change();
		calls.length = 0;
		const before = planChecks();
		seam.exec = async (...args) => {
			if (args[0] === "r-crit") {
				handlers.input({ type: "input", text: "next", source: "interactive", streamingBehavior: "steer" }, ctx);
				pending = true;
			}
			return mock(...args);
		};
		assert.equal(await settle(), undefined);
		assert.deepEqual(calls, ["r-3", "r-crit"]);
		assert.equal(reviewCount(), reviewed + 2, "no review");
		assert.equal(planChecks(), before, "no plan-checks entry");
		assert.deepEqual(sent, []);
		seam.exec = mock;
		pending = false;
		calls.length = 0;
		assert.equal(await settle(), undefined);
		assert.deepEqual(calls, ["r-3", "r-crit"]);
		assert.equal(reviewCount(), reviewed + 3);

		// Tab while a check runs waits: the command is held through a poll and not aborted, the round runs in full and is reviewed.
		rPlan("x", " ");
		handlers.before_agent_start({}, ctx); // r.md: steps 1 and 2 ticked
		rPlan("x", "x");
		change();
		calls.length = 0;
		const beforeTab = planChecks();
		let held: boolean | undefined;
		seam.exec = async (command, cwd, options) => {
			if (held === undefined) {
				handlers.input({ type: "input", text: "next", source: "interactive", streamingBehavior: "followUp" }, ctx);
				pending = true;
				await new Promise((r) => setTimeout(r, 700));
				held = !!options.signal?.aborted;
			}
			return mock(command, cwd, options);
		};
		assert.equal(await settle(), undefined);
		assert.equal(held, false, "a follow-up does not abort the running check");
		assert.deepEqual(calls, ["r-3", "r-crit"]);
		assert.equal(planChecks(), beforeTab + 1, "one plan-checks entry");
		assert.equal(reviewCount(), reviewed + 4, "the review ran");
		assert.equal(notices.at(-1), "review: fine");
		seam.exec = mock;
		pending = false;

		// A failing check with a follow-up (Tab) waiting: the failure reaches the model first, and the follow-up in the next call.
		rPlan("x", " ");
		handlers.before_agent_start({}, ctx); // r.md: steps 1 and 2 ticked
		rPlan("x", "x");
		change();
		outcomes["r-3"] = { out: "r-3 failed", code: 1 };
		const reviewsBefore = reviewCount();
		seam.exec = async (...args) => {
			handlers.input({ type: "input", text: "next", source: "interactive", streamingBehavior: "followUp" }, ctx);
			pending = true;
			return mock(...args);
		};
		const failed = await settle();
		assert.equal(failed.continue, true);
		assert.equal(reviewCount(), reviewsBefore, "no review after a failing round");
		assert.deepEqual(sent, []);
		assert.deepEqual((await modelCalls("followUp", sent, failed.entries)).map((c) => c.at(-1)!.slice(0, 30)), ["The harness ran the checks of ", "next"]);
		seam.exec = mock;
		pending = false;
		outcomes["r-3"] = { out: "ok", code: 0 };

		// Esc during the checks stops them, on the first command and on the last: the round is not logged or reviewed,
		// and the next settle reruns it. With a message queued, the Esc is consumed, as in the review.
		for (const at of ["r-3", "r-crit"]) {
			rPlan("x", " ");
			handlers.before_agent_start({}, ctx); // r.md: steps 1 and 2 ticked
			rPlan("x", "x");
			change();
			calls.length = 0;
			const entries = planChecks();
			const reviews = reviewCount();
			let consumed: unknown;
			let aborted: boolean | undefined;
			// runCheck catches a throw, so what the check saw is asserted after the settle.
			seam.exec = async (command, cwd, options) => {
				if (command !== at) return mock(command, cwd, options);
				calls.push(command);
				if (at === "r-crit") handlers.input({ type: "input", text: "next", source: "interactive", streamingBehavior: "steer" }, ctx);
				pending = at === "r-crit";
				if (pending) await until(() => !!options.signal?.aborted); // the queued steer alone stops the running check
				consumed = esc!("\x1b");
				aborted = options.signal?.aborted;
				return { exitCode: null };
			};
			assert.equal(await settle(), undefined);
			assert.equal(aborted, true, "Esc aborts the running check");
			assert.deepEqual(consumed, at === "r-crit" ? { consume: true } : undefined);
			assert.deepEqual(calls, at === "r-3" ? ["r-3"] : ["r-3", "r-crit"]);
			assert.equal(planChecks(), entries, "no plan-checks entry");
			assert.equal(reviewCount(), reviews, "no review");
			assert.equal(esc, undefined, "the listener is gone");
			seam.exec = mock;
			pending = false;
			calls.length = 0;
			assert.equal(await settle(), undefined, "no further change, the checks still run");
			assert.deepEqual(calls, ["r-3", "r-crit"]);
			assert.equal(planChecks(), entries + 1);
			assert.equal(reviewCount(), reviews + 1);
		}
		assert.ok(cwds.every((c) => c === repo), "plans in ctx.cwd run their checks there");

		// A plan in an unrelated repo, not a checkout of ctx.cwd's: no checks, no review, no git there (snapshot runs git
		// unsandboxed in the root, and that repo's .git may be writable); the turn warns and goes unreviewed.
		const other = mkdtempSync(join(tmpdir(), "review-gate-other-"));
		execFileSync("git", ["init", "-q"], { cwd: other });
		writeFileSync(join(other, "a.txt"), "1\n");
		execFileSync("git", ["add", "."], { cwd: other });
		execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "init"], { cwd: other });
		mkdirSync(join(other, "docs/plans"), { recursive: true });
		handlers.before_agent_start({}, ctx); // r.md: all ticked
		activeFile = join(other, "docs/plans/w.md");
		writeFileSync(activeFile, "- [x] 1. one - files: a.txt - check: `w-1`\n- [ ] 2. two - files: a.txt - check: `w-2`\n");
		outcomes["w-1"] = { out: "ok", code: 0 };
		calls.length = 0;
		cwds.length = 0;
		const beforeOther = reviewCount();
		const elsewhere = (at: string) => new RegExp(`the plan ${at}/docs/plans/w\\.md is in another repository than ${repo}, so its checks and the review did not run`);
		let noticedOther = notices.length;
		assert.equal(await settle(), undefined);
		assert.deepEqual(calls, []);
		assert.equal(reviewCount(), beforeOther);
		assert.match(notices.slice(noticedOther).join("\n"), elsewhere(other));
		const lastTask = () => readFileSync(log, "utf8").split("\n---\n").at(-2)!;
		const head = execFileSync("git", ["rev-parse", "HEAD"], { cwd: repo, encoding: "utf8" }).trim();

		// Back on the in-repo plan, with a change in ctx.cwd, the review stays there.
		activeFile = "docs/plans/r.md";
		change();
		assert.equal(await settle(), undefined);
		assert.equal(reviewCount(), beforeOther + 1);
		assert.equal(lastTask().split("\n", 1)[0], realpathSync(repo));
		assert.match(lastTask(), new RegExp(`git diff ${head}`));

		// A linked worktree of the repo, made mid-prompt, with its plan given relative to ctx.cwd: reviewed there,
		// from where its branch left the prompt's start, with the plan path relative to the worktree.
		const wt = join(realpathSync(mkdtempSync(join(tmpdir(), "review-gate-wt-"))), "wt");
		git("worktree", "add", "-q", wt);
		mkdirSync(join(wt, "docs/plans"), { recursive: true });
		writeFileSync(join(wt, "docs/plans/w.md"), "- [x] 1. one - files: a.txt - check: `w-1`\n- [ ] 2. two - files: a.txt - check: `w-2`\n");
		writeFileSync(join(wt, "a.txt"), "wt\n");
		execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qam", "wt"], { cwd: wt });
		activeFile = relative(repo, join(wt, "docs/plans/w.md"));
		assert.ok(activeFile.startsWith(".."));
		calls.length = 0;
		cwds.length = 0;
		assert.equal(await settle(), undefined);
		assert.deepEqual(calls, ["w-1"]);
		assert.deepEqual(cwds, [wt]);
		assert.equal(reviewCount(), beforeOther + 2);
		assert.equal(lastTask().split("\n", 1)[0], wt);
		assert.match(lastTask(), new RegExp(`git diff ${head}`));
		assert.match(lastTask(), /follows the plan in docs\/plans\/w\.md\./);

		// A sibling worktree forked from a commit older than the prompt's start, switched to mid-prompt:
		// its review starts at the fork, not at the prompt's HEAD.
		const rev = (cwd: string) => execFileSync("git", ["rev-parse", "HEAD"], { cwd, encoding: "utf8" }).trim();
		const commit = (cwd: string, msg: string) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qam", msg], { cwd });
		const wPlan = (at: string) => {
			mkdirSync(join(at, "docs/plans"), { recursive: true });
			writeFileSync(join(at, "docs/plans/w.md"), "- [x] 1. one - files: a.txt - check: `w-1`\n- [ ] 2. two - files: a.txt - check: `w-2`\n");
			writeFileSync(join(at, "a.txt"), "wt\n");
			commit(at, "wt");
		};
		const old = head;
		change();
		commit(repo, "newer");
		const newer = rev(repo);
		activeFile = "docs/plans/r.md";
		handlers.before_agent_start({}, ctx); // r.md: all ticked, so the prompt starts in ctx.cwd at `newer`
		const sib = join(realpathSync(mkdtempSync(join(tmpdir(), "review-gate-sib-"))), "sib");
		git("worktree", "add", "-q", "-b", "sib", sib, old);
		wPlan(sib);
		activeFile = join(sib, "docs/plans/w.md");
		calls.length = 0;
		cwds.length = 0;
		const beforeSib = reviewCount();
		assert.equal(await settle(), undefined);
		assert.deepEqual(calls, ["w-1"]);
		assert.deepEqual(cwds, [sib]);
		assert.equal(reviewCount(), beforeSib + 1);
		assert.equal(lastTask().split("\n", 1)[0], sib);
		assert.match(lastTask(), new RegExp(`git diff ${old}`));
		assert.doesNotMatch(lastTask(), new RegExp(`git diff ${newer}`));

		// Esc during the checks with nothing queued ends the run. The next prompt, with no edit of its own, reruns those
		// checks and reviews from the stopped run's base, so the commit made in that run is still in the diff.
		activeFile = "docs/plans/r.md";
		rPlan("x", " ");
		handlers.before_agent_start({}, ctx); // r.md: steps 1 and 2 ticked
		const cutBase = rev(repo);
		rPlan("x", "x");
		change();
		commit(repo, "cut run");
		calls.length = 0;
		const beforeCut = reviewCount();
		seam.exec = async (command, cwd, options) => {
			if (command !== "r-3") return mock(command, cwd, options);
			calls.push(command);
			esc!("\x1b");
			return { exitCode: null };
		};
		assert.equal(await settle(), undefined);
		assert.deepEqual(calls, ["r-3"]);
		assert.equal(reviewCount(), beforeCut);
		seam.exec = mock;
		handlers.before_agent_start({}, ctx); // the next prompt: r.md all ticked, and nothing changes after it
		calls.length = 0;
		assert.equal(await settle(), undefined);
		assert.deepEqual(calls, ["r-3", "r-crit"], "the stopped checks run again");
		assert.equal(reviewCount(), beforeCut + 1);
		assert.match(lastTask(), new RegExp(`git diff ${cutBase}`));

		// A worktree nested under ctx.cwd (`git worktree add .worktrees/feature`, ignored as such trees usually are), made
		// mid-prompt: its checks and review run there, from its fork commit.
		writeFileSync(join(repo, ".gitignore"), ".worktrees/\n");
		handlers.before_agent_start({}, ctx); // r.md: all ticked
		const fork = rev(repo);
		git("worktree", "add", "-q", ".worktrees/feature");
		const nested = join(realpathSync(repo), ".worktrees/feature");
		wPlan(nested);
		activeFile = ".worktrees/feature/docs/plans/w.md";
		calls.length = 0;
		cwds.length = 0;
		const beforeNested = reviewCount();
		assert.equal(await settle(), undefined);
		assert.deepEqual(calls, ["w-1"]);
		assert.deepEqual(cwds, [nested]);
		assert.equal(reviewCount(), beforeNested + 1);
		assert.equal(lastTask().split("\n", 1)[0], nested);
		assert.match(lastTask(), new RegExp(`git diff ${fork}`));
		assert.match(lastTask(), /follows the plan in docs\/plans\/w\.md\./);

		// Esc during the checks of a worktree first used mid-prompt, nothing queued: the carried base keeps its repository,
		// so the next prompt reviews the sibling from its fork, not from the main tip the stopped run started at.
		const escOn = (at: string) =>
			(seam.exec = async (command, cwd, options) => {
				if (command !== at) return mock(command, cwd, options);
				calls.push(command);
				esc!("\x1b");
				return { exitCode: null };
			});
		activeFile = "docs/plans/r.md";
		const forkAt = rev(repo);
		change();
		commit(repo, "main only");
		const mainTip = rev(repo);
		handlers.before_agent_start({}, ctx); // r.md: all ticked, so the prompt starts in ctx.cwd at `mainTip`
		const sib2 = join(realpathSync(mkdtempSync(join(tmpdir(), "review-gate-sib2-"))), "sib2");
		git("worktree", "add", "-q", "--detach", sib2, forkAt);
		wPlan(sib2);
		activeFile = join(sib2, "docs/plans/w.md");
		calls.length = 0;
		const beforeSib2 = reviewCount();
		escOn("w-1");
		assert.equal(await settle(), undefined);
		assert.deepEqual(calls, ["w-1"]);
		assert.equal(reviewCount(), beforeSib2);
		seam.exec = mock;
		handlers.before_agent_start({}, ctx); // the next prompt, on the sibling's plan
		calls.length = 0;
		cwds.length = 0;
		assert.equal(await settle(), undefined);
		assert.deepEqual(calls, ["w-1"], "the stopped checks run again");
		assert.deepEqual(cwds, [sib2]);
		assert.equal(reviewCount(), beforeSib2 + 1);
		assert.equal(lastTask().split("\n", 1)[0], sib2);
		assert.match(lastTask(), new RegExp(`git diff ${forkAt}`));
		assert.doesNotMatch(lastTask(), new RegExp(`git diff ${mainTip}`));

		// The same with the unrelated repo's plan: no check runs for Esc to stop, so nothing is carried, and the next
		// prompt on that plan again warns and goes unreviewed.
		activeFile = "docs/plans/r.md";
		handlers.before_agent_start({}, ctx); // r.md: all ticked
		activeFile = join(other, "docs/plans/w.md");
		writeFileSync(join(other, "a.txt"), "other\n");
		calls.length = 0;
		const beforeOther2 = reviewCount();
		escOn("w-1");
		noticedOther = notices.length;
		assert.equal(await settle(), undefined);
		assert.deepEqual(calls, []);
		assert.match(notices.slice(noticedOther).join("\n"), elsewhere(other));
		seam.exec = mock;
		handlers.before_agent_start({}, ctx); // the next prompt, on the other repo's plan
		calls.length = 0;
		noticedOther = notices.length;
		assert.equal(await settle(), undefined);
		assert.deepEqual(calls, []);
		assert.equal(reviewCount(), beforeOther2);
		assert.match(notices.slice(noticedOther).join("\n"), elsewhere(other));

		// A repo `git init`ed under ctx.cwd, and a nested worktree whose .git file points at a gitdir outside ctx.cwd's .git
		// (same common dir), are not linked worktrees of ctx.cwd's repo: no checks, no review, and the warning.
		const freshPlan = (at: string) => {
			mkdirSync(join(at, "docs/plans"), { recursive: true });
			writeFileSync(join(at, "docs/plans/w.md"), "- [x] 1. one - files: a.txt - check: `w-1`\n- [ ] 2. two - files: a.txt - check: `w-2`\n");
			writeFileSync(join(at, "a.txt"), "wt\n");
			execFileSync("git", ["add", "."], { cwd: at });
			commit(at, "w");
		};
		const inner = join(realpathSync(repo), ".worktrees/inner");
		mkdirSync(inner, { recursive: true });
		execFileSync("git", ["init", "-q"], { cwd: inner });
		freshPlan(inner);
		git("worktree", "add", "-q", ".worktrees/redir");
		const redir = join(realpathSync(repo), ".worktrees/redir");
		const away = join(realpathSync(mkdtempSync(join(tmpdir(), "review-gate-gitdir-"))), "redir");
		renameSync(join(realpathSync(repo), ".git/worktrees/redir"), away);
		writeFileSync(join(away, "commondir"), `${join(realpathSync(repo), ".git")}\n`);
		writeFileSync(join(redir, ".git"), `gitdir: ${away}\n`);
		wPlan(redir);
		const commonDir = (cwd: string) => execFileSync("git", ["rev-parse", "--path-format=absolute", "--git-common-dir"], { cwd, encoding: "utf8" }).trim();
		assert.equal(commonDir(redir), commonDir(repo), "the redirected worktree still shares ctx.cwd's common dir");
		for (const at of [inner, redir]) {
			activeFile = "docs/plans/r.md";
			handlers.before_agent_start({}, ctx); // r.md: all ticked
			activeFile = join(at, "docs/plans/w.md");
			calls.length = 0;
			cwds.length = 0;
			const before = reviewCount();
			noticedOther = notices.length;
			assert.equal(await settle(), undefined);
			assert.deepEqual(calls, [], at);
			assert.equal(reviewCount(), before);
			assert.match(notices.slice(noticedOther).join("\n"), elsewhere(at));
		}

		// A linked worktree on an orphan branch shares no commit with the prompt's start: its checks run there, and the
		// turn warns and goes unreviewed.
		activeFile = "docs/plans/r.md";
		handlers.before_agent_start({}, ctx); // r.md: all ticked
		const orph = join(realpathSync(mkdtempSync(join(tmpdir(), "review-gate-orph-"))), "orph");
		git("worktree", "add", "-q", "--orphan", "-b", "orph", orph);
		freshPlan(orph);
		activeFile = join(orph, "docs/plans/w.md");
		calls.length = 0;
		cwds.length = 0;
		const beforeOrph = reviewCount();
		const noticed = notices.length;
		assert.equal(await settle(), undefined);
		assert.deepEqual(calls, ["w-1"]);
		assert.deepEqual(cwds, [orph]);
		assert.match(notices.slice(noticed).join("\n"), /shares no commit with the prompt's start[\s\S]*unreviewed/);
		assert.equal(reviewCount(), beforeOrph);

		// Esc during the last step's check, nothing queued, then prompts interrupted before their checks (no settle, or a
		// settle that did not complete): the stopped round is still carried, so the prompt that completes reruns it and
		// reviews from the stopped run's base.
		activeFile = "docs/plans/r.md";
		rPlan("x", " ");
		handlers.before_agent_start({}, ctx); // r.md: steps 1 and 2 ticked
		const stoppedBase = rev(repo);
		rPlan("x", "x");
		change();
		commit(repo, "stopped run");
		calls.length = 0;
		const beforeStopped = reviewCount();
		escOn("r-3");
		assert.equal(await settle(), undefined);
		assert.deepEqual(calls, ["r-3"]);
		assert.equal(reviewCount(), beforeStopped);
		seam.exec = mock;
		handlers.before_agent_start({}, ctx); // interrupted, no settle
		handlers.before_agent_start({}, ctx); // interrupted, its settle did not complete
		assert.equal(await handlers.agent_before_settle({ entries: [], outcome: "aborted", context: { llmMessages: [] } }, ctx), undefined);
		assert.deepEqual(calls, ["r-3"]);
		handlers.before_agent_start({}, ctx); // completes, with nothing changed after it
		calls.length = 0;
		assert.equal(await settle(), undefined);
		assert.deepEqual(calls, ["r-3", "r-crit"], "the stopped checks run again");
		assert.equal(reviewCount(), beforeStopped + 1);
		assert.match(lastTask(), new RegExp(`git diff ${stoppedBase}`));

		// Esc during step 3's check, nothing queued, then the next prompt unticks step 3: no check is left, so the carried
		// round is dropped, and a later prompt that changes nothing is not reviewed again.
		rPlan("x", " ");
		handlers.before_agent_start({}, ctx); // r.md: steps 1 and 2 ticked
		rPlan("x", "x");
		change();
		calls.length = 0;
		const beforeUntick = reviewCount();
		escOn("r-3");
		assert.equal(await settle(), undefined);
		assert.deepEqual(calls, ["r-3"]);
		assert.equal(reviewCount(), beforeUntick);
		seam.exec = mock;
		handlers.before_agent_start({}, ctx); // carries step 3
		rPlan("x", " ");
		calls.length = 0;
		assert.equal(await settle(), undefined);
		assert.deepEqual(calls, [], "the stopped step is unticked: nothing to check");
		assert.equal(reviewCount(), beforeUntick + 1);
		handlers.before_agent_start({}, ctx); // nothing changes after it
		assert.equal(await settle(), undefined);
		assert.deepEqual(calls, []);
		assert.equal(reviewCount(), beforeUntick + 1, "the carried round is gone");

		// A failing check on r.md, then a switch to an open plan with nothing ticked and a change: reviewed, and the ALLOW's
		// comments send the model back; the unchanged settle after them does not say r.md's checks still fail.
		handlers.before_agent_start({}, ctx); // r.md: steps 1 and 2 ticked
		outcomes["r-3"] = { out: "r-3 failed", code: 1 };
		rPlan("x", "x");
		change();
		assert.equal((await settle()).continue, true);
		outcomes["r-3"] = { out: "ok", code: 0 };
		writeFileSync(join(repo, "docs/plans/b.md"), "- [ ] 1. one - files: a.txt - check: `b-1`\n");
		activeFile = "docs/plans/b.md";
		change();
		writeFileSync(withNotes, "");
		calls.length = 0;
		const beforeB = reviewCount();
		const noticedB = notices.length;
		assert.equal((await settle()).entries[0].customType, "review-notes");
		rmSync(withNotes);
		assert.deepEqual(calls, []);
		assert.equal(reviewCount(), beforeB + 1);
		assert.equal(await settle(), undefined);
		assert.equal(reviewCount(), beforeB + 1);
		assert.doesNotMatch(notices.slice(noticedB).join("\n"), /plan checks still fail/);
		activeFile = "docs/plans/r.md";

		// A session in a linked worktree whose plan is in the repo's primary checkout: checks and review run there.
		ctx.cwd = wt;
		const primary = realpathSync(repo);
		const mPlan = (one: string) => writeFileSync(join(repo, "docs/plans/m.md"), `- [${one}] 1. one - files: a.txt - check: \`m-1\`\n- [ ] 2. two - files: a.txt - check: \`m-2\`\n`);
		mPlan(" ");
		activeFile = join(primary, "docs/plans/m.md");
		outcomes["m-1"] = { out: "ok", code: 0 };
		handlers.before_agent_start({}, ctx); // m.md: nothing ticked
		const primaryHead = rev(repo);
		mPlan("x");
		change();
		calls.length = 0;
		cwds.length = 0;
		const beforePrimary = reviewCount();
		assert.equal(await settle(), undefined);
		assert.deepEqual(calls, ["m-1"]);
		assert.deepEqual(cwds, [primary]);
		assert.equal(reviewCount(), beforePrimary + 1);
		assert.equal(lastTask().split("\n", 1)[0], primary);
		assert.match(lastTask(), new RegExp(`git diff ${primaryHead}`));
		assert.match(lastTask(), /follows the plan in docs\/plans\/m\.md\./);
	} finally {
		rmSync(slow, { force: true });
		seam.exec = saved.exec;
		process.argv[1] = saved.argv1!;
		restore("PI_CODING_AGENT_DIR", saved.agentDir);
		restore("PI_EVAL", saved.eval);
	}
});

test("the snapshot changes when an already-untracked file is edited, and not for an ignored one", () => {
	const repo = mkdtempSync(join(tmpdir(), "review-gate-snap-"));
	const run = (...args: string[]) => execFileSync("git", args, { cwd: repo });
	run("init", "-q");
	writeFileSync(join(repo, ".gitignore"), "ignored.txt\n");
	run("add", ".");
	run("-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "init");
	writeFileSync(join(repo, "new.txt"), "1\n");
	const before = snapshot(repo);
	writeFileSync(join(repo, "new.txt"), "2\n");
	assert.notEqual(snapshot(repo), before, "a fix confined to a new file is a change");
	const after = snapshot(repo);
	writeFileSync(join(repo, "ignored.txt"), "x\n");
	assert.equal(snapshot(repo), after);
});

test("the run log keeps the latest calls and says how many it dropped", () => {
	const call = (i: number, output?: string) => [
		{ role: "assistant", content: [{ type: "toolCall", id: `c${i}`, name: "bash", arguments: { command: `step ${i}` } }], timestamp: 5 },
		...(output ? [{ role: "toolResult", toolCallId: `c${i}`, toolName: "bash", content: [{ type: "text", text: output }], isError: false, timestamp: 5 }] : []),
	];
	const short = Array.from({ length: 70 }, (_, i) => call(i)).flat() as any;
	assert.match(runLog(short, 5), /^\[10 earlier calls not shown\]\nbash step 10 \[no result\]\n[\s\S]*bash step 69 \[no result\]$/);
	assert.equal(runLog(short, 6), "", "calls from before the run start are left out");
	const loud = runLog(Array.from({ length: 60 }, (_, i) => call(i, "y".repeat(500))).flat() as any, 5);
	assert.ok(loud.length <= 8100, `the log stays near its cap (${loud.length})`);
	assert.match(loud, /^\[\d+ earlier calls not shown\]\n[\s\S]*bash step 59 \[ok\] → y{300}$/);
});

// Keep this test last: it sets review-gate.ts's module-level readOnlyFails, which sends every later review in this
// process to a copy. Its detector and retry-budget scenarios use fresh, query-qualified module instances instead.
test("an unavailable read-only sandbox discards the attempt and reviews a validated disposable copy until restart; no copy possible leaves the turn unreviewed", async () => {
	const gitKeys = ["GIT_DIR", "GIT_WORK_TREE", "GIT_CONFIG_COUNT", "GIT_CONFIG_KEY_0", "GIT_CONFIG_VALUE_0"];
	const saved: Record<string, string | undefined> = Object.fromEntries(["PI_CODING_AGENT_DIR", "PI_SANDBOX", ...gitKeys].map((k) => [k, process.env[k]]));
	const savedArgv1 = process.argv[1];
	const restore = (k: string) => (saved[k] === undefined ? delete process.env[k] : (process.env[k] = saved[k]));
	process.env.PI_CODING_AGENT_DIR = mkdtempSync(join(tmpdir(), "review-gate-agent-"));
	const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" });
	const commit = (cwd: string) => git(cwd, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "c");
	const newRepo = (prefix: string) => {
		const r = mkdtempSync(join(tmpdir(), prefix));
		git(r, "init", "-q");
		writeFileSync(join(r, "a.txt"), "1\n");
		git(r, "add", ".");
		commit(r);
		return r;
	};
	const repo = newRepo("review-gate-copy-");
	const source = realpathSync(repo);
	writeFileSync(join(repo, ".gitignore"), "ignored.txt\n");
	writeFileSync(join(repo, ".hidden"), "h\n");
	mkdirSync(join(repo, "sub"));
	writeFileSync(join(repo, "sub", "b.txt"), "b\n");
	git(repo, "add", ".");
	commit(repo);
	writeFileSync(join(repo, "ignored.txt"), "i\n");

	// The reviewer's pi: logs where and how it ran, waits while `slow` exists, then acts as the next mode in `script`
	// (a queue), or, with none left, as `broken` when read-only and the `broken` file exists, else `allow`.
	const dir = mkdtempSync(join(tmpdir(), "fake-pi-"));
	const log = join(dir, "runs.jsonl");
	const slow = join(dir, "slow");
	const broken = join(dir, "broken");
	const script = join(dir, "script.json");
	process.argv[1] = join(dir, "pi.mjs");
	writeFileSync(
		process.argv[1],
		`import { appendFileSync, existsSync, readFileSync, readdirSync, realpathSync, statSync, writeFileSync } from "node:fs";
		import { execFileSync } from "node:child_process";
		import { dirname, resolve } from "node:path";
		const g = (...a) => { try { return execFileSync("git", a, { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim(); } catch { return null; } };
		const ro = process.env.PI_SANDBOX_READONLY === "1";
		const queue = existsSync(${JSON.stringify(script)}) ? JSON.parse(readFileSync(${JSON.stringify(script)}, "utf8")) : [];
		const mode = queue.length ? queue.shift() : ro && existsSync(${JSON.stringify(broken)}) ? "broken" : "allow";
		if (existsSync(${JSON.stringify(script)})) writeFileSync(${JSON.stringify(script)}, JSON.stringify(queue));
		const top = realpathSync(g("rev-parse", "--show-toplevel"));
		const enc = dirname(top);
		appendFileSync(${JSON.stringify(log)}, JSON.stringify({
			cwd: process.cwd(), ro, sandbox: process.env.PI_SANDBOX ?? null, gitEnv: Object.keys(process.env).filter((k) => k.startsWith("GIT_")),
			diff: execFileSync("git", ["diff", "HEAD"], { encoding: "utf8" }), top, enc, encMode: statSync(enc).mode & 0o777, files: readdirSync(top),
			gitDir: realpathSync(resolve(g("rev-parse", "--git-dir"))), commonDir: realpathSync(resolve(g("rev-parse", "--git-common-dir"))), mode, task: process.argv.at(-1),
		}) + "\\n");
		const end = Date.now() + 120_000;
		while (existsSync(${JSON.stringify(slow)}) && Date.now() < end) await new Promise((r) => setTimeout(r, 50));
		const say = (message) => console.log(JSON.stringify({ type: "message_end", message }));
		const tool = (text, isError) => say({ role: "toolResult", toolCallId: "b", toolName: "bash", content: [{ type: "text", text }], isError });
		if (mode === "broken" || mode === "broken-none") tool(${JSON.stringify(START_FAILED)} + ", so bash and the file tools are blocked: ripgrep (rg) not found.", true);
		if (mode === "notstarted") tool(${JSON.stringify(NOT_STARTED)} + " (no session_start, or the session ended).", true);
		if (mode === "printed") tool(${JSON.stringify(START_FAILED)} + "\\n" + ${JSON.stringify(NOT_STARTED)}, false); // a grep that found both
		const text = { broken: "BLOCK: could not read the diff", notstarted: "BLOCK: could not read the diff", "broken-none": "UNAVAILABLE OUTPUT", none: "no verdict here" }[mode] ?? "ALLOW: fine";
		say({ role: "assistant", content: [{ type: "text", text }], stopReason: "stop" });`,
	);
	const runs = (): any[] => (existsSync(log) ? readFileSync(log, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l)) : []);
	const inSource = (p: string) => p === source || p.startsWith(source + "/");

	// Extraction is asked, and fails, for every output with no verdict line.
	const extracted: string[] = [];
	const modelRegistry = {
		find: (provider: string, id: string) => ({ provider, id }),
		hasConfiguredAuth: () => true,
		complete: async (_model: any, context: any) => {
			extracted.push(context.messages[0].content);
			throw new Error("openai down");
		},
	};
	// One gate instance with its entries, notices, statuses and widget first lines.
	const gate = (factory: (pi: any) => void) => {
		const handlers: Record<string, any> = {};
		const logged: any[] = [];
		const notices: string[] = [];
		const statuses: Record<string, string | undefined> = {};
		const widgetLines: string[] = [];
		let esc: ((data: string) => any) | undefined;
		factory({ appendEntry: (customType: string, data: any) => logged.push({ customType, ...data }), on: (event: string, h: any) => (handlers[event] = h), registerCommand: () => {}, registerTool: () => {}, sendMessage: () => {} });
		const ui = { theme: { fg: (_c: string, t: string) => t }, setStatus: (k: string, t?: string) => (statuses[k] = t), setWidget: (_k: string, lines?: string[]) => lines && widgetLines.push(lines[0]!), notify: (m: string) => notices.push(m), onTerminalInput: (h: any) => ((esc = h), () => (esc = undefined)) };
		const ctx = (cwd: string) => ({ mode: "tui", cwd, ui, sessionManager: { getBranch: () => [] }, hasPendingMessages: () => false, modelRegistry });
		const reviews = () => logged.filter((e) => e.customType === "review-gate").map((e) => [e.verdict, e.sandbox]);
		return {
			logged, notices, statuses, widgetLines, reviews,
			start: (cwd: string) => handlers.before_agent_start({}, ctx(cwd)),
			settle: (cwd: string) => handlers.agent_before_settle({ entries: [], outcome: "completed", context: { llmMessages: [] } }, ctx(cwd)),
			esc: (data: string) => esc!(data),
		};
	};
	let n = 1;
	const change = (cwd: string, file = "a.txt") => writeFileSync(join(cwd, file), `${++n}\n`);
	const g = gate(reviewGate);
	const locked = join(repo, "locked");

	try {
		// (a) A parent with the sandbox off still starts a read-only reviewer in the repository.
		process.env.PI_SANDBOX = "off";
		g.start(repo);
		change(repo);
		assert.equal(await g.settle(repo), undefined);
		let r = runs();
		assert.equal(r.length, 1);
		assert.equal(r[0].cwd, source);
		assert.equal(r[0].ro, true);
		assert.match(r[0].task, /Bash runs in a read-only sandbox/);
		assert.equal(g.notices.at(-1), "review: fine");

		// (b) The sandbox cannot start: the attempt is discarded, BLOCK and all, and a copy is reviewed with no sandbox.
		writeFileSync(broken, "");
		g.start(repo);
		change(repo);
		const diff = git(repo, "diff", "HEAD");
		let before = { runs: runs().length, logged: g.logged.length };
		assert.equal(await g.settle(repo), undefined, "the discarded attempt's BLOCK does not count");
		r = runs().slice(before.runs);
		assert.equal(r.length, 2);
		assert.deepEqual([r[0].cwd, r[0].ro], [source, true]);
		const c = r[1];
		assert.ok(!inSource(c.cwd) && c.cwd.startsWith(realpathSync(tmpdir()) + "/"), c.cwd);
		assert.deepEqual([c.ro, c.sandbox, c.diff], [false, "off", diff]);
		assert.equal(c.top, c.cwd);
		for (const p of [c.gitDir, c.commonDir]) assert.ok(p.startsWith(c.top + "/"), p);
		assert.equal(c.encMode, 0o700, "the enclosing directory stays private");
		assert.ok(c.files.includes(".hidden") && c.files.includes("ignored.txt"), c.files.join(" "));
		assert.ok(c.task.includes(`in \`${c.top}\`, a disposable copy of \`${source}\``), c.task);
		assert.match(c.task, /so `git diff [0-9a-f]{40}` works there/);
		assert.match(c.task, /`file:line` paths relative to the repository root/);
		assert.match(c.task, /this copy is not a security boundary/);
		assert.doesNotMatch(c.task, /Bash runs in a read-only sandbox/);
		assert.equal(g.notices.at(-1), "review: fine");
		assert.deepEqual(g.reviews().slice(-2), [["NONE", "unavailable"], ["ALLOW: fine", undefined]]);
		assert.equal(g.logged.length, before.logged + 2);
		assert.ok(g.widgetLines.some((l) => l.replace(/ (\d+m)?\d+s$/, "") === "GPT reviewing a copy of the changes (sandbox unavailable)…"), g.widgetLines.join("\n"));
		assert.equal(existsSync(c.cwd), false);
		assert.equal(existsSync(c.enc), false);

		// (c) Later reviews go straight to a copy, in the copied subdir.
		rmSync(broken);
		const sub = join(repo, "sub");
		g.start(sub);
		change(sub, "b.txt");
		before = { runs: runs().length, logged: g.logged.length };
		assert.equal(await g.settle(sub), undefined);
		r = runs().slice(before.runs);
		assert.equal(r.length, 1);
		assert.equal(r[0].ro, false);
		assert.ok(r[0].cwd.endsWith("/sub") && !inSource(r[0].cwd), r[0].cwd);
		assert.equal(existsSync(r[0].enc), false);

		// (d) Esc in copy mode stops the review and removes its copy.
		writeFileSync(slow, "");
		g.start(repo);
		change(repo);
		before = { runs: runs().length, logged: g.logged.length };
		const stopped = g.settle(repo);
		await until(() => runs().length > before.runs);
		const t = Date.now();
		assert.equal(g.esc("\x1b"), undefined);
		assert.equal(await stopped, undefined);
		assert.ok(Date.now() - t < 5000, "the settle returns promptly");
		assert.equal(g.logged.length, before.logged);
		assert.equal(runs().at(-1).ro, false);
		await until(() => !existsSync(runs().at(-1).enc));
		rmSync(slow);

		// (e) A copy that fails: no reviewer runs at all, and the warning says why.
		if (process.getuid?.() !== 0) {
			g.start(repo);
			writeFileSync(join(repo, ".gitignore"), "ignored.txt\nlocked\n");
			writeFileSync(locked, "x");
			chmodSync(locked, 0);
			change(repo);
			before = { runs: runs().length, logged: g.logged.length };
			assert.equal(await g.settle(repo), undefined);
			assert.equal(runs().length, before.runs);
			assert.equal(g.logged.length, before.logged, "no review-gate entry");
			assert.match(g.notices.at(-1)!, /sandbox is unavailable[\s\S]*copy could not be made[\s\S]*Permission denied[\s\S]*unreviewed[\s\S]*no unsandboxed reviewer was launched/);
			assert.equal(g.statuses.review, "unreviewed");
			chmodSync(locked, 0o600);
		}

		// (f) A linked worktree's git dir is outside its tree: refused.
		const wt = join(mkdtempSync(join(tmpdir(), "review-gate-wt-")), "wt");
		git(repo, "worktree", "add", "-q", wt, "-b", "wt");
		try {
			g.start(wt);
			change(wt);
			before = { runs: runs().length, logged: g.logged.length };
			assert.equal(await g.settle(wt), undefined);
			assert.equal(runs().length, before.runs);
			assert.equal(g.logged.length, before.logged);
			assert.match(g.notices.at(-1)!, /points at a git dir outside the tree/);
		} finally {
			git(repo, "worktree", "remove", "--force", wt);
		}

		// (g) A copy whose Git config or commondir still points at the source is refused, not repaired.
		const external = newRepo("review-gate-worktree-");
		git(external, "config", "core.worktree", realpathSync(external));
		const common = newRepo("review-gate-common-");
		writeFileSync(join(common, ".git", "commondir"), join(realpathSync(common), ".git") + "\n");
		try {
			for (const [fixture, offending] of [[external, /the copied Git working tree points outside the copy/], [common, /the copied --git-common-dir points outside the copy/]] as const) {
				g.start(fixture);
				change(fixture);
				before = { runs: runs().length, logged: g.logged.length };
				assert.equal(await g.settle(fixture), undefined);
				assert.equal(runs().length, before.runs, fixture);
				assert.equal(g.logged.length, before.logged);
				assert.match(g.notices.at(-1)!, offending);
			}
		} finally {
			git(external, "config", "--unset", "core.worktree");
			rmSync(join(common, ".git", "commondir"), { force: true });
		}

		// (h) Inherited Git location and config overrides reach neither the copy's discovery nor the reviewer.
		const decoy = newRepo("review-gate-decoy-");
		g.start(repo);
		change(repo);
		const expected = git(repo, "diff", "HEAD");
		Object.assign(process.env, { GIT_DIR: join(decoy, ".git"), GIT_WORK_TREE: decoy, GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "core.worktree", GIT_CONFIG_VALUE_0: decoy });
		try {
			before = { runs: runs().length, logged: g.logged.length };
			assert.equal(await g.settle(repo), undefined);
			r = runs().slice(before.runs);
			assert.equal(r.length, 1);
			assert.deepEqual([r[0].ro, r[0].gitEnv, r[0].diff], [false, [], expected]);
			assert.equal(r[0].top, r[0].cwd);
			assert.ok(!inSource(r[0].top) && !r[0].top.startsWith(realpathSync(decoy)), r[0].top);
			assert.ok(r[0].task.includes(`a disposable copy of \`${source}\``));
			assert.equal(g.notices.at(-1), "review: fine");
		} finally {
			gitKeys.forEach(restore);
		}

		// (i) Fresh module instances, each with its own readOnlyFails.
		const fresh = async (name: string) => gate((await import(`./review-gate.ts?${name}`)).default);
		const scripted = async (instance: ReturnType<typeof gate>, modes: string[]) => {
			writeFileSync(script, JSON.stringify(modes));
			instance.start(repo);
			change(repo);
			const from = runs().length;
			const settled = await instance.settle(repo);
			return { settled, runs: runs().slice(from) };
		};
		// NOT_STARTED in an error result is detected too.
		const notStarted = await fresh("not-started");
		let got = await scripted(notStarted, ["notstarted"]);
		assert.equal(got.settled, undefined);
		assert.deepEqual(got.runs.map((x) => x.ro), [true, false]);
		assert.deepEqual(notStarted.reviews(), [["NONE", "unavailable"], ["ALLOW: fine", undefined]]);
		// A successful result that merely prints either marker is not.
		const printed = await fresh("printed");
		got = await scripted(printed, ["printed"]);
		assert.deepEqual(got.runs.map((x) => x.ro), [true]);
		assert.deepEqual(printed.reviews(), [["ALLOW: fine", undefined]]);
		// No verdict, then an unavailable sandbox, then no verdict in the copy: three runs, never a fourth.
		const budget = await fresh("budget");
		extracted.length = 0;
		got = await scripted(budget, ["none", "broken-none", "none"]);
		assert.equal(got.settled, undefined);
		assert.deepEqual(got.runs.map((x) => [x.mode, x.ro]), [["none", true], ["broken-none", true], ["none", false]]);
		assert.deepEqual(budget.reviews(), [["NONE", undefined], ["NONE", "unavailable"], ["NONE", undefined]]);
		assert.match(budget.notices.at(-1)!, /gave no verdict/);
		assert.equal(budget.statuses.review, "unreviewed");
		assert.deepEqual(extracted, ["no verdict here", "no verdict here"], "the discarded attempt's output is never read for a verdict");
	} finally {
		if (existsSync(locked)) chmodSync(locked, 0o600);
		rmSync(slow, { force: true });
		process.argv[1] = savedArgv1!;
		Object.keys(saved).forEach(restore);
	}
});

test("decisionSkip and decisionTask: the free pre-filter, and the run's thinking as data", () => {
	const user = { role: "user", content: "어느 쪽이 좋을까?", timestamp: 1 };
	const reply = (text: string): any => ({ role: "assistant", content: [{ type: "text", text }], timestamp: 150 });
	const gate = (customType: string): any => ({ role: "custom", customType, content: "x", display: true, timestamp: 150 });
	const asks = reply("Two options.\n\n1번으로 할까요?");
	assert.equal(decisionSkip([user, asks] as any), undefined);
	assert.equal(decisionSkip([user, reply("Shall I?\n\nDone.")] as any), "no question");
	assert.equal(decisionSkip([user, { role: "assistant", content: [{ type: "toolCall", id: "t", name: "read", arguments: {} }], timestamp: 150 }] as any), "no reply");
	for (const t of ["review-notes", "review-gate", "plan-checks"]) assert.equal(decisionSkip([user, gate(t), asks] as any), "after a gate message", t);
	assert.equal(decisionSkip([user, gate("plan-first"), asks] as any), undefined, "plan-first is not a gate message");

	const messages: any[] = [
		user,
		{ role: "assistant", content: [{ type: "thinking", thinking: "OLD THOUGHT" }], timestamp: 50 },
		{ role: "assistant", content: [{ type: "thinking", thinking: "first block" }, { type: "thinking", thinking: "second block" }, { type: "text", text: "Two options.\n\n1번으로 할까요?" }], timestamp: 150 },
	];
	const task = decisionTask({ messages, since: 100 });
	assert.doesNotMatch(task, /OLD THOUGHT/, "thinking from before the run is left out");
	assert.match(task, /<reasoning-([0-9a-f]{8})>\nfirst block\n\nsecond block\n<\/reasoning-\1>/);
	assert.match(task, /<user-messages-([0-9a-f]{8})>\nLatest user message:\n어느 쪽이 좋을까\?\n<\/user-messages-\1>/);
	assert.match(task, /<reply-([0-9a-f]{8})>\nTwo options\.\n\n1번으로 할까요\?\n<\/reply-\1>/);
	assert.match(decisionTask({ messages: [user, asks], since: 100 }), /<reasoning-[0-9a-f]{8}>\n\(none\)\n/);
});

test("a no-change reply that asks the user something gets one decision check, shown without a turn", async () => {
	const savedArgv1 = process.argv[1];
	process.env.PI_CODING_AGENT_DIR = mkdtempSync(join(tmpdir(), "review-gate-agent-"));
	const repo = mkdtempSync(join(tmpdir(), "review-gate-repo-"));
	const run = (...args: string[]) => execFileSync("git", args, { cwd: repo });
	run("init", "-q");
	writeFileSync(join(repo, "a.txt"), "1\n");
	run("add", ".");
	run("-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "init");

	const handlers: Record<string, any> = {};
	const logged: any[] = [];
	reviewGate({ appendEntry: (customType: string, data: any) => logged.push({ customType, ...data }), on: (event: string, handler: any) => (handlers[event] = handler), registerCommand: () => {}, registerTool: () => {} } as any);
	const statuses: Record<string, string | undefined> = {};
	let esc: ((data: string) => any) | undefined;
	const ui = { theme: { fg: (_color: string, text: string) => text }, setStatus: (key: string, text?: string) => (statuses[key] = text), setWidget: () => {}, notify: () => {}, onTerminalInput: (h: any) => ((esc = h), () => (esc = undefined)) };
	let queued = false;
	const asked: any[] = [];
	const gapsCall = (args: any, extra: any = {}) => ({ type: "toolCall", id: "g", name: "gaps", arguments: args, ...extra });
	const item = { gap: "샌드박스를 끈 경우가 빠졌습니다", evidence: "Detecting that failure is tricky" };
	let completion: (options: any) => any = () => ({ role: "assistant", stopReason: "toolUse", content: [gapsCall({ items: [item] })], usage: { cost: { total: 0.001 } } });
	const modelRegistry = {
		find: (provider: string, id: string) => ({ provider, id }),
		hasConfiguredAuth: () => true,
		complete: async (model: any, context: any, options: any) => (asked.push({ model, context, options }), completion(options)),
	};
	const ctx = { mode: "tui", cwd: repo, ui, modelRegistry, sessionManager: { getBranch: () => [] }, hasPendingMessages: () => queued };
	const later = Date.now() + 3_600_000;
	const turn = (ts: number, reply: string, between: any[] = []) => [
		{ role: "user", content: "어느 쪽이 좋을까?", timestamp: ts },
		...between,
		{ role: "assistant", content: [{ type: "thinking", thinking: "Detecting that failure is tricky" }], timestamp: later },
		{ role: "assistant", content: [{ type: "text", text: `두 가지가 있습니다.\n\n${reply}` }], timestamp: later },
	];
	const assistant = { role: "assistant", content: [{ type: "text", text: "done" }] };
	const settle = (contextMessages: any[]) => handlers.agent_before_settle({ entries: [], outcome: "completed", context: { llmMessages: [assistant], contextMessages } }, ctx);

	try {
		handlers.before_agent_start({}, ctx);
		const first = turn(1, "1번으로 할까요?");
		const shown = await settle(first);
		assert.equal(shown.continue, undefined, "no turn runs on it");
		assert.deepEqual(shown.entries.map((e: any) => [e.type, e.customType, e.display]), [["custom_message", "decision-gaps", true]]);
		assert.match(shown.entries[0].content, /샌드박스를 끈 경우[\s\S]*Evidence: Detecting/);
		assert.equal(asked.length, 1);
		assert.equal(asked[0].model.id, "gpt-6.1-terra");
		assert.equal(asked[0].context.tools[0].name, "gaps");
		assert.equal(asked[0].context.tools[0], GAPS);
		assert.equal(asked[0].context.systemPrompt, DECISION);
		assert.equal(asked[0].options.reasoningEffort, "low");
		assert.equal(asked[0].options.cacheRetention, "none");
		assert.equal(asked[0].options.maxRetries, 1);
		const task = asked[0].context.messages[0].content;
		for (const t of ["Detecting that failure is tricky", "어느 쪽이 좋을까?", "1번으로 할까요?"]) assert.ok(task.includes(t), t);
		assert.equal(logged.at(-1).customType, "decision-check");
		assert.equal(logged.at(-1).items.length, 1);
		assert.equal(logged.at(-1).error, undefined);
		assert.equal(statuses.decision, undefined, "the status is cleared");
		assert.equal(esc, undefined, "the listener is gone");

		assert.equal(await settle(first), undefined, "once per user message");
		assert.equal(asked.length, 1);

		assert.equal(await settle(turn(2, "Done?\n\nAll set.")), undefined, "no question in the last paragraph");
		assert.equal(asked.length, 1);
		let ts = 3;
		for (const t of ["review-notes", "review-gate", "plan-checks"]) {
			assert.equal(await settle(turn(ts++, "1번으로 할까요?", [{ role: "custom", customType: t, content: "x", display: true, timestamp: later }])), undefined, t);
			assert.equal(asked.length, 1, t);
		}

		completion = () => ({ role: "assistant", stopReason: "toolUse", content: [gapsCall({ items: [] })] });
		assert.equal(await settle(turn(ts++, "1번?")), undefined, "no gaps, nothing shown");
		assert.deepEqual(logged.at(-1).items, []);
		assert.equal(logged.at(-1).error, undefined);

		const malformed = [
			[gapsCall({ items: [item] }), gapsCall({ items: [item] })],
			[{ type: "toolCall", id: "v", name: "verdict", arguments: { items: [item] } }],
			[gapsCall({ items: [item, item, item, item] })],
			[gapsCall({ items: [{ gap: "x" }] })],
			[gapsCall({ items: [item] }, { argumentsError: true })],
		];
		for (const content of malformed) {
			completion = () => ({ role: "assistant", stopReason: "toolUse", content });
			const calls = asked.length;
			assert.equal(await settle(turn(ts++, "1번?")), undefined);
			assert.equal(asked.length, calls + 1);
			assert.equal(logged.at(-1).error, "malformed");
			assert.equal(logged.at(-1).items, undefined);
		}

		completion = () => {
			throw new Error("openai down");
		};
		assert.equal(await settle(turn(ts++, "1번?")), undefined);
		assert.equal(logged.at(-1).error, "openai down");

		// A message queued meanwhile, or Esc, stops the check.
		const hang = (options: any) => new Promise((_resolve, reject) => options.signal.addEventListener("abort", () => reject(new Error("aborted"))));
		completion = hang;
		let calls = asked.length;
		let t0 = Date.now();
		const q = settle(turn(ts++, "1번?"));
		await until(() => asked.length === calls + 1);
		queued = true;
		assert.equal(await q, undefined);
		assert.ok(Date.now() - t0 < 5000, "a queued message stops it promptly");
		assert.equal(logged.at(-1).error, "stopped");
		queued = false;

		calls = asked.length;
		t0 = Date.now();
		const e = settle(turn(ts++, "1번?"));
		await until(() => asked.length === calls + 1 && esc !== undefined);
		assert.equal(esc!("\x1b"), undefined, "pi's own Esc runs too");
		assert.equal(await e, undefined);
		assert.ok(Date.now() - t0 < 5000);
		assert.equal(logged.at(-1).error, "stopped");

		calls = asked.length;
		queued = true;
		assert.equal(await settle(turn(ts++, "1번?")), undefined, "queued at the start");
		assert.equal(asked.length, calls);
		queued = false;

		// A run that changed something gets the review instead.
		const dir = mkdtempSync(join(tmpdir(), "fake-pi-"));
		const log = join(dir, "tasks.log");
		process.argv[1] = join(dir, "pi.mjs");
		writeFileSync(
			process.argv[1],
			`import { appendFileSync } from "node:fs";
			appendFileSync(${JSON.stringify(log)}, "task\\n---\\n");
			console.log(JSON.stringify({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "ALLOW: fine" }], stopReason: "stop" } }));`,
		);
		completion = () => ({ role: "assistant", stopReason: "toolUse", content: [gapsCall({ items: [item] })] });
		calls = asked.length;
		writeFileSync(join(repo, "a.txt"), "2\n");
		assert.equal(await settle(turn(ts++, "1번으로 할까요?")), undefined);
		assert.equal(readFileSync(log, "utf8").split("\n---\n").length - 1, 1, "the review ran");
		assert.equal(asked.length, calls, "and no gaps call");
	} finally {
		process.argv[1] = savedArgv1!;
	}
});

test("checkDecision without openai auth makes no call and says why", async () => {
	const registry = { find: () => ({}), hasConfiguredAuth: () => false, complete: async () => assert.fail("no call") };
	assert.deepEqual(await checkDecision(registry as any, "task", new AbortController().signal), { error: "no openai/gpt-6.1-terra auth" });
});
