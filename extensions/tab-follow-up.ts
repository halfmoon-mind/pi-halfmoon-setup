/**
 * While the agent runs, Tab holds the editor text and sends it once the run settles, when the editor would be yours again:
 * after the review gate's review and any turn it sends the model back for (a BLOCK fix, the triage of review notes).
 * pi's own follow-up (Alt+Enter) goes in as soon as the model stops, before those; Enter still steers. An open autocomplete
 * menu, an empty editor, or an idle agent leave Tab as pi's usual autocomplete. The working row names both keys.
 * Held messages show above the editor; Alt+Up, a run stopped with Esc, or a handoff that opens a new session put them back
 * in the editor. A message pi queued while a run was being aborted would stay queued in an idle session, so it goes back too.
 *
 * After a run settles, Claude Haiku may suggest the user's reply, shown dimmed in the empty editor; Tab or → inserts it
 * for editing without sending. Typing only hides it, so clearing the editor shows it again; submitting or a new run drops it.
 * Privacy: the end of the last assistant reply and the start of the latest user message go to Haiku through the
 * logged-in `claude` CLI, which draws on subscription limits.
 */

import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type { Message } from "@earendil-works/pi-ai";
import { CustomEditor, type ExtensionAPI, keyText, type SessionEntry } from "@earendil-works/pi-coding-agent";
import { Container, matchesKey, renderFakeCursor, replaceControlCharacters, stripTerminalSequences, TruncatedText, truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import { handoffOpensSession, PLAN_FIRST } from "./handoff.ts";
import { isHandoffKickoff } from "./handoff-kickoff.ts";

export const WORKING_MESSAGE = "Working · Enter to steer · Tab to queue follow-up";

// ponytail: fixed timeout; a cold `claude` start took 21 s once (warm calls 4-7 s), and a call past 30 s still shows no suggestion.
const SUGGEST_TIMEOUT_MS = 30_000;
const SUGGEST_SYSTEM = `You predict a coding agent user's next message. You get the user's latest message and the agent's last reply.
If the reply asks the user to decide, confirm, choose, or provide something, answer with the message the user would most likely send next, in the user's language, about 80 characters or fewer.
Otherwise answer with an empty string.`;
const SUGGEST_SCHEMA = JSON.stringify({ type: "object", properties: { suggestion: { type: "string" } }, required: ["suggestion"] });

/** Whether Tab should queue a follow-up instead of autocompleting. */
export function tabQueuesFollowUp(running: boolean, autocompleteOpen: boolean, text: string): boolean {
	return running && !autocompleteOpen && text.trim().length > 0;
}

/** Whether Tab or → should insert the suggestion; the caller also checks that it was rendered. */
export function tabAcceptsSuggestion(running: boolean, autocompleteOpen: boolean, text: string, suggestion: string): boolean {
	return !running && !autocompleteOpen && text === "" && suggestion.length > 0;
}

const textOf = (content: Message["content"]) =>
	typeof content === "string" ? content : content.flatMap((block) => (block.type === "text" ? [block.text] : [])).join("\n");

/** Haiku's input: the latest user message and the last usable assistant reply, or "" when that reply has no text. */
export function suggestionPrompt(branch: readonly SessionEntry[]): string {
	let reply: string | undefined;
	let user: string | undefined;
	// Custom entries (handoff's plan-first note among them) are not messages; a PLAN_FIRST user message or a /handoff kickoff
	// (which carries the plan's text) is not the user's.
	for (const entry of branch.toReversed()) {
		if (entry.type !== "message") continue;
		const m = entry.message;
		if (reply === undefined && m.role === "assistant" && m.stopReason !== "error" && m.stopReason !== "aborted") reply = textOf(m.content);
		if (user === undefined && m.role === "user" && textOf(m.content) !== PLAN_FIRST && !isHandoffKickoff(textOf(m.content))) user = textOf(m.content);
	}
	if (!reply?.trim()) return "";
	return `The user's latest message:\n${(user ?? "").slice(0, 1000)}\n\nThe assistant's last reply:\n${reply.slice(-4000)}`;
}

/** Haiku's suggestion as one plain line, or undefined when the answer is unusable. */
export function parseSuggestion(stdout: string): string | undefined {
	try {
		const result = JSON.parse(stdout);
		const suggestion = result.is_error ? undefined : result.structured_output?.suggestion;
		if (typeof suggestion !== "string") return undefined;
		// It is drawn into the terminal as is, so no escape sequence or control character may survive.
		const clean = replaceControlCharacters(stripTerminalSequences(suggestion)).replace(/\s+/g, " ").trim();
		// pi runs a submitted `!…` as a shell command and `/…` as a command; a suggested reply must stay a chat message.
		return clean.length > 200 || /^[!/]/.test(clean) ? undefined : clean;
	} catch {
		return undefined;
	}
}

/** The empty editor row with the suggestion dimmed after the cursor, or the row unchanged when the cursor or room is missing. */
export function withGhost(line: string, suggestion: string, width: number, dim: (text: string) => string): string {
	const cursor = renderFakeCursor(" ");
	const at = line.indexOf(cursor);
	if (at < 0) return line;
	// The prefix keeps the hardware cursor marker where the editor put it, for IME placement.
	const prefix = line.slice(0, at + cursor.length);
	// On the empty row everything before the fake cursor is the left padding; keep as much on the right.
	const room = width - visibleWidth(prefix) - visibleWidth(line.slice(0, at));
	const ghost = room > 0 ? truncateToWidth(suggestion, room, "") : "";
	if (visibleWidth(ghost) === 0) return line;
	return prefix + dim(ghost) + " ".repeat(width - visibleWidth(prefix) - visibleWidth(ghost));
}

/** Haiku's suggested reply, "" for none, or undefined when it cannot answer. */
async function suggestReply(prompt: string, signal: AbortSignal): Promise<string | undefined> {
	try {
		// Same CLI call as router.ts: prompt on stdin, no bare mode, SIGKILL on timeout and abort alike.
		const run = promisify(execFile)("claude", ["-p", "--model", "haiku", "--output-format", "json", "--json-schema", SUGGEST_SCHEMA, "--no-session-persistence", "--tools", "", "--setting-sources=", "--strict-mcp-config", "--disable-slash-commands", "--system-prompt", SUGGEST_SYSTEM], { timeout: SUGGEST_TIMEOUT_MS, killSignal: "SIGKILL" });
		const abort = () => run.child.kill("SIGKILL");
		signal.addEventListener("abort", abort, { once: true });
		if (signal.aborted) abort();
		run.child.stdin?.on("error", () => {});
		run.child.stdin?.end(prompt);
		return parseSuggestion((await run).stdout);
	} catch {
		return undefined;
	}
}

export default function (pi: ExtensionAPI) {
	// One suggestion at a time: `gen` tells a reply that arrives after drop() that it is stale.
	let gen = 0;
	let controller: AbortController | undefined;
	let editor: CustomEditor | undefined;
	let redraw = () => {};
	let suggestion = "";
	// Whether the last render drew the ghost; Tab and → accept only what the user saw.
	let shown = false;
	const drop = () => {
		gen++;
		controller?.abort();
		controller = undefined;
		suggestion = "";
		if (shown) redraw();
		shown = false;
	};
	// Tab's messages, held until the run settles. A run starts at before_agent_start and ends at agent_settled.
	let held: string[] = [];
	let inRun = false;
	let showHeld = () => {};
	// Held text goes in front of the draft, as pi's Alt+Up puts its queue.
	const restoreHeld = () => {
		if (!held.length || !editor) return;
		editor.setText([...held, editor.getExpandedText()].filter((text) => text.trim()).join("\n\n"));
		held = [];
		showHeld();
	};

	pi.on("session_start", (_event, ctx) => {
		if (!ctx.hasUI) return;
		// One line per message, as pi shows its own queue.
		showHeld = () =>
			ctx.ui.setWidget(
				"tab-follow-up",
				held.length
					? (_tui, theme) => {
							const box = new Container();
							for (const text of held) box.addChild(new TruncatedText(theme.fg("dim", `Follow-up: ${text}`), 1, 0));
							box.addChild(new TruncatedText(theme.fg("dim", `↳ sent when the run ends · ${keyText("app.message.dequeue")} to edit`), 1, 0));
							return box;
						}
					: undefined,
			);
		class TabFollowUpEditor extends CustomEditor {
			render(width: number): string[] {
				const lines = super.render(width);
				shown = false;
				// Typing only hides the ghost: it is drawn while the editor is empty, so clearing the editor shows it again.
				if (suggestion && ctx.isIdle() && this.getText() === "" && !this.isShowingAutocomplete()) {
					const line = withGhost(lines[1], suggestion, width, (text) => ctx.ui.theme.fg("dim", text));
					shown = line !== lines[1];
					lines[1] = line;
				}
				return lines;
			}
			handleInput(data: string): void {
				if (matchesKey(data, "tab") && tabQueuesFollowUp(!ctx.isIdle(), this.isShowingAutocomplete(), this.getText())) {
					// Busy outside a run (a /compact), nothing settles, so pi's own follow-up queues it.
					if (!inRun) {
						this.actionHandlers.get("app.message.followUp")?.();
						return;
					}
					const text = this.getExpandedText().trim();
					this.addToHistory(text);
					this.setText("");
					held.push(text);
					showHeld();
					return;
				}
				if (held.length && this.keybindings.matches(data, "app.message.dequeue")) {
					const queued = ctx.hasPendingMessages();
					restoreHeld();
					// pi's handler then puts its own queue in front; with none it would report nothing to restore.
					if (!queued) return;
				}
				// Inserted for editing, not sent; with no ghost drawn, Tab stays pi's autocomplete.
				if ((matchesKey(data, "tab") || matchesKey(data, "right")) && shown && tabAcceptsSuggestion(!ctx.isIdle(), this.isShowingAutocomplete(), this.getText(), suggestion)) {
					this.setText(suggestion);
					return;
				}
				super.handleInput(data);
			}
		}
		// embedWorkingStatus matches pi's default editor, which shows the working row in its border.
		ctx.ui.setEditorComponent((tui, theme, keybindings) => {
			redraw = () => tui.requestRender();
			return (editor = new TabFollowUpEditor(tui, theme, keybindings, { embedWorkingStatus: true }));
		});
		ctx.ui.setWorkingMessage(WORKING_MESSAGE);
	});
	// Submitting fires `input`; a run can also start without it (queued prompts, extensions).
	pi.on("input", () => drop());
	pi.on("before_agent_start", () => {
		inRun = true;
		drop();
	});
	pi.on("agent_start", () => drop());
	pi.on("session_shutdown", () => drop());
	// A suggestion answers the branch it was made for.
	pi.on("session_tree", () => drop());
	// pi does not continue an aborted run for its queue; in the TUI, ctx.abort() moves the queue into the editor, like pi's Esc.
	// The run is no longer active at agent_settled, so the abort does not carry into the next run.
	pi.on("agent_settled", (event, ctx) => {
		inRun = false;
		if (event.aborted) {
			drop();
			restoreHeld();
			if (ctx.mode === "tui" && ctx.hasPendingMessages()) ctx.abort();
			return;
		}
		if (held.length) {
			// The new session keeps the editor's text, so the message waits there rather than going to this one.
			if (handoffOpensSession()) {
				restoreHeld();
				ctx.ui.notify("Your queued message is back in the editor: a new session opens to build the plan", "info");
				return;
			}
			const text = held.join("\n\n");
			held = [];
			showHeld();
			// Sent as if typed now, so a /command or prompt template expands. pi starts it after this settle; no suggestion is asked for.
			pi.sendUserMessage(text, { expandPromptTemplates: true });
			return;
		}
		// A prompt requested during agent_settled starts after this handler and is not pending yet; input and agent_start drop it.
		const ready = () => ctx.isIdle() && !ctx.hasPendingMessages();
		// A draft at settle means the user is already writing, so no call; typing while the call runs only hides its answer.
		if (ctx.mode !== "tui" || !editor || editor.getText() !== "" || !ready()) return;
		const prompt = suggestionPrompt(ctx.sessionManager.getBranch());
		if (!prompt) return;
		drop();
		const mine = gen;
		const target = editor;
		controller = new AbortController();
		// Not awaited: settling must not wait on Haiku.
		void suggestReply(prompt, controller.signal).then((text) => {
			if (mine !== gen || target !== editor || !text || !ready()) return;
			suggestion = text;
			redraw();
		});
	});
}
