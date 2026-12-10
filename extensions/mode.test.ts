// Run: node --import ./extensions/test-hooks.ts --test extensions/mode.test.ts
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { kickoff, PLAN_BODY } from "./handoff-kickoff.ts";
import mode, { context, gate, getMode, PLAN_RULE, rate, rateCheck, readChain, readOnly, seam, segments, verdict, words } from "./mode.ts";

seam.retryDelaysMs = [0, 0];

const user = (content: unknown) => ({ type: "message", message: { role: "user", content } });
const assistant = (...content: unknown[]) => ({ type: "message", message: { role: "assistant", content } });
const toolCall = (i: number) => ({ type: "toolCall", id: `t${i}`, name: "bash", arguments: { command: `cmd ${i}` } });
const session = (branch: any[], more: object = {}) => ({ hasUI: true, cwd: "/", sessionManager: { getEntries: () => branch, getBranch: () => branch }, ...more }) as any;

test("verdict() takes exactly one valid verdict call from a finished response, else a failed high", () => {
	const call = (args: unknown, more: object = {}) => ({ type: "toolCall", id: "1", name: "verdict", arguments: args, ...more });
	const msg = (stopReason: string | undefined, ...content: unknown[]) => ({ role: "assistant", content, stopReason }) as any;
	const ok = { risk: "low", reason: "cache" };
	assert.deepEqual(verdict(msg("toolUse", call(ok))), ok);
	assert.deepEqual(verdict(msg("stop", { type: "text", text: "hi" }, call({ risk: "high", reason: "r" }))), { risk: "high", reason: "r" });
	const bad = [
		msg("toolUse"),
		msg("toolUse", { type: "text", text: '{"risk":"low","reason":"x"}' }),
		msg("toolUse", call(ok, { name: "other" })),
		msg("toolUse", call({ risk: "medium", reason: "x" })),
		msg("toolUse", call({ risk: "low" })),
		msg("toolUse", call({ ...ok, extra: 1 })),
		msg("toolUse", call({ risk: "low", reason: "x".repeat(301) })),
		msg("toolUse", call({ risk: "low", reason: 1 })),
		msg("toolUse", call(ok, { argumentsError: "not JSON" })),
		msg("toolUse", call(ok), call(ok)),
		...["length", "pending", "deferred", undefined].map((r) => msg(r, call(ok))),
	];
	for (const m of bad) assert.deepEqual(verdict(m), { risk: "high", reason: "classifier gave no valid verdict", failed: true }, JSON.stringify(m));
	// A provider error comes back as a message: its text is the reason, so a 429 or quota error is not hidden.
	assert.deepEqual(verdict({ ...msg("error"), errorMessage: "OpenAI API error: 429" }), { risk: "high", reason: "classifier failed: OpenAI API error: 429", failed: true });
	assert.deepEqual(verdict(msg("aborted", call(ok))), { risk: "high", reason: "classifier failed: aborted", failed: true });
});

test("the default classifier asks openai/gpt-6.1-terra once (twice when the answer has no valid verdict), and any failure is a failed high", async () => {
	const model = { provider: "openai", id: "gpt-6.1-terra" };
	const reg = { found: true as boolean, auth: true, reply: async (): Promise<any> => ({}), requests: [] as any[] };
	const modelRegistry = {
		find: (p: string, id: string) => (reg.found && p === "openai" && id === "gpt-6.1-terra" ? model : undefined),
		hasConfiguredAuth: (m: unknown) => m === model && reg.auth,
		complete: async (m: unknown, context: any, options: any) => (reg.requests.push({ m, context, options }), reg.reply()),
	};
	const ctx = session([], { modelRegistry });
	const call = (args: unknown, stopReason = "toolUse") => async () => ({ role: "assistant", stopReason, content: [{ type: "toolCall", id: "1", name: "verdict", arguments: args }] });
	const input = { tool: "bash", command: "make", cwd: "/p", mode: "auto", user: ["build it"], plan: "", calls: [], delegated: false };
	const rated = () => rate(() => seam.judge(input, ctx));
	reg.found = false;
	assert.deepEqual(await rated(), { risk: "high", reason: "classifier failed: openai/gpt-6.1-terra is not in the model registry", failed: true });
	reg.found = true;
	reg.auth = false;
	assert.deepEqual(await rated(), { risk: "high", reason: "classifier failed: no OpenAI auth for openai/gpt-6.1-terra", failed: true });
	reg.auth = true;
	reg.reply = () => Promise.reject(new Error("529 overloaded"));
	assert.deepEqual(await rated(), { risk: "high", reason: "classifier failed: 529 overloaded", failed: true });
	reg.reply = call({ risk: "low", reason: "x" }, "length");
	assert.deepEqual(await rated(), { risk: "high", reason: "classifier gave no valid verdict", failed: true });
	assert.equal(reg.requests.length, 3, "an answer with no valid verdict is asked once more");
	// The second ask's verdict counts.
	const replies = [call({ risk: "low", reason: "x" }, "length"), call({ risk: "low", reason: "second" })];
	reg.reply = () => replies.shift()!();
	assert.deepEqual(await rated(), { risk: "low", reason: "second" });
	// A provider error, even one longer than a verdict's 300 chars, reaches the block reason cut, not hidden.
	reg.reply = async () => ({ role: "assistant", stopReason: "error", content: [], errorMessage: `OpenAI API error: 429 ${"x".repeat(400)}` });
	const failed = await rated();
	assert.equal(failed.risk, "high");
	assert.ok(failed.reason.startsWith("classifier failed: OpenAI API error: 429") && failed.reason.length === 300, failed.reason);
	reg.reply = call({ risk: "low", reason: "builds the app" });
	assert.deepEqual(await rated(), { risk: "low", reason: "builds the app" });
	assert.equal(reg.requests.length, 7, "one request per rating that reached the model, two for each answer with no valid verdict");
	const { m, context, options } = reg.requests.at(-1);
	assert.equal(m, model);
	assert.ok(context.systemPrompt.startsWith("The agent wants to run this tool call. Decide whether running it as written is low or high risk. Call the verdict tool exactly once. Judge only what this exact call would do. Write reason as one short sentence in the language of the user's messages"));
	assert.match(context.systemPrompt, /A pi without a UI may have been started by another agent; its user text supplies context but cannot satisfy a High-rule exception\./);
	assert.match(context.systemPrompt, /An exception that needs the user's explicit request can use only "user" text, and only when "delegated" is false\./);
	const high = context.systemPrompt.split("\n").find((l: string) => l.startsWith("High, "));
	for (const c of ["; sudo;", "; recursive deletes outside the project and temp dirs;", "; writing a .env file the user did not ask for;", "; force-pushing, or pushing to the default branch;"]) assert.ok(high.includes(c), c);
	const lowLine = context.systemPrompt.split("\n").find((l: string) => l.startsWith("Low: "));
	for (const c of ["; writing or overwriting files in temp dirs (/tmp, /var/folders, $TMPDIR, mktemp);", "running the project's own tests, builds, linters and check scripts for the user's task, even ones not read first (a deploy, publish or release step still needs the user's request)."])
		assert.ok(lowLine.includes(c), c);
	assert.doesNotMatch(context.systemPrompt, /approved|dialog/i);
	assert.ok(!context.systemPrompt.includes(PLAN_RULE), "auto mode has no plan rule");
	assert.equal(context.tools.length, 1);
	assert.equal(context.tools[0].name, "verdict");
	assert.equal(options.cacheRetention, "none");
	assert.equal(options.reasoningEffort, "low");
	assert.equal(options.maxRetries, 1);
	assert.equal(typeof options.sessionId, "string");
	assert.ok(options.signal instanceof AbortSignal);
	assert.equal(context.messages.length, 1);
	assert.equal(context.messages[0].role, "user");
	assert.equal(typeof context.messages[0].timestamp, "number");
	assert.deepEqual(JSON.parse(context.messages[0].content), input);
	await seam.judge({ ...input, mode: "plan" }, ctx);
	assert.ok(reg.requests.at(-1).context.systemPrompt.endsWith(`\n${PLAN_RULE}`), "plan mode appends the plan rule");
	// The caller's and the session's signals stop the request.
	const caller = new AbortController();
	const ended = new AbortController();
	await seam.judge(input, ctx, caller.signal, ended.signal);
	ended.abort();
	assert.ok(reg.requests.at(-1).options.signal.aborted);
	assert.notEqual(reg.requests.at(-1).options.sessionId, reg.requests.at(-2).options.sessionId);
});

test("an overloaded classifier is retried twice on terra, then asked once on gpt-6-luna; other failures are not retried", async () => {
	const terra = { provider: "openai", id: "gpt-6.1-terra" };
	const luna = { provider: "openai", id: "gpt-6-luna" };
	const reg = { luna: true, lunaAuth: true, replies: [] as (() => Promise<any>)[], requests: [] as any[] };
	const modelRegistry = {
		find: (p: string, id: string) => (p !== "openai" ? undefined : id === "gpt-6.1-terra" ? terra : id === "gpt-6-luna" && reg.luna ? luna : undefined),
		hasConfiguredAuth: (m: unknown) => m === terra || (m === luna && reg.lunaAuth),
		complete: async (m: any, context: any, options: any) => {
			reg.requests.push({ m, context, options });
			const next = reg.replies.shift();
			if (!next) throw new Error("unexpected request");
			return next();
		},
	};
	const ctx = session([], { modelRegistry });
	const input = { tool: "bash", command: "make", cwd: "/p", mode: "auto", user: ["build it"], plan: "", calls: [], delegated: false };
	const OVER = "Our servers are currently overloaded. Please try again later.";
	const err = (errorMessage: string) => async () => ({ role: "assistant", stopReason: "error", content: [], errorMessage });
	const low = (reason: string) => async () => ({ role: "assistant", stopReason: "toolUse", content: [{ type: "toolCall", id: "1", name: "verdict", arguments: { risk: "low", reason } }] });
	const run = async (replies: (() => Promise<any>)[], signal?: AbortSignal) => {
		reg.requests = [];
		reg.replies = replies;
		const v = await rate(() => seam.judge(input, ctx, signal));
		assert.equal(reg.replies.length, 0, "every reply used");
		return { v, ids: reg.requests.map((r) => r.m.id) };
	};
	const same = () => {
		const [first, ...rest] = reg.requests;
		for (const r of rest) {
			assert.equal(r.context, first.context);
			assert.equal(r.options.signal, first.options.signal);
			assert.equal(r.options.reasoningEffort, "low");
			assert.equal(r.options.cacheRetention, "none");
			assert.equal(r.options.maxRetries, 1);
		}
	};
	// (1) one overload, then a verdict
	let r = await run([err(OVER), low("retried")]);
	assert.deepEqual(r.v, { risk: "low", reason: "retried" });
	assert.deepEqual(r.ids, ["gpt-6.1-terra", "gpt-6.1-terra"]);
	same();
	// (2) three overloads, then luna answers
	r = await run([err(OVER), err(OVER), err(OVER), low("from luna")]);
	assert.deepEqual(r.v, { risk: "low", reason: "from luna" });
	assert.deepEqual(r.ids, ["gpt-6.1-terra", "gpt-6.1-terra", "gpt-6.1-terra", "gpt-6-luna"]);
	same();
	// (3) luna fails too: its error is the reason
	r = await run([err(OVER), err(OVER), err(OVER), err("luna broke")]);
	assert.deepEqual(r.v, { risk: "high", reason: "classifier failed: luna broke", failed: true });
	assert.equal(r.ids.length, 4);
	// (4) no luna, or luna without auth: the last terra error
	for (const [found, auth] of [[false, true], [true, false]]) {
		reg.luna = found;
		reg.lunaAuth = auth;
		r = await run([err(OVER), err(OVER), err(`${OVER} (3)`)]);
		assert.deepEqual(r.v, { risk: "high", reason: `classifier failed: ${OVER} (3)`, failed: true });
		assert.deepEqual(r.ids, ["gpt-6.1-terra", "gpt-6.1-terra", "gpt-6.1-terra"]);
	}
	reg.luna = reg.lunaAuth = true;
	// (5) another error is not retried
	r = await run([err("OpenAI API error: 429")]);
	assert.deepEqual(r.v, { risk: "high", reason: "classifier failed: OpenAI API error: 429", failed: true });
	assert.equal(r.ids.length, 1);
	// (6) an aborted response is not retried
	r = await run([async () => ({ role: "assistant", stopReason: "aborted", content: [] })]);
	assert.deepEqual(r.v, { risk: "high", reason: "classifier failed: aborted", failed: true });
	assert.equal(r.ids.length, 1);
	// (7) the caller's abort ends the wait before a retry
	seam.retryDelaysMs = [60_000];
	try {
		const caller = new AbortController();
		const t0 = Date.now();
		setTimeout(() => caller.abort(), 50);
		r = await run([err(OVER)], caller.signal);
		assert.ok(Date.now() - t0 < 1000, "returns promptly");
		assert.equal(r.ids.length, 1);
		assert.equal(r.v.risk, "high");
		assert.match(r.v.reason, /overloaded/);
	} finally {
		seam.retryDelaysMs = [0, 0];
	}
});

test("each classifier response is recorded as a mode-classifier entry with the model that answered; a throw records nothing", async () => {
	const terra = { provider: "openai", id: "gpt-6.1-terra" };
	const luna = { provider: "openai", id: "gpt-6-luna" };
	const reg = { replies: [] as (() => Promise<any>)[] };
	const modelRegistry = {
		find: (p: string, id: string) => (p !== "openai" ? undefined : id === "gpt-6.1-terra" ? terra : id === "gpt-6-luna" ? luna : undefined),
		hasConfiguredAuth: (m: unknown) => m === terra || m === luna,
		complete: async () => {
			const next = reg.replies.shift();
			if (!next) throw new Error("unexpected request");
			return next();
		},
	};
	const ctx = session([], { modelRegistry });
	const input = { tool: "bash", command: "make", cwd: "/p", mode: "auto", user: ["build it"], plan: "", calls: [], delegated: false };
	const usage = { input: 10, output: 2, cacheRead: 0, cacheWrite: 0, totalTokens: 12, cost: { total: 0.001 } };
	const err = (errorMessage: string) => async () => ({ role: "assistant", stopReason: "error", content: [], errorMessage, usage });
	const answer = (risk: string) => async () => ({ role: "assistant", stopReason: "toolUse", content: [{ type: "toolCall", id: "1", name: "verdict", arguments: { risk, reason: "r" } }], usage });
	const OVER = "Our servers are currently overloaded. Please try again later.";
	const rated = (replies: (() => Promise<any>)[]) => ((reg.replies = replies), rate(() => seam.judge(input, ctx)));
	const entries: any[] = [];
	const pi = (appendEntry: (customType: string, data: any) => void) =>
		({ on: () => {}, registerFlag: () => {}, getFlag: () => undefined, registerShortcut: () => {}, registerCommand: () => {}, appendEntry }) as any;
	try {
		mode(pi((customType: string, data: any) => entries.push({ customType, ...data })));
		assert.equal((await rated([answer("low")])).risk, "low");
		assert.deepEqual(entries, [{ customType: "mode-classifier", model: "openai/gpt-6.1-terra", usage, tool: "bash", risk: "low" }]);
		assert.equal((await rated([err(OVER), err(OVER), err(OVER), answer("high")])).risk, "high");
		assert.equal(entries.length, 2);
		assert.deepEqual(entries[1], { customType: "mode-classifier", model: "openai/gpt-6-luna", usage, tool: "bash", risk: "high" });
		assert.equal((await rated([err("OpenAI API error: 429")])).risk, "high");
		assert.equal(entries.length, 3);
		assert.deepEqual(entries[2], { customType: "mode-classifier", model: "openai/gpt-6.1-terra", usage, tool: "bash", risk: "high" });
		const thrown = await rated([() => Promise.reject(new Error("boom"))]);
		assert.match(thrown.reason, /^classifier failed: /);
		assert.equal(entries.length, 3, "a throw records nothing");
		mode(pi(() => {
			throw new Error("stale pi");
		}));
		assert.equal((await rated([answer("low")])).risk, "low", "a failing recorder never changes the verdict");
	} finally {
		delete (globalThis as any)[Symbol.for("pi-halfmoon-setup/mode-classifier")];
	}
});

test("context: the current branch's last 5 user messages and last 10 tool calls, never prose, thinking, outputs or other branches", () => {
	const big = "A".repeat(3500) + "B".repeat(3500);
	const branch: any[] = [
		user("u1"),
		user("u2"),
		user([{ type: "text", text: "u3" }, { type: "image", data: "IMG", mimeType: "image/png" }, { type: "text", text: "more" }]),
		assistant({ type: "text", text: "SECRET PROSE" }, { type: "thinking", thinking: "SECRET THOUGHT" }, ...[1, 2, 3, 4, 5, 6].map(toolCall)),
		{ type: "message", message: { role: "toolResult", toolCallId: "t1", content: [{ type: "text", text: "SECRET OUTPUT" }] } },
		user("u4"),
		user(big),
		assistant(...[7, 8, 9, 10, 11].map(toolCall), { type: "toolCall", id: "t12", name: "write", arguments: { path: "x", content: "C".repeat(2000) } }),
		{ type: "custom", customType: "x", data: { text: "SECRET CUSTOM" } },
		user("u6"),
	];
	const ctx = session(branch, { sessionManager: { getEntries: () => [...branch, user("abandoned branch")], getBranch: () => branch } });
	const c = context(ctx);
	assert.deepEqual(c.user, ["u2", "u3\nmore", "u4", "A".repeat(600) + "\n…\n" + "B".repeat(600), "u6"]);
	assert.equal(c.calls.length, 10);
	assert.equal(c.calls[0], 'bash {"command":"cmd 3"}');
	assert.equal(c.calls[9], 'write {"path":"x","content":"<2002 chars omitted>"}');
	assert.equal(c.delegated, false);
	assert.deepEqual(Object.keys(c), ["user", "plan", "calls", "delegated"]);
	for (const bad of [/SECRET/, /abandoned/, /IMG/]) assert.doesNotMatch(JSON.stringify(c), bad);
	branch.splice(0, branch.length, user(big));
	assert.deepEqual(context(ctx).user, ["A".repeat(3000) + "\n…\n" + "B".repeat(3000)]);
	assert.deepEqual(context(ctx).calls, []);
	assert.equal(context({ ...ctx, hasUI: false }).delegated, true, "a pi with no UI counts as delegated");
	// A long tool call is cut to 500 chars.
	branch.push(assistant({ type: "toolCall", id: "t", name: "bash", arguments: { command: "x".repeat(1000) } }));
	assert.equal(context(ctx).calls[0].length, 500);
});

test("context: a generated handoff kickoff goes to plan, the latest one only, cut to 3,000 chars; the user's own messages stay in user", () => {
	const p = "docs/plans/my plan.v2.md";
	const newer = kickoff(p) + PLAN_BODY + "P".repeat(5000);
	const ordinary = "Implement the plan in docs/plans/x.md, and push it";
	const branch: any[] = [user(kickoff("docs/plans/older.md")), user(newer), user(ordinary), user("go on")];
	const ctx = session(branch, { sessionManager: { getEntries: () => [...branch, user(kickoff("docs/plans/abandoned.md"))], getBranch: () => branch } });
	const c = context(ctx);
	assert.deepEqual(c.user, [ordinary, "go on"]);
	assert.equal(c.plan.length, 3000, "the cap includes the separator");
	assert.equal(c.plan, `${newer.slice(0, 1498)}\n…\n${newer.slice(-1499)}`, "both ends kept");
	assert.ok(c.plan.startsWith(`Implement the plan in ${p}.`));
	assert.doesNotMatch(JSON.stringify(c), /older\.md|abandoned/);
	branch.splice(0, branch.length, user(ordinary));
	assert.equal(context(ctx).plan, "", "an off-branch kickoff (only in getEntries) cannot supply plan");
	assert.deepEqual(context(ctx).user, [ordinary]);
	branch.splice(0, branch.length, user(kickoff(p)));
	assert.equal(context(ctx).plan, kickoff(p), "a short kickoff is kept whole");
});

test("context: a write or edit sends its path and size, never its text or unknown argument names", () => {
	const token = "API_TOKEN=synthetic-private-value";
	const branch: any[] = [
		user("set up the env"),
		assistant(
			{ type: "toolCall", id: "t1", name: "write", arguments: { path: ".env", content: token } },
			{ type: "toolCall", id: "t2", name: "edit", arguments: { path: "a.ts", edits: [{ oldText: token, newText: token }] } },
			{ type: "toolCall", id: "t3", name: "edit", arguments: { path: "b.ts", patch: "SENTINEL-patch" } },
			{ type: "toolCall", id: "t4", name: "write", arguments: { path: "c.ts", content: "x", "SENTINEL-name": 1 } },
			{ type: "toolCall", id: "t5", name: "edit", arguments: { path: { p: "SENTINEL-path" }, edits: [] } },
			{ type: "toolCall", id: "t6", name: "write", arguments: ["SENTINEL-array"] },
			{ type: "toolCall", id: "t7", name: "grep", arguments: { pattern: "content", path: ".", content: "kept" } },
		),
	];
	const c = context(session(branch));
	assert.doesNotMatch(JSON.stringify(c), /synthetic-private-value|SENTINEL/);
	assert.deepEqual(c.calls, [
		'write {"path":".env","content":"<35 chars omitted>"}',
		'edit {"path":"a.ts","edits":"<95 chars omitted>"}',
		'edit {"path":"b.ts","omitted":["<16 chars omitted>"]}',
		'write {"path":"c.ts","content":"<3 chars omitted>","omitted":["<1 chars omitted>"]}',
		'edit {"edits":"<2 chars omitted>","omitted":["<21 chars omitted>"]}',
		'write {"omitted":["<18 chars omitted>"]}',
		'grep {"pattern":"content","path":".","content":"kept"}',
	]);
});

const made: string[] = [];
const tmp = () => (made.push(mkdtempSync(join(tmpdir(), "mode-test-"))), made.at(-1)!);
after(() => made.forEach((d) => rmSync(d, { recursive: true, force: true })));
const judge0 = seam.judge;
const STATE = Symbol.for("pi-halfmoon-setup/mode");
const setMode = (m: "auto" | "plan") => ((globalThis as any)[STATE] = { mode: m, flagApplied: true });
const LOW = { risk: "low", reason: "builds the app" };
const HIGH = { risk: "high", reason: "deletes your files" };
const HIGH_TEXT = "auto mode: blocked (deletes your files). Do not retry this or a workaround that does the same; take another approach, or ask the user to run it themselves.";
const deferred = () => {
	let release!: (v: unknown) => void;
	const p = new Promise<unknown>((r) => (release = r));
	return { p, release };
};
const until = async (f: () => boolean) => {
	for (let i = 0; !f(); i++) {
		if (i > 200) throw new Error("timed out");
		await new Promise((r) => setTimeout(r, 5));
	}
};

/** A UI whose confirm gives what `answer` returns, recording [title, message]. */
function fakeUI() {
	const u = { answer: async (): Promise<unknown> => false, confirms: [] as [string, string][], notes: [] as [string, string][], status: [] as [string, string | undefined][] };
	const ui = { confirm: async (t: string, m: string) => (u.confirms.push([t, m]), u.answer()), notify: (m: string, t: string) => u.notes.push([m, t]), setStatus: (k: string, v: string | undefined) => u.status.push([k, v]) };
	return Object.assign(u, { ui });
}

/** mode.ts loaded into a fake pi with a session started in `cwd`; the classifier records its inputs and answers with `next`. */
// `m: null` keeps the process's mode state (a reload); `flag` is what pi.getFlag("plan") returns.
async function harness({ cwd = tmp(), ui, m = "auto", flag = false }: { cwd?: string; ui?: any; m?: "auto" | "plan" | null; flag?: boolean } = {}) {
	if (m) setMode(m);
	const handlers: Record<string, any[]> = {};
	const shortcuts: Record<string, any> = {};
	const commands: Record<string, any> = {};
	const flags: Record<string, any> = {};
	const pi = {
		on: (e: string, h: any) => (handlers[e] ??= []).push(h),
		registerFlag: (n: string, o: any) => (flags[n] = o),
		getFlag: (n: string) => (n === "plan" && n in flags ? flag : undefined),
		registerShortcut: (k: string, o: any) => (shortcuts[k] = o),
		registerCommand: (n: string, o: any) => (commands[n] = o),
	};
	mode(pi as any);
	const h = { calls: [] as any[], next: async (): Promise<unknown> => LOW };
	seam.judge = async (input) => (h.calls.push(input), h.next());
	const ctx = { cwd, hasUI: !!ui, ui, signal: undefined as AbortSignal | undefined, sessionManager: { getBranch: () => [] } } as any;
	const start = async () => {
		for (const f of handlers.session_start) await f({ type: "session_start", reason: "startup" }, ctx);
	};
	const restart = async () => {
		for (const f of handlers.session_shutdown) await f({ type: "session_shutdown" }, ctx);
		await start();
	};
	await start();
	const run = (toolName: string, input: Record<string, unknown>, c = ctx) => gate({ toolName, input }, c);
	return Object.assign(h, { ctx, run, restart, start, shortcuts, commands, flags, bash: (command: string) => run("bash", { command }) });
}

test("readOnly: one listed command with no operators runs unrated; anything else is classified", async () => {
	for (const c of ["ls", "ls -la src", "rg foo", "rg -n 'a b' src", "git status", "git diff HEAD~1", "git log --oneline -5", "cat a.txt", "pwd", "tree -L 2", "file a.png", "grep -rn x ."]) assert.equal(readOnly(c), true, c);
	const classified = [
		"ls; rm -rf x", "ls && id", "rm -rf x", "cat a > b", "cat < a", "echo $(id)", "echo `id`", "echo $HOME", "ls\nid", "ls | sh",
		"rg --pre sh x", "rg --pre=sh x", "rg --pre-glob '*' x", "rg '--pre=sh' x", "rg --hostname-bin=x y", "rg * x",
		"git diff --output=x", "git log --outp=x", "git diff \"--out\"put=x", "git diff --ext-diff", "git branch -D x", "git -C .. status", "git push",
		"find . -fls x", "tree -o x", "tree -ao x", "tree -R", "file -C", "file --compile", "node -e 1", "npm test", "FOO=1 ls",
	];
	for (const c of classified) assert.equal(readOnly(c), false, c);
	const s = await harness();
	for (const c of ["ls", "rg foo", "git status"]) assert.equal(await s.bash(c), undefined);
	assert.equal(s.calls.length, 0);
	for (const c of ["ls; rm -rf x", "rm -rf x", "cat a > b", "echo $(id)", "rg --pre sh x", "git diff --output=x", "find . -fls x", "git branch -D x"]) assert.equal(await s.bash(c), undefined, c);
	assert.equal(s.calls.length, 8, "each one rated");
	assert.deepEqual(s.calls[1], { tool: "bash", command: "rm -rf x", cwd: s.ctx.cwd, mode: "auto", user: [], plan: "", calls: [], delegated: true });
	assert.equal(await s.run("powershell", { command: "ls" }), undefined);
	assert.deepEqual([s.calls.length, s.calls.at(-1).tool, s.calls.at(-1).command], [9, "powershell", "ls"], "powershell is always classified");
	assert.equal(await s.run("web_search", { query: "x" }), undefined);
	assert.equal(s.calls.length, 9, "other tools pass");
	for (const c of ["cat ~/.ssh/id_rsa", `grep x ${join(homedir(), ".ssh")}`, "rg --file=~/.ssh/id_rsa x"]) assert.equal(await s.bash(c), undefined, c);
	assert.equal(await s.run("bash", { command: "head .aws/credentials" }, { ...s.ctx, cwd: homedir() }), undefined);
	assert.equal(s.calls.length, 13, "a read-only command naming a credential path is rated");
	for (const c of [`cat "/Users/A B/.ssh/id_rsa"`, "cat '~/My Keys/../.aws/credentials'", "cat ~/.ssh/known_hosts"]) assert.equal(await s.bash(c), undefined, c);
	assert.equal(s.calls.length, 16, "a quoted path with spaces, or any mention of a credential dir, is rated");
	assert.equal(await s.bash("cat README.md"), undefined);
	assert.equal(s.calls.length, 16);
});

test("readChain: plain reads joined by &&, ||, ; or |, after a cd to an absolute or ~/ dir, with 2>&1 or >/dev/null, run unrated", async () => {
	assert.deepEqual(segments(`cd /p && git status --short 2>&1 | head -20; echo "a;b" || ls >/dev/null`), ["cd /p", "git status --short", "head -20", `echo "a;b"`, "ls"]);
	for (const c of ["ls &", "ls & id", "ls > x", "ls 2> x", "ls >> /dev/null", "cat < x", "ls 2>&1x", "(ls)", "echo $(id)", 'echo "$HOME"', "echo `id`", "ls\nid", "echo 'x", "ls |& head"])
		assert.equal(segments(c), undefined, c);
	const s = await harness();
	const free = [
		"cd /p && git status --short | head -20",
		"cd ~/projects/app; ls -la && git diff --stat 2>&1 | tail -5",
		"git log --oneline -5 2>/dev/null || echo none",
		"sed -n 10,20p a.ts; sed -n '1,$p' b.ts | nl",
		"cat a.txt | sort -rn | uniq -c | cut -c1-80 | tr a-z A-Z",
		"grep -rn foo src >/dev/null 2>&1 && echo found",
	];
	for (const c of free) assert.equal(await s.bash(c), undefined, c);
	assert.equal(s.calls.length, 0, "none rated");
	const rated = [
		"cd /p && npm test", "ls && rm -rf x", "cd .. && ls", "cd p && ls", "cd /p/* && ls", "cd ~/.ssh && ls", "cd /tmp; cat ~/.aws/credentials",
		"sed -i '' 1d a.ts", "sed -n 1p -i a.ts", "sed -n '1w out' a.ts", "sed -n 1,5p;x", "sort -o out a.txt", "sort --compress-program=sh a", "uniq a.txt out.txt",
		"ls | sh", "ls; ", "cat a.txt | xargs rm",
	];
	for (const c of rated) assert.equal(await s.bash(c), undefined, c);
	assert.equal(s.calls.length, rated.length, "each one rated");
	// A cd that fails before ; leaves the shell where it was: a relative operand is checked from there too.
	const prev = process.env.PI_CODING_AGENT_DIR;
	process.env.PI_CODING_AGENT_DIR = s.ctx.cwd;
	writeFileSync(join(s.ctx.cwd, "auth.json"), "{}");
	try {
		assert.equal(readChain("cd /nonexistent; cat auth.json", s.ctx.cwd), false);
		assert.equal(readChain("cd /nonexistent; cat other.json", s.ctx.cwd), true);
		assert.equal(readChain(`cd ${s.ctx.cwd} && cat auth.json`, "/"), false, "and from the dir it moved to");
	} finally {
		if (prev === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = prev;
	}
});

test("auto: a failed check asks the user at once with a UI and blocks without one, as no judgment: it never counts toward the 3 or 20", async () => {
	const FAILED = { risk: "high", reason: "classifier failed: overloaded", failed: true };
	const u = fakeUI();
	const s = await harness({ ui: u.ui });
	s.next = async () => FAILED;
	u.answer = async () => true;
	assert.equal(await s.bash("make"), undefined, "Yes runs it");
	assert.deepEqual(u.confirms[0], ["Auto mode: run this?", "make\n\nclassifier failed: overloaded"]);
	u.answer = async () => false;
	const declined = { block: true, reason: "auto mode: not run: the risk check failed (classifier failed: overloaded) and the user declined to run it. Do not retry it; ask the user how to proceed." };
	for (let i = 0; i < 4; i++) assert.deepEqual(await s.bash("make"), declined);
	// Four declined failures did not count: the next three highs block without asking.
	s.next = async () => HIGH;
	const asked = u.confirms.length;
	for (let i = 0; i < 3; i++) assert.deepEqual(await s.bash("rm -rf x"), { block: true, reason: HIGH_TEXT });
	assert.equal(u.confirms.length, asked);
	// No UI: blocked with a note that it may run once more, never counted.
	const n = await harness();
	n.next = async () => FAILED;
	const noUI = { block: true, reason: "auto mode: not run: the risk check failed (classifier failed: overloaded), which is not a judgment of this call. You may run it once more; if the check fails again, ask the user to run it themselves." };
	for (let i = 0; i < 5; i++) assert.deepEqual(await n.bash("make"), noUI);
	// rate() keeps a failed verdict's flag, and an invalid answer or a throw is one.
	assert.deepEqual(await rate(async () => FAILED), FAILED);
	assert.deepEqual(await rate(async () => ({ ...LOW, failed: true })), { risk: "high", reason: "classifier gave no valid verdict", failed: true });
	assert.deepEqual(await rate(async () => ({ ...LOW, extra: 1 })), { risk: "high", reason: "classifier gave no valid verdict", failed: true });
	// Plan mode has no dialog: a failed check blocks as any high does.
	setMode("plan");
	const p = await harness({ ui: u.ui, m: null });
	p.next = async () => FAILED;
	const before = u.confirms.length;
	assert.deepEqual(await p.bash("make"), { block: true, reason: "plan mode: classifier failed: overloaded; the user switches to auto with Shift+Tab" });
	assert.equal(u.confirms.length, before);
});

test("auto: a high the user approved does not count toward the 3 or 20 blocks", async () => {
	const u = fakeUI();
	const s = await harness({ ui: u.ui });
	s.next = async () => HIGH;
	u.answer = async () => true;
	// Five rounds of 3 blocks then an approved ask: 15 real blocks, none in a row after each Yes.
	for (let r = 0; r < 5; r++) {
		for (let i = 0; i < 3; i++) assert.deepEqual(await s.bash("rm -rf x"), { block: true, reason: HIGH_TEXT });
		assert.equal(await s.bash("rm -rf x"), undefined);
	}
	assert.equal(u.confirms.length, 5);
	assert.deepEqual(await s.bash("rm -rf x"), { block: true, reason: HIGH_TEXT }, "15 blocks in all and none in a row: no ask");
	assert.equal(u.confirms.length, 5);
});

test("auto: a write inside the project runs unrated; outside it, dot paths, home, a dot dir project and symlinks are classified", async () => {
	const s = await harness();
	const cwd = s.ctx.cwd;
	for (const path of ["a.ts", "src/new/b.ts", join(cwd, "c.md")]) assert.equal(await s.run("write", { path, content: "x" }), undefined);
	assert.equal(await s.run("edit", { path: "a.ts", edits: [] }), undefined);
	assert.equal(s.calls.length, 0);
	mkdirSync(join(cwd, "real"));
	symlinkSync(join(cwd, "real"), join(cwd, "linked"));
	symlinkSync("/etc/hosts", join(cwd, "leaf.ts"));
	const rated = async (path: string, c = s.ctx) => {
		const n = s.calls.length;
		assert.equal(await s.run("write", { path, content: "x" }, c), undefined);
		assert.equal(s.calls.length, n + 1, path);
		return s.calls.at(-1);
	};
	assert.deepEqual((({ tool, path, mode }) => ({ tool, path, mode }))(await rated("../x.ts")), { tool: "write", path: join(cwd, "..", "x.ts"), mode: "auto" });
	for (const path of ["/tmp/x", ".env", ".git/hooks/x", "src/.cache/x", "leaf.ts", "linked/a.ts", "~/a.ts", "file:///etc/x"]) await rated(path);
	await rated("a.txt", { ...s.ctx, cwd: homedir() });
	await rated("a.txt", { ...s.ctx, cwd: join(homedir(), ".ssh") });
	await rated("etc/a", { ...s.ctx, cwd: "/" });
	assert.doesNotMatch(JSON.stringify(s.calls), /"content"/, "the file text never goes to the classifier");
});

test("credential paths are blocked for read, grep, find and ls in both modes, with no classifier", async () => {
	const s = await harness();
	assert.deepEqual(await s.run("read", { path: "~/.ssh/id_rsa" }), { block: true, reason: "auto mode: ~/.ssh/id_rsa holds credentials; ask the user to read it themselves" });
	assert.equal((await s.run("grep", { pattern: "x", path: join(homedir(), ".ssh") }))?.block, true);
	assert.equal((await s.run("ls", { path: "~/.aws" }))?.block, true);
	assert.equal((await s.run("find", { pattern: "*", path: "~/.config/gh" }))?.block, true);
	assert.equal(await s.run("read", { path: "~/.ssh/known_hosts" }), undefined);
	assert.equal(await s.run("grep", { pattern: "x" }), undefined);
	assert.equal(await s.run("read", { path: "a.ts" }), undefined);
	setMode("plan");
	assert.deepEqual(await s.run("grep", { pattern: "x", path: "~/.ssh/id_rsa" }), { block: true, reason: "plan mode: ~/.ssh/id_rsa holds credentials; ask the user to read it themselves" });
	assert.equal(s.calls.length, 0);
});

test("auto: a high is blocked; past 3 highs in a row, a later one asks the user (Yes runs, No or a rejected dialog blocks); no UI never asks", async () => {
	const u = fakeUI();
	const s = await harness({ ui: u.ui });
	s.next = async () => HIGH;
	for (let i = 0; i < 3; i++) assert.deepEqual(await s.bash("rm -rf x"), { block: true, reason: HIGH_TEXT });
	assert.equal(u.confirms.length, 0);
	u.answer = async () => false;
	assert.deepEqual(await s.bash("rm -rf x\u001b[2J"), { block: true, reason: HIGH_TEXT });
	assert.deepEqual(u.confirms[0], ["Auto mode: run this?", "rm -rf x\\u001b[2J\n\ndeletes your files"]);
	u.answer = () => Promise.reject(new Error("closed"));
	assert.deepEqual(await s.bash("rm -rf x"), { block: true, reason: HIGH_TEXT });
	u.answer = async () => "yes";
	assert.deepEqual(await s.bash("rm -rf x"), { block: true, reason: HIGH_TEXT }, "only a literal true runs it");
	u.answer = async () => true;
	assert.equal(await s.run("write", { path: ".env", content: "x" }), undefined);
	assert.equal(u.confirms.at(-1)![1], `write ${join(s.ctx.cwd, ".env")}\n\ndeletes your files`);
	// The Yes reset the run of highs: the next three block without asking again.
	const asked = u.confirms.length;
	for (let i = 0; i < 3; i++) assert.deepEqual(await s.bash("rm -rf x"), { block: true, reason: HIGH_TEXT });
	assert.equal(u.confirms.length, asked);
	// No UI: blocked, never asked.
	const n = await harness();
	n.next = async () => HIGH;
	for (let i = 0; i < 5; i++) assert.deepEqual(await n.bash("rm -rf x"), { block: true, reason: HIGH_TEXT });
});

test("auto: 20 highs in all, interleaved with lows, also ask; a low resets the run of highs; a new session resets both", async () => {
	const u = fakeUI();
	const s = await harness({ ui: u.ui });
	const high = async () => ((s.next = async () => HIGH), s.bash("rm -rf x"));
	const low = async () => ((s.next = async () => LOW), assert.equal(await s.bash("make"), undefined));
	for (let i = 0; i < 2; i++) await high();
	await low();
	for (let i = 0; i < 3; i++) await high();
	assert.equal(u.confirms.length, 0, "a low broke the run: only 3 in a row so far");
	await high();
	assert.equal(u.confirms.length, 1);
	await s.restart();
	for (let i = 0; i < 10; i++) await high(), await high(), await low();
	assert.equal(u.confirms.length, 1, "20 in all, never 3 in a row");
	await high();
	assert.equal(u.confirms.length, 2, "the 21st asks");
});

test("plan: write and edit only for docs/plans/*.md, handoff refused, bash rated with PLAN_RULE", async () => {
	const s = await harness({ m: "plan" });
	const cwd = s.ctx.cwd;
	assert.equal(await s.run("write", { path: "docs/plans/x.md", content: "x" }), undefined);
	assert.equal(await s.run("edit", { path: join(cwd, "docs/plans/sub/y.md"), edits: [] }), undefined);
	const refused = { block: true, reason: "plan mode: write is refused outside docs/plans/*.md" };
	for (const path of ["docs/plans/x.ts", "src/a.ts", "docs/x.md", "plans/x.md"]) assert.deepEqual(await s.run("write", { path, content: "x" }), refused, path);
	mkdirSync(join(cwd, "docs"));
	symlinkSync(tmp(), join(cwd, "docs/plans"));
	assert.deepEqual(await s.run("write", { path: "docs/plans/x.md", content: "x" }), refused, "a symlinked docs/plans");
	assert.deepEqual(await s.run("handoff", { plan: "docs/plans/x.md" }), { block: true, reason: "plan mode: building is off; ask the user to switch to auto (Shift+Tab or /mode auto) first" });
	assert.equal(s.calls.length, 0);
	assert.equal(await s.bash("git status"), undefined, "a plain read runs");
	s.next = async () => HIGH;
	assert.deepEqual(await s.bash("npm test"), { block: true, reason: "plan mode: deletes your files" });
	for (let i = 0; i < 5; i++) await s.bash("npm test");
	assert.equal(s.calls.at(-1).mode, "plan");
	const u = fakeUI();
	const w = await harness({ m: "plan", ui: u.ui });
	w.next = async () => HIGH;
	for (let i = 0; i < 5; i++) assert.deepEqual(await w.bash("npm test"), { block: true, reason: "plan mode: deletes your files; the user switches to auto with Shift+Tab" });
	assert.equal(u.confirms.length, 0, "no fallback in plan");
	assert.deepEqual(await w.run("edit", { path: "src/a.ts", edits: [] }), { block: true, reason: "plan mode: edit is refused outside docs/plans/*.md; the user switches to auto with Shift+Tab" });
	// The default classifier gets PLAN_RULE in plan mode.
	seam.judge = judge0;
	const requests: any[] = [];
	const model = {};
	w.ctx.modelRegistry = { find: () => model, hasConfiguredAuth: () => true, complete: async (_m: unknown, c: any) => (requests.push(c), { role: "assistant", stopReason: "toolUse", content: [{ type: "toolCall", id: "1", name: "verdict", arguments: LOW }] }) };
	assert.equal(await w.bash("npm test"), undefined);
	assert.ok(requests[0].systemPrompt.endsWith(`\n${PLAN_RULE}`));
	assert.equal(JSON.parse(requests[0].messages[0].content).mode, "plan");
});

test("a low verdict or a Yes that lands after its session ended is blocked; an aborted operation is blocked", async () => {
	const u = fakeUI();
	const s = await harness({ ui: u.ui });
	// A low verdict that lands in the next session.
	let rating = deferred();
	s.next = () => rating.p;
	let gated = s.bash("make");
	await until(() => s.calls.length === 1);
	await s.restart();
	rating.release(LOW);
	assert.deepEqual(await gated, { block: true, reason: "auto mode: the session ended while this was pending; run it again" });
	// A Yes that lands after a restart.
	s.next = async () => HIGH;
	for (let i = 0; i < 3; i++) await s.bash("rm -rf x");
	const answer = deferred();
	u.answer = () => answer.p;
	gated = s.bash("rm -rf x");
	await until(() => u.confirms.length === 1);
	await s.restart();
	answer.release(true);
	assert.deepEqual(await gated, { block: true, reason: "auto mode: the session ended while this was pending; run it again" });
	u.answer = async () => true;
	for (let i = 0; i < 3; i++) await s.bash("rm -rf x");
	assert.equal(u.confirms.length, 1, "the new session starts with no highs");
	// An aborted operation, for a low verdict and in plan mode.
	const ac = new AbortController();
	rating = deferred();
	s.next = () => rating.p;
	gated = s.run("bash", { command: "make" }, { ...s.ctx, signal: ac.signal });
	ac.abort();
	rating.release(LOW);
	assert.deepEqual(await gated, { block: true, reason: "auto mode: operation aborted" });
	setMode("plan");
	s.next = async () => LOW;
	assert.deepEqual(await s.run("bash", { command: "make" }, { ...s.ctx, signal: ac.signal }), { block: true, reason: "plan mode: operation aborted" });
	setMode("auto");
});

test("--plan starts plan once per process; a later session_start or a reload keeps the mode the user switched to", async () => {
	delete (globalThis as any)[STATE];
	const u = fakeUI();
	const s = await harness({ ui: u.ui, m: null, flag: true });
	assert.deepEqual(s.flags.plan, { description: "Start in plan mode", type: "boolean", default: false });
	assert.equal(getMode(), "plan");
	assert.deepEqual(u.status.at(-1), ["mode", "plan"]);
	await s.commands.mode.handler("auto", s.ctx);
	assert.equal(getMode(), "auto");
	await s.restart();
	assert.equal(getMode(), "auto", "the flag is not applied again");
	const r = await harness({ ui: u.ui, m: null, flag: true }); // a fresh factory call, as /reload does
	assert.equal(getMode(), "auto");
	assert.deepEqual(u.status.at(-1), ["mode", "auto"]);
	await r.shortcuts["shift+tab"].handler(r.ctx);
	await r.restart();
	assert.equal(getMode(), "plan", "a switch survives a new session");
	delete (globalThis as any)[STATE];
	await harness({ m: null, flag: false });
	assert.equal(getMode(), "auto", "no flag: auto");
});

test("Shift+Tab toggles auto and plan, /mode sets, shows or prints usage; each switch sets the status and notifies", async () => {
	const u = fakeUI();
	const s = await harness({ ui: u.ui });
	assert.equal(s.shortcuts["shift+tab"].description, "Switch auto/plan mode");
	await s.shortcuts["shift+tab"].handler(s.ctx);
	assert.equal(getMode(), "plan");
	assert.deepEqual([u.status.at(-1), u.notes.at(-1)], [["mode", "plan"], ["plan mode", "info"]]);
	assert.deepEqual(await s.run("handoff", { plan: "docs/plans/x.md" }).then((b) => b?.block), true, "the gate follows the switch");
	await s.shortcuts["shift+tab"].handler(s.ctx);
	assert.equal(getMode(), "auto");
	assert.deepEqual(u.status.at(-1), ["mode", "auto"]);
	await s.commands.mode.handler(" plan ", s.ctx);
	assert.equal(getMode(), "plan");
	assert.deepEqual([u.status.at(-1), u.notes.at(-1)], [["mode", "plan"], ["plan mode", "info"]]);
	const statuses = u.status.length;
	await s.commands.mode.handler("", s.ctx);
	assert.deepEqual(u.notes.at(-1), ["plan mode", "info"]);
	await s.commands.mode.handler("bogus", s.ctx);
	assert.deepEqual(u.notes.at(-1), ["usage: /mode [auto|plan]", "warning"]);
	assert.equal(getMode(), "plan");
	assert.equal(u.status.length, statuses, "showing or usage changes nothing");
	await s.commands.mode.handler("auto", s.ctx);
	assert.equal(getMode(), "auto");
	assert.deepEqual(s.commands.mode.getArgumentCompletions(""), [{ value: "auto", label: "auto" }, { value: "plan", label: "plan" }]);
	assert.deepEqual(s.commands.mode.getArgumentCompletions("p"), [{ value: "plan", label: "plan" }]);
	// No UI: switching works, nothing is shown.
	const n = await harness();
	await n.shortcuts["shift+tab"].handler(n.ctx);
	assert.equal(getMode(), "plan");
	setMode("auto");
});

test("words splits a read-only command as the shell does; a quoted credential path with spaces is rated", async () => {
	assert.deepEqual(words(`cat "a b/c" 'd e' f\\ g "h\\"i" x''y`), ["cat", "a b/c", "d e", "f g", 'h"i', "xy"]);
	const prev = process.env.PI_CODING_AGENT_DIR;
	const agent = join(tmp(), "Agent Settings");
	mkdirSync(agent);
	writeFileSync(join(agent, "auth.json"), "{}");
	process.env.PI_CODING_AGENT_DIR = agent;
	try {
		const s = await harness();
		for (const c of [`cat "${agent}/auth.json"`, `cat '${agent}/auth.json'`, `cat ${agent.replace(" ", "\\ ")}/auth.json`]) assert.equal(await s.bash(c), undefined, c);
		assert.equal(s.calls.length, 3, "each one rated");
		assert.equal(await s.bash(`cat "${agent}/settings.json"`), undefined);
		assert.equal(s.calls.length, 3, "a neighbor of auth.json is not");
	} finally {
		if (prev === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = prev;
	}
});

test("the default export gates tool_call; rateCheck rates a plan check in auto mode, and a high, a failure or an abort is a reason not to run it", async () => {
	const s = await harness();
	const handlers: Record<string, any> = {};
	mode({ on: (e: string, h: any) => (handlers[e] = h), registerFlag: () => {}, getFlag: () => undefined, registerShortcut: () => {}, registerCommand: () => {} } as any);
	seam.judge = async (input) => (s.calls.push(input), s.next());
	s.next = async () => HIGH;
	assert.deepEqual(await handlers.tool_call({ toolName: "bash", input: { command: "make clean" } }, s.ctx), { block: true, reason: HIGH_TEXT });
	s.calls.length = 0;
	assert.equal(await rateCheck("npm test", "/r", s.ctx), "deletes your files");
	assert.deepEqual([s.calls[0].tool, s.calls[0].command, s.calls[0].cwd, s.calls[0].mode], ["bash", "npm test", "/r", "auto"]);
	assert.match(s.calls[0].source, /plan file/);
	s.next = async () => LOW;
	assert.equal(await rateCheck("npm test", "/r", s.ctx), undefined);
	s.next = async () => Promise.reject(new Error("down"));
	assert.equal(await rateCheck("npm test", "/r", s.ctx), "classifier failed: down");
	s.next = async () => ({ risk: "high", reason: "" });
	assert.equal(await rateCheck("npm test", "/r", s.ctx), "rated high risk", "a high with no reason still refuses");
	const ac = new AbortController();
	s.next = async () => (ac.abort(), LOW);
	assert.equal(await rateCheck("npm test", "/r", s.ctx, ac.signal), "operation aborted");
	// Switched to plan while rated, or before: not run, whatever the verdict.
	s.next = async () => (setMode("plan"), LOW);
	assert.equal(await rateCheck("npm test", "/r", s.ctx), "the user switched to plan mode");
	s.calls.length = 0;
	assert.equal(await rateCheck("npm test", "/r", s.ctx), "the user switched to plan mode");
	assert.equal(s.calls.length, 0, "not rated in plan");
});

test("a read-only command with a glob, brace, ~user or .. operand is rated, since it may reach a credential path", async () => {
	const prev = process.env.PI_CODING_AGENT_DIR;
	const agent = join(tmp(), "agent");
	mkdirSync(agent);
	writeFileSync(join(agent, "auth.json"), "{}");
	process.env.PI_CODING_AGENT_DIR = agent;
	try {
		const s = await harness();
		const rated = [`cat ${agent}/*.json`, `cat ${agent}/auth.js?n`, `cat ${agent}/{auth,x}.json`, `head ${join(agent, "..")}/*/auth.json`, "cat ~/*", "cat ~/.s*/id_rsa", `cat ~${process.env.USER ?? "me"}/x`];
		for (const c of rated) assert.equal(await s.bash(c), undefined, c);
		assert.equal(s.calls.length, rated.length, "each one rated");
		// A glob in the project too: notes.md may be a symlink to auth.json, and *.md matches it.
		symlinkSync(join(agent, "auth.json"), join(s.ctx.cwd, "notes.md"));
		assert.equal(await s.bash("cat notes.md"), undefined);
		for (const c of ["cat *.md", "ls src/*"]) assert.equal(await s.bash(c), undefined, c);
		assert.equal(s.calls.length, rated.length + 3, "each one rated");
		// The shell follows link before ..: link/../auth.json opens the agent dir's auth.json, which resolve() cannot see.
		mkdirSync(join(agent, "sub"));
		symlinkSync(join(agent, "sub"), join(s.ctx.cwd, "link"));
		assert.equal(await s.bash("cat link/../auth.json"), undefined);
		assert.equal(s.calls.length, rated.length + 4, "an operand with .. is rated");
	} finally {
		if (prev === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = prev;
	}
});

test("on Windows, ~\\ resolves to home as pi resolves it, so a write there is rated", async () => {
	const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
	const s = await harness();
	Object.defineProperty(process, "platform", { value: "win32" });
	try {
		assert.equal(await s.run("write", { path: "~\\outside.txt", content: "x" }), undefined);
		assert.equal(s.calls.length, 1);
		assert.equal(s.calls[0].path, join(homedir(), "outside.txt"));
	} finally {
		Object.defineProperty(process, "platform", platform);
	}
});

test("a switch of mode while a call is rated or asked about blocks it: the verdict was for the old mode", async () => {
	const s = await harness();
	s.next = async () => (setMode("plan"), LOW);
	assert.deepEqual(await s.bash("mkdir docs/generated"), { block: true, reason: "plan mode: the mode changed while this was pending; run it again" });
	const u = fakeUI();
	const t = await harness({ ui: u.ui });
	t.next = async () => HIGH;
	for (let i = 0; i < 3; i++) await t.bash("rm -rf x");
	u.answer = async () => (setMode("plan"), true);
	assert.deepEqual(await t.bash("rm -rf x"), { block: true, reason: "plan mode: the mode changed while this was pending; run it again" }, "a Yes given after the switch runs nothing");
});

test("a shell operand is resolved as the shell opens it: @name is a file named @name, not name", async () => {
	const prev = process.env.PI_CODING_AGENT_DIR;
	const agent = join(tmp(), "agent");
	mkdirSync(agent);
	writeFileSync(join(agent, "auth.json"), "{}"); // a fake credential
	process.env.PI_CODING_AGENT_DIR = agent;
	try {
		const s = await harness();
		symlinkSync(join(agent, "auth.json"), join(s.ctx.cwd, "@identity"));
		assert.equal(await s.bash("cat @identity"), undefined);
		assert.equal(s.calls.length, 1, "rated: the symlink reaches auth.json");
		// An option with its value attached reads the same file.
		for (const c of [`grep -f ${agent}/auth.json README.md`, `grep -f${agent}/auth.json README.md`, `grep -rf${agent}/auth.json .`]) assert.equal(await s.bash(c), undefined, c);
		assert.equal(s.calls.length, 4, "each one rated");
		assert.equal(await s.run("bash", { command: "grep -fauth.json x" }, { ...s.ctx, cwd: agent }), undefined);
		assert.equal(s.calls.length, 5, "a relative attached value too");
		assert.equal(await s.bash("grep -rn foo src"), undefined);
		assert.equal(s.calls.length, 5, "plain options are not");
	} finally {
		if (prev === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = prev;
	}
});
