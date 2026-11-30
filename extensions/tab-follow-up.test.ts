// Run: node --import ./extensions/test-hooks.ts --test extensions/tab-follow-up.test.ts
import assert from "node:assert/strict";
import { test } from "node:test";
import tabFollowUp, { tabQueuesFollowUp } from "./tab-follow-up.ts";

test("Tab queues a follow-up only while running, with text, and no autocomplete menu", () => {
	assert.equal(tabQueuesFollowUp(true, false, "next question"), true);
	assert.equal(tabQueuesFollowUp(false, false, "next question"), false);
	assert.equal(tabQueuesFollowUp(true, true, "next question"), false);
	assert.equal(tabQueuesFollowUp(true, false, "  \n"), false);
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
