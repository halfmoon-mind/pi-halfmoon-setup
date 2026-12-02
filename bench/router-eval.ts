// Reruns the current router classifier on prompts from the dataset log and compares tiers.
// Run: node bench/router-eval.ts [N]   (N latest distinct Haiku-classified prompts, default 40; spends N Haiku calls)
import { execFile } from "node:child_process";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";

const N = Number(process.argv[2] ?? 40);
if (!Number.isInteger(N) || N < 1) { console.error("N must be a positive integer"); process.exit(2); }

// router.ts imports pi packages at runtime (through handoff.ts); resolve them as the tests do before importing it.
await import("../extensions/test-hooks.ts");
const { SCHEMA, SYSTEM } = await import("../extensions/router.ts");

// Only the schema's tiers count, as in the router; anything else is a failure.
const TIERS: string[] = JSON.parse(SCHEMA).properties.tier.enum;
const OLD_TO_NEW: Record<string, string> = { quick: "quick", standard: "standard", complex: "standard", deep: "deep", "complex-high": "deep" };
const agentDir = process.env.PI_CODING_AGENT_DIR ?? join(homedir(), ".pi", "agent");
const lines = readFileSync(join(agentDir, "laya-dataset.jsonl"), "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line));

// Latest first, one entry per prompt.
const byPrompt = new Map<string, string>();
for (const line of lines.reverse()) {
	if (line.classifier !== "haiku" || !line.prompt || byPrompt.has(line.prompt)) continue;
	byPrompt.set(line.prompt, line.tier);
	if (byPrompt.size === N) break;
}

const counts: Record<string, number> = {};
let same = 0;
let failed = 0;
for (const [prompt, logged] of byPrompt) {
	const old = OLD_TO_NEW[logged] ?? logged;
	let tier: string;
	try {
		const run = promisify(execFile)("claude", ["-p", "--model", "haiku", "--output-format", "json", "--json-schema", SCHEMA, "--no-session-persistence", "--tools", "", "--setting-sources=", "--strict-mcp-config", "--disable-slash-commands", "--system-prompt", SYSTEM], { timeout: 30_000, killSignal: "SIGKILL" });
		run.child.stdin?.end(prompt);
		const result = JSON.parse((await run).stdout);
		tier = result.is_error ? "" : result.structured_output?.tier;
		if (!TIERS.includes(tier)) throw new Error("no tier");
	} catch {
		failed++;
		tier = "FAILED";
	}
	if (tier !== "FAILED") counts[tier] = (counts[tier] ?? 0) + 1;
	if (tier === old) same++;
	console.log(`${old} -> ${tier}  ${tier === old ? "same" : "CHANGED"}  ${prompt.replace(/\s+/g, " ").slice(0, 80)}`);
}

console.log(`\nprompts: ${byPrompt.size}`);
console.log(`new tiers: ${Object.entries(counts).map(([tier, n]) => `${tier} ${n}`).join(", ") || "none"}`);
console.log(`agreement: ${same}/${byPrompt.size - failed}`);
console.log(`failures: ${failed}`);
if (failed === byPrompt.size) process.exitCode = 1;
