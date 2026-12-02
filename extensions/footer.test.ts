// Run: node --import ./extensions/test-hooks.ts --test extensions/footer.test.ts
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, mkdtempSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import footer from "./footer.ts";

// No real Codex CLI login, so the footer never calls chatgpt.com from a test.
process.env.CODEX_HOME = mkdtempSync(join(tmpdir(), "footer-codex-"));
// Nor a Claude Code login: this dir's keychain item does not exist, nor its credentials file.
process.env.CLAUDE_CONFIG_DIR = mkdtempSync(join(tmpdir(), "footer-claude-"));
// Nor the real agy: this one prints $AGY_USAGE's file, and fails without it.
const bin = mkdtempSync(join(tmpdir(), "footer-agy-"));
writeFileSync(join(bin, "agy"), '#!/bin/sh\n[ -n "$AGY_USAGE" ] && cat "$AGY_USAGE"\n');
chmodSync(join(bin, "agy"), 0o755);
process.env.PATH = `${bin}:${process.env.PATH}`;

const usage = (input: number, cacheRead: number, cost: number) => ({ input, output: 100, cacheRead, cacheWrite: 0, cost: { total: cost } });
const assistant = (provider: string, model: string, u: object, extra: object = {}) => ({
	type: "message",
	message: { role: "assistant", provider, model, usage: u, stopReason: "stop", thinkingLevel: "medium", ...extra },
});

function renderFooter(model: object, entries: object[], statuses: Record<string, string>, width = 120, { autoCompact = true, cwd = `${homedir()}/projects/app` } = {}) {
	let factory: any;
	const handlers: Record<string, any> = {};
	footer({ on: (event: string, handler: any) => (handlers[event] = handler), getSettings: () => ({ compaction: { enabled: autoCompact } }) } as any);
	handlers.session_start({}, {
		mode: "tui",
		model,
		thinkingLevel: "medium",
		ui: { setFooter: (f: any) => (factory = f), setStatus: () => {} },
		getContextUsage: () => ({ tokens: 80_000, contextWindow: 100_000, percent: 80 }),
		sessionManager: {
			getCwd: () => cwd,
			getSessionName: () => "fix login",
			getSessionId: () => "01a0f648-fd8f-7125-bb7a-ee830683be8e",
			getLeafId: () => "leaf",
			getEntries: () => entries,
			getBranch: () => entries,
		},
	});
	const theme = { fg: (_color: string, text: string) => text };
	const footerData = { getGitBranch: () => "main", getExtensionStatuses: () => new Map(Object.entries(statuses)) };
	let rendered = () => {};
	const component = factory({ requestRender: () => rendered() }, theme, footerData);
	const render = () => component.render(width).map((line: string) => line.replace(/\x1b\[[0-9;]*m/g, "").replace(/ {2,}/g, " | "));
	// Resolves with the lines rendered after the next requestRender, as when `git status` finishes.
	const rerendered = () => new Promise<string[]>((resolve) => (rendered = () => resolve(render())));
	return Object.assign(render(), { rerendered });
}

test("under router/auto: tier leads the routed model, its thinking level once, and the cost counts subagents and subscriptions", () => {
	const lines = renderFooter({ provider: "router", id: "auto", api: "pi-virtual", reasoning: true }, [
		assistant("openai", "gpt-6.1-sol", usage(1000, 0, 0.5)),
		{ type: "message", message: { role: "toolResult", toolName: "subagent", details: { results: [{ usage: { cost: 0.25 } }] } } },
		{ type: "custom", customType: "review-gate", data: { usage: { cost: 0.125 } } },
		assistant("pi-claude-cli", "claude-opus-5-5", usage(1000, 3000, 2)),
		assistant("pi-claude-cli", "claude-opus-5-5", usage(9000, 0, 1), { stopReason: "aborted" }),
	], { router: "standard", review: "review off", claude: "claude 5h 3% · 7d 64%" });
	assert.deepEqual([...lines], [
		"~/projects/app (main) • fix login • 01a0f648-fd8f | claude 5h 3% · 7d 64% · review off",
		"CH75% $3.875 ━━━━━━━━── 80%/100k (auto) | standard → claude-opus-5-5 • medium",
	]);
});

test("a physical model shows by itself, and a narrow footer cuts the model before the stats", () => {
	const lines = renderFooter({ provider: "openai", id: "gpt-6.1-sol", api: "openai-responses", reasoning: false }, [], {}, 30, { autoCompact: false });
	assert.deepEqual([...lines], ["~/projects/app (main) • fix...", "━━━━━━━━── 80%/100k | gpt-6.1-s"]);
});

test("the prompt timer follows the context bar on the second line, not the statuses on the first", () => {
	const lines = renderFooter({ provider: "openai", id: "gpt-6.1-sol" }, [], { review: "review off", time: "⏱ 42s · agent 30s · bash 12s" });
	assert.deepEqual([...lines], [
		"~/projects/app (main) • fix login • 01a0f648-fd8f | review off",
		"━━━━━━━━── 80%/100k (auto) ⏱ 42s · agent 30s · bash 12s | gpt-6.1-sol",
	]);
});

test("the mode shows in brackets before the model on the second line, not with the statuses on the first", () => {
	const lines = renderFooter({ provider: "openai", id: "gpt-6.1-sol" }, [], { review: "review off", mode: "plan" });
	assert.deepEqual([...lines], [
		"~/projects/app (main) • fix login • 01a0f648-fd8f | review off",
		"━━━━━━━━── 80%/100k (auto) | [plan mode] gpt-6.1-sol",
	]);
});

test("uncommitted changes mark the branch", async () => {
	const repo = mkdtempSync(join(tmpdir(), "footer-git-"));
	execFileSync("git", ["init", "-q"], { cwd: repo });
	writeFileSync(join(repo, "new.txt"), "");
	const lines = renderFooter({ provider: "openai", id: "gpt-6.1-sol" }, [], {}, 120, { cwd: repo });
	assert.match((await lines.rerendered())[0], /\(main\*\) • fix login • 01a0f648-fd8f$/);
});

test("the ChatGPT subscription's usage, read with Codex CLI's login, shows once a prompt ends", async () => {
	const handlers: Record<string, any> = {};
	footer({ on: (event: string, handler: any) => (handlers[event] = handler) } as any);
	// Fresh dirs: a lookup an earlier test started must not find this login once fetch is real again, nor this test's claude lookup one.
	process.env.CODEX_HOME = mkdtempSync(join(tmpdir(), "footer-codex-"));
	process.env.CLAUDE_CONFIG_DIR = mkdtempSync(join(tmpdir(), "footer-claude-"));
	writeFileSync(join(process.env.CODEX_HOME, "auth.json"), JSON.stringify({ tokens: { access_token: "tok", account_id: "acct" } }));
	const fetch = globalThis.fetch;
	let headers: any;
	globalThis.fetch = (async (_url: string, init: any) => {
		headers = init.headers;
		const window = (used_percent: number, limit_window_seconds: number) => ({ used_percent, limit_window_seconds, reset_after_seconds: 1, reset_at: 1791048682 });
		return Response.json({ rate_limit: { primary_window: window(12, 18_000), secondary_window: window(85, 604_800) } });
	}) as any;
	const status = new Promise((resolve) => {
		const ctx = { mode: "tui", ui: { theme: { fg: (_color: string, text: string) => `<${text}>` }, setStatus: (key: string, text?: string) => key === "gpt" && resolve(text) } };
		handlers.agent_end({}, ctx);
	});
	try {
		assert.match(String(await status), /^<gpt 5h 12% · 7d 85% ↻\S+ \d\d:\d\d>$/);
	} finally {
		globalThis.fetch = fetch;
	}
	assert.deepEqual(headers, { Authorization: "Bearer tok", "ChatGPT-Account-Id": "acct" });
});

test("the Claude subscription's usage, read with Claude Code's login, shows when the session starts", async () => {
	const handlers: Record<string, any> = {};
	footer({ on: (event: string, handler: any) => (handlers[event] = handler) } as any);
	// Fresh dirs: a lookup an earlier test started must not find this login once fetch is real again, nor this test's gpt lookup one.
	process.env.CODEX_HOME = mkdtempSync(join(tmpdir(), "footer-codex-"));
	process.env.CLAUDE_CONFIG_DIR = mkdtempSync(join(tmpdir(), "footer-claude-"));
	writeFileSync(join(process.env.CLAUDE_CONFIG_DIR, ".credentials.json"), JSON.stringify({ claudeAiOauth: { accessToken: "ctok" } }));
	const fetch = globalThis.fetch;
	let headers: any;
	globalThis.fetch = (async (url: string, init: any) => {
		if (!url.includes("anthropic")) return new Response(null, { status: 401 });
		headers = init.headers;
		// Seen: no 5h window while it is unused.
		return Response.json({}, { headers: { "anthropic-ratelimit-unified-7d-utilization": "0.17", "anthropic-ratelimit-unified-7d-reset": "1794607200" } });
	}) as any;
	const status = new Promise((resolve) => {
		const ctx = { mode: "tui", ui: { theme: { fg: (_color: string, text: string) => `<${text}>` }, setStatus: (key: string, text?: string) => key === "claude" && resolve(text), setFooter: () => {} } };
		handlers.session_start({}, ctx);
	});
	try {
		assert.equal(await status, "claude 7d 17%");
	} finally {
		globalThis.fetch = fetch;
	}
	assert.equal(headers.Authorization, "Bearer ctok");
});

test("the Gemini usage, read with `agy -p /usage`, shows the Gemini group's 5h and weekly windows", async () => {
	const handlers: Record<string, any> = {};
	footer({ on: (event: string, handler: any) => (handlers[event] = handler) } as any);
	// No logins, so the gpt and claude lookups this prompt end also starts stop before any request.
	process.env.CODEX_HOME = mkdtempSync(join(tmpdir(), "footer-codex-"));
	process.env.CLAUDE_CONFIG_DIR = mkdtempSync(join(tmpdir(), "footer-claude-"));
	// The shape agy 1.5.22 printed, trimmed.
	const bucket = (window: string, remaining_fraction: number | undefined, reset_time: string) => ({ id: window, window, remaining_fraction, reset_time });
	process.env.AGY_USAGE = join(bin, "usage.json");
	writeFileSync(process.env.AGY_USAGE, JSON.stringify({ status: "SUCCESS", command: { name: "usage", data: { groups: [
		{ name: "Gemini Models", buckets: [bucket("weekly", 0.15, "2026-12-08T08:04:16Z"), bucket("5h", 0.9930271506309509, "2026-12-02T10:02:26Z")] },
		{ name: "Claude and GPT models", buckets: [bucket("weekly", undefined, "1970-01-01T00:00:00Z")] },
	] } } }));
	try {
		const status = await new Promise((resolve) => {
			const ctx = { mode: "tui", ui: { theme: { fg: (_color: string, text: string) => `<${text}>` }, setStatus: (key: string, text?: string) => key === "gemini" && resolve(text) } };
			handlers.agent_end({}, ctx);
		});
		assert.match(String(status), /^<gemini 5h 1% · 7d 85% ↻\S+ \d\d:\d\d>$/);
	} finally {
		delete process.env.AGY_USAGE;
	}
});

test("before router/auto's first route, the footer says the model is still to be picked, without a thinking level", () => {
	const lines = renderFooter({ id: "auto", api: "pi-virtual", reasoning: true }, [], {});
	assert.equal(lines[1], "━━━━━━━━── 80%/100k (auto) | auto (picks on first message)");
});

test("usage that cannot be read shows as `?` when the session starts, Gemini's after `gemini …` while agy answers", async () => {
	const handlers: Record<string, any> = {};
	footer({ on: (event: string, handler: any) => (handlers[event] = handler) } as any);
	// Fresh dirs: a lookup an earlier test started, still waiting on `security`, must not find these logins once fetch is real again.
	process.env.CODEX_HOME = mkdtempSync(join(tmpdir(), "footer-codex-"));
	process.env.CLAUDE_CONFIG_DIR = mkdtempSync(join(tmpdir(), "footer-claude-"));
	writeFileSync(join(process.env.CODEX_HOME, "auth.json"), JSON.stringify({ tokens: { access_token: "tok", account_id: "acct" } }));
	writeFileSync(join(process.env.CLAUDE_CONFIG_DIR, ".credentials.json"), JSON.stringify({ claudeAiOauth: { accessToken: "ctok" } }));
	const fetch = globalThis.fetch;
	globalThis.fetch = (async () => new Response(null, { status: 429 })) as any;
	const statuses: Record<string, string> = {};
	let first: string | undefined;
	try {
		await new Promise<void>((resolve) => {
			const setStatus = (key: string, text: string) => {
				first ??= text;
				statuses[key] = text;
				if (Object.values(statuses).filter((t) => t.endsWith("?")).length === 3) resolve();
			};
			handlers.session_start({}, { mode: "tui", ui: { theme: { fg: (_c: string, t: string) => t }, setStatus, setFooter: () => {} } });
		});
	} finally {
		globalThis.fetch = fetch;
	}
	assert.equal(first, "gemini …");
	assert.deepEqual(statuses, { gpt: "gpt ?", claude: "claude ?", gemini: "gemini ?" });
});
