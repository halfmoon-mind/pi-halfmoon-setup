// Run: node --import ./extensions/test-hooks.ts --test extensions/tab-follow-up.test.ts
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { test } from "node:test";
import { CURSOR_MARKER, getKeybindings, renderFakeCursor, visibleWidth } from "@earendil-works/pi-tui";
import { PLAN_FIRST } from "./handoff.ts";
import { kickoff, PLAN_BODY } from "./handoff-kickoff.ts";
import tabFollowUp, { parseSuggestion, suggestionPrompt, tabAcceptsSuggestion, tabQueuesFollowUp, withGhost } from "./tab-follow-up.ts";

test("Tab queues a follow-up only while running, with text, and no autocomplete menu", () => {
	assert.equal(tabQueuesFollowUp(true, false, "next question"), true);
	assert.equal(tabQueuesFollowUp(false, false, "next question"), false);
	assert.equal(tabQueuesFollowUp(true, true, "next question"), false);
	assert.equal(tabQueuesFollowUp(true, false, "  \n"), false);
});

test("Tab or → accepts a suggestion only when idle, with no menu, an empty editor, and a suggestion", () => {
	assert.equal(tabAcceptsSuggestion(false, false, "", "yes, go ahead"), true);
	assert.equal(tabAcceptsSuggestion(true, false, "", "yes, go ahead"), false);
	assert.equal(tabAcceptsSuggestion(false, true, "", "yes, go ahead"), false);
	assert.equal(tabAcceptsSuggestion(false, false, " ", "yes, go ahead"), false);
	assert.equal(tabAcceptsSuggestion(false, false, "", ""), false);
});

const message = (role: string, text: string, extra?: object) => ({ type: "message", message: { role, content: [{ type: "text", text }], ...extra } });

test("the prompt holds the last usable reply's end and the latest real user message's start", () => {
	const branch: any[] = [
		message("user", `ask ${"u".repeat(2000)}`),
		message("assistant", `${"a".repeat(5000)} pick A or B?`, { stopReason: "stop" }),
		message("user", PLAN_FIRST),
		message("user", `${kickoff("docs/plans/x.md")}${PLAN_BODY}SECRET PLAN`),
		{ type: "custom_message", customType: "plan-first", content: "note" },
		message("assistant", "failed", { stopReason: "error" }),
		message("assistant", "stopped", { stopReason: "aborted" }),
	];
	const prompt = suggestionPrompt(branch);
	assert.ok(prompt.includes(`ask ${"u".repeat(996)}\n`) && !prompt.includes("u".repeat(997)));
	assert.ok(prompt.endsWith(` pick A or B?`) && prompt.includes("a".repeat(4000 - 13)) && !prompt.includes("a".repeat(4000 - 12)));
	assert.ok(![PLAN_FIRST, "note", "failed", "stopped", "SECRET PLAN", "Implement the plan"].some((text) => prompt.includes(text)));
	assert.equal(suggestionPrompt([message("user", "hi")] as any), "");
	assert.equal(suggestionPrompt([message("user", "hi"), { type: "message", message: { role: "assistant", stopReason: "toolUse", content: [{ type: "toolCall" }] } }] as any), "");
});

test("a suggestion is a plain line of at most 200 characters from structured_output", () => {
	const out = (suggestion: unknown, extra?: object) => JSON.stringify({ is_error: false, structured_output: { suggestion }, ...extra });
	assert.equal(parseSuggestion(out("  네, 진행해주세요  ")), "네, 진행해주세요");
	assert.equal(parseSuggestion(out("a\x1b[31mred\x1b]8;;http://x\x07link\x1b]8;;\x07\n\tb\x07c\x9bd")), "aredlink b c d");
	assert.equal(parseSuggestion(out("")), "");
	assert.equal(parseSuggestion(out("x".repeat(200))), "x".repeat(200));
	assert.equal(parseSuggestion(out("x".repeat(201))), undefined);
	assert.equal(parseSuggestion(out("yes", { is_error: true })), undefined);
	assert.equal(parseSuggestion(out(42)), undefined);
	assert.equal(parseSuggestion("oops"), undefined);
	assert.equal(parseSuggestion("null"), undefined);
	// Submitted, these would run a shell command or a pi command instead of sending a message.
	for (const command of ["!printf review", "  !!ls", "/export out.html"]) assert.equal(parseSuggestion(out(command)), undefined, command);
	assert.equal(parseSuggestion(out("run !ls or /help")), "run !ls or /help");
});

// The editor's empty row: left padding, the focused marker, the fake cursor, then spaces through the right padding.
const emptyRow = (width: number, pad: number, marker: string) => `${" ".repeat(pad)}${marker}${renderFakeCursor(" ")}${" ".repeat(width - pad - 1)}`;
const dim = (text: string) => `\x1b[2m${text}\x1b[22m`;

test("the ghost fills the empty row to its exact width, keeps the right padding, and leaves the marker in place", () => {
	for (const width of [10, 80]) {
		for (const marker of ["", CURSOR_MARKER]) {
			for (const suggestion of ["ok", "네, 제안한 대로 모두 진행하고 테스트까지 돌려주세요. 그리고 README도 같이 고쳐주세요."]) {
				const line = withGhost(emptyRow(width, 2, marker), suggestion, width, dim);
				const name = JSON.stringify({ width, marker, suggestion });
				assert.equal(visibleWidth(line), width, name);
				assert.ok(line.includes("\x1b[2m") && line.endsWith("  "), name);
				assert.ok(line.startsWith(`  ${marker}${renderFakeCursor(" ")}`), name);
			}
		}
	}
	assert.equal(withGhost(emptyRow(10, 2, ""), "네제안한", 10, dim), `  ${renderFakeCursor(" ")}${dim("네제\x1b[0m")}   `);
});

test("a row with no room or no cursor is unchanged", () => {
	const full = emptyRow(5, 2, CURSOR_MARKER);
	assert.equal(withGhost(full, "ok", 5, dim), full);
	// One free column cannot hold a wide character.
	const one = emptyRow(6, 2, "");
	assert.equal(withGhost(one, "네", 6, dim), one);
	assert.equal(withGhost("  hello   ", "ok", 10, dim), "  hello   ");
});

test("a message still queued when a run settles aborted goes back to the editor, in the TUI only", () => {
	const handlers: Record<string, any> = {};
	tabFollowUp({ on: (event: string, handler: any) => (handlers[event] = handler) } as any);
	const cases: [boolean, string, boolean, boolean][] = [
		[true, "tui", true, true],
		[false, "tui", true, false],
		[true, "tui", false, false],
		[true, "rpc", true, false],
	];
	for (const [aborted, mode, pending, restored] of cases) {
		let calls = 0;
		handlers.agent_settled({ aborted }, { mode, hasPendingMessages: () => pending, abort: () => calls++ });
		assert.equal(calls, restored ? 1 : 0, JSON.stringify({ aborted, mode, pending }));
	}
});

// A stand-in `claude` first on PATH. It reads the prompt from stdin, appends { pid, args, stdin } to
// $FAKE_SUGGEST_RECORD, then answers $FAKE_SUGGEST's { suggestion }, or hangs on { hang }.
const bin = mkdtempSync(join(tmpdir(), "fake-suggest-claude-"));
writeFileSync(
	join(bin, "claude"),
	`#!/usr/bin/env node
	const fs = require("node:fs");
	const fake = JSON.parse(process.env.FAKE_SUGGEST);
	let stdin = "";
	process.stdin.on("data", (chunk) => (stdin += chunk));
	process.stdin.on("end", () => {
		if (fake.hang) process.on("SIGTERM", () => {});
		fs.appendFileSync(process.env.FAKE_SUGGEST_RECORD, JSON.stringify({ pid: process.pid, args: process.argv.slice(2), stdin }) + "\\n");
		if (fake.hang) return setInterval(() => {}, 1e6);
		process.stdout.write(JSON.stringify({ type: "result", is_error: false, structured_output: { suggestion: fake.suggestion } }));
	});`,
	{ mode: 0o755 },
);
process.env.PATH = bin + delimiter + process.env.PATH;

const SUGGESTION = "네, A로 진행해주세요";
const until = async (done: () => boolean) => {
	const deadline = Date.now() + 5000;
	while (!done()) {
		if (Date.now() > deadline) throw new Error("timed out");
		await new Promise((resolve) => setTimeout(resolve, 20));
	}
};

// pi's Alt+Up (app.message.dequeue); the tui's keybindings alone do not know app actions.
const ALT_UP = "\x1b[1;3A";

function setup(fake: object) {
	const recordPath = join(mkdtempSync(join(tmpdir(), "suggest-test-")), "record.jsonl");
	process.env.FAKE_SUGGEST_RECORD = recordPath;
	process.env.FAKE_SUGGEST = JSON.stringify(fake);
	const handlers: Record<string, any> = {};
	const sent: [string, object | undefined][] = [];
	tabFollowUp({ on: (event: string, handler: any) => (handlers[event] = handler), sendUserMessage: (text: string, options?: object) => sent.push([text, options]) } as any);
	const state = { idle: true, pending: false, mode: "tui" };
	let factory: any;
	const widgets: Record<string, any> = {};
	const notes: string[] = [];
	const ctx: any = {
		hasUI: true,
		get mode() {
			return state.mode;
		},
		isIdle: () => state.idle,
		hasPendingMessages: () => state.pending,
		abort: () => {},
		sessionManager: { getBranch: () => [message("user", "fix the footer"), message("assistant", "Pick A or B?", { stopReason: "stop" })] },
		ui: {
			setEditorComponent: (f: any) => (factory = f),
			setWorkingMessage: () => {},
			setWidget: (key: string, content: any) => (widgets[key] = content),
			notify: (text: string) => notes.push(text),
			theme: { fg: (_color: string, text: string) => dim(text) },
		},
	};
	handlers.session_start({}, ctx);
	let renders = 0;
	const tui = { terminal: { rows: 40 }, requestRender: () => renders++ };
	const plain = (text: string) => text;
	const theme = { borderColor: plain, selectList: { selectedPrefix: plain, selectedText: plain, description: plain, scrollInfo: plain, noMatch: plain } };
	// The factory's type wants the app's keybindings manager; at runtime CustomEditor only calls matches().
	const keys = getKeybindings();
	const editor = factory(tui, theme, { matches: (data: string, action: string) => (action === "app.message.dequeue" ? data === ALT_UP : keys.matches(data, action as any)) } as any);
	// pi sets these after the factory returns.
	const submitted: string[] = [];
	editor.onSubmit = (text: string) => submitted.push(text);
	const actions = { followUp: 0, dequeue: 0 };
	editor.onAction("app.message.followUp", () => actions.followUp++);
	editor.onAction("app.message.dequeue", () => actions.dequeue++);
	editor.setPaddingX(2);
	editor.focused = true;
	const records = () => (existsSync(recordPath) ? readFileSync(recordPath, "utf8").trim().split("\n").map((line) => JSON.parse(line)) : []);
	return {
		handlers,
		state,
		editor,
		submitted,
		sent,
		actions,
		notes,
		records,
		renders: () => renders,
		row: (width = 40) => editor.render(width)[1] as string,
		ghost: (width = 40) => (editor.render(width)[1] as string).includes(dim(SUGGESTION)),
		// The held-message widget's lines, or undefined when it is cleared.
		heldLines: () => widgets["tab-follow-up"]?.(tui, ctx.ui.theme).render(60).map((line: string) => line.replace(/\x1b\[[0-9;]*m/g, "").trim()),
		// A run starts at before_agent_start, and the session is busy until it settles.
		start: () => {
			handlers.before_agent_start({}, ctx);
			state.idle = false;
		},
		hold: (text: string) => {
			editor.setText(text);
			editor.handleInput("\t");
		},
		settle: (aborted = false) => {
			state.idle = true;
			handlers.agent_settled({ aborted }, ctx);
		},
	};
}

test("Tab during a run holds the text, shows it, and sends it as one message only once the run settles", () => {
	const s = setup({ suggestion: SUGGESTION });
	s.start();
	s.hold("first question");
	s.hold("second");
	assert.equal(s.editor.getText(), "");
	assert.equal(s.actions.followUp, 0, "pi's own queue would deliver it as soon as the model stops, before the review");
	const lines = s.heldLines()!;
	assert.deepEqual(lines.slice(0, 2), ["Follow-up: first question", "Follow-up: second"]);
	assert.match(lines[2], /^↳ sent when the run ends/);
	// The review gate's review and any turn it continues the run for come before the settle: nothing goes in meanwhile.
	assert.deepEqual(s.sent, []);
	s.editor.setText("draft");
	s.settle();
	assert.deepEqual(s.sent, [["first question\n\nsecond", { expandPromptTemplates: true }]]);
	assert.equal(s.editor.getText(), "draft");
	assert.equal(s.heldLines(), undefined);
	s.start();
	s.settle();
	assert.equal(s.sent.length, 1, "sent once");
});

test("Tab while pi is busy outside a run (a /compact) leaves the message to pi's own follow-up queue", () => {
	const s = setup({ suggestion: SUGGESTION });
	s.state.idle = false;
	s.hold("after compaction");
	assert.equal(s.actions.followUp, 1);
	assert.equal(s.heldLines(), undefined);
});

test("a run stopped with Esc puts held messages back in front of the draft, and sends nothing", () => {
	const s = setup({ suggestion: SUGGESTION });
	s.start();
	s.hold("q1");
	s.hold("q2");
	s.editor.setText("draft");
	s.settle(true);
	assert.equal(s.editor.getText(), "q1\n\nq2\n\ndraft");
	assert.deepEqual(s.sent, []);
	assert.equal(s.heldLines(), undefined);
});

test("Alt+Up puts held messages back in the editor and leaves pi's own queue to pi", () => {
	const s = setup({ suggestion: SUGGESTION });
	s.start();
	s.hold("q1");
	s.editor.setText("draft");
	s.editor.handleInput(ALT_UP);
	assert.equal(s.editor.getText(), "q1\n\ndraft");
	assert.equal(s.actions.dequeue, 0, "with pi's queue empty, pi would report nothing to restore");
	assert.equal(s.heldLines(), undefined);
	s.hold("q2");
	s.state.pending = true;
	s.editor.handleInput(ALT_UP);
	assert.equal(s.editor.getText(), "q2");
	assert.equal(s.actions.dequeue, 1, "pi then puts its own queue in front");
	s.editor.handleInput(ALT_UP);
	assert.equal(s.actions.dequeue, 2, "with nothing held, Alt+Up is pi's alone");
	s.state.pending = false;
	s.settle();
	assert.deepEqual(s.sent, []);
});

test("a handoff opening a new session at the settle gets the held message back in the editor instead", (t) => {
	const opens = Symbol.for("pi-halfmoon-setup/handoff-opens-session");
	t.after(() => ((globalThis as any)[opens] = false));
	const s = setup({ suggestion: SUGGESTION });
	s.start();
	s.hold("q1");
	(globalThis as any)[opens] = true; // what handoff.ts sets when its tool asks for a new session
	s.settle();
	assert.deepEqual(s.sent, []);
	assert.equal(s.editor.getText(), "q1");
	assert.equal(s.notes.length, 1);
});

test("a settled run's suggestion shows dimmed in the padded empty editor, and Tab or → inserts it without sending", async () => {
	const s = setup({ suggestion: SUGGESTION });
	s.settle();
	await until(() => s.ghost());
	const [{ args, stdin }] = s.records();
	assert.deepEqual(args.slice(0, 3), ["-p", "--model", "haiku"]);
	assert.match(stdin, /fix the footer[\s\S]*Pick A or B\?$/);
	const row = s.row();
	assert.equal(visibleWidth(row), 40);
	assert.ok(row.startsWith(`  ${CURSOR_MARKER}${renderFakeCursor(" ")}${dim(SUGGESTION)}`) && row.endsWith("  "));
	s.editor.handleInput("\t");
	assert.equal(s.editor.getText(), SUGGESTION);
	s.editor.setText("");
	assert.ok(s.ghost());
	s.editor.handleInput("\x1b[C");
	assert.equal(s.editor.getText(), SUGGESTION);
	assert.deepEqual(s.submitted, []);
	// A row too narrow for the ghost leaves Tab to pi.
	s.editor.setText("");
	assert.equal(s.row(5), withGhost(s.row(5), SUGGESTION, 5, dim));
	s.editor.handleInput("\t");
	assert.equal(s.editor.getText(), "");
});

test("typing hides the ghost, clearing the editor shows it again, and submitting drops it for good", async () => {
	const s = setup({ suggestion: SUGGESTION });
	s.settle();
	await until(() => s.ghost());
	s.editor.handleInput("x");
	assert.equal(s.ghost(), false);
	s.editor.handleInput("\t");
	assert.equal(s.editor.getText(), "x");
	s.editor.handleInput("\x7f");
	assert.ok(s.ghost());
	const renders = s.renders();
	s.handlers.input({ type: "input", text: "x", source: "interactive" });
	assert.equal(s.renders(), renders + 1);
	assert.equal(s.ghost(), false);
	s.editor.handleInput("\t");
	assert.equal(s.editor.getText(), "");
});

test("moving to another branch with /tree drops the suggestion", async () => {
	const s = setup({ suggestion: SUGGESTION });
	s.settle();
	await until(() => s.ghost());
	s.handlers.session_tree({ type: "session_tree", newLeafId: "b", oldLeafId: "a" });
	assert.equal(s.ghost(), false);
	s.editor.handleInput("\t");
	assert.equal(s.editor.getText(), "");
});

test("typing while the call runs keeps its answer, and the ghost shows once the editor is cleared", async () => {
	const s = setup({ suggestion: SUGGESTION });
	s.settle();
	s.editor.setText("draft");
	await until(() => s.records().length > 0);
	await new Promise((resolve) => setTimeout(resolve, 200));
	assert.equal(s.ghost(), false);
	s.editor.setText("");
	await until(() => s.ghost());
});

test("an aborted, RPC, pending, non-empty-editor or held-message settle does not ask Claude", async () => {
	// One setup each: a later settle's drop() would kill an earlier spawn before it records.
	const cases: [string, (s: ReturnType<typeof setup>) => void][] = [
		["aborted", (s) => s.settle(true)],
		["rpc", (s) => ((s.state.mode = "rpc"), s.settle())],
		["pending", (s) => ((s.state.pending = true), s.settle())],
		["draft", (s) => (s.editor.setText("draft"), s.settle())],
		["held", (s) => (s.start(), s.hold("next"), s.settle())],
	];
	const quiet = cases.map(([name, arrange]) => {
		const s = setup({ suggestion: SUGGESTION });
		arrange(s);
		return [name, s] as const;
	});
	// A settle that asks, started last: once it answers, any earlier spawn would have recorded.
	const control = setup({ suggestion: SUGGESTION });
	control.settle();
	await until(() => control.ghost());
	for (const [name, s] of quiet) assert.equal(s.records().length, 0, name);
});

for (const event of ["input", "agent_start"]) {
	test(`${event} kills the in-flight request and its answer never shows`, async (t) => {
		const s = setup({ hang: true });
		s.settle();
		let pid: number | undefined;
		await until(() => !!(pid = s.records()[0]?.pid));
		t.after(() => {
			try {
				process.kill(pid!, "SIGKILL");
			} catch {}
		});
		s.handlers[event]({ type: event }, {});
		const alive = () => {
			try {
				process.kill(pid!, 0);
				return true;
			} catch {
				return false;
			}
		};
		await until(() => !alive());
		assert.equal(s.row().includes("\x1b[2m"), false);
	});
}
