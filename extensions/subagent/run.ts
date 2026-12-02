import { spawn } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { AgentToolResult, ThinkingLevel } from "@earendil-works/pi-agent-core";
import type { Message } from "@earendil-works/pi-ai";
import { withFileMutationQueue } from "@earendil-works/pi-coding-agent";
import { credentialPaths } from "../mode.ts";
import type { AgentConfig, AgentScope } from "./agents.ts";

export interface UsageStats {
	input: number;
	output: number;
	cacheRead: number;
	cacheWrite: number;
	cost: number;
	contextTokens: number;
	turns: number;
}

export interface SingleResult {
	agent: string;
	agentSource: "user" | "project" | "unknown";
	task: string;
	exitCode: number;
	messages: Message[];
	stderr: string;
	usage: UsageStats;
	model?: string;
	stopReason?: string;
	errorMessage?: string;
	step?: number;
}

export interface SubagentDetails {
	mode: "single" | "parallel" | "chain";
	agentScope: AgentScope;
	projectAgentsDir: string | null;
	results: SingleResult[];
}

export function getFinalOutput(messages: Message[]): string {
	for (let i = messages.length - 1; i >= 0; i--) {
		const msg = messages[i];
		if (msg.role === "assistant") {
			for (const part of msg.content) {
				if (part.type === "text") return part.text;
			}
		}
	}
	return "";
}

export function isFailedResult(result: SingleResult): boolean {
	return result.exitCode !== 0 || result.stopReason === "error" || result.stopReason === "aborted";
}

export function getResultOutput(result: SingleResult): string {
	if (isFailedResult(result)) {
		return result.errorMessage || result.stderr || getFinalOutput(result.messages) || "(no output)";
	}
	return getFinalOutput(result.messages) || "(no output)";
}

async function writePromptToTempFile(agentName: string, prompt: string): Promise<{ dir: string; filePath: string }> {
	const tmpDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "pi-subagent-"));
	const safeName = agentName.replace(/[^\w.-]+/g, "_");
	const filePath = path.join(tmpDir, `prompt-${safeName}.md`);
	await withFileMutationQueue(filePath, async () => {
		await fs.promises.writeFile(filePath, prompt, { encoding: "utf-8", mode: 0o600 });
	});
	return { dir: tmpDir, filePath };
}

function getPiInvocation(args: string[]): { command: string; args: string[] } {
	const currentScript = process.argv[1];
	const isBunVirtualScript = currentScript?.startsWith("/$bunfs/root/");
	if (currentScript && !isBunVirtualScript && fs.existsSync(currentScript)) {
		return { command: process.execPath, args: [currentScript, ...args] };
	}

	const execName = path.basename(process.execPath).toLowerCase();
	const isGenericRuntime = /^(node|bun)(\.exe)?$/.test(execName);
	if (!isGenericRuntime) {
		return { command: process.execPath, args };
	}

	return { command: "pi", args };
}

export type OnUpdateCallback = (partial: AgentToolResult<SubagentDetails>) => void;

export interface DispatchDefaults {
	model?: string;
	thinkingLevel?: ThinkingLevel;
}

export async function runSingleAgent(
	defaultCwd: string,
	dispatchDefaults: DispatchDefaults,
	agents: AgentConfig[],
	agentName: string,
	task: string,
	cwd: string | undefined,
	step: number | undefined,
	signal: AbortSignal | undefined,
	onUpdate: OnUpdateCallback | undefined,
	makeDetails: (results: SingleResult[]) => SubagentDetails,
	// The child starts in plan mode (the review gate's reviewer), as it does for `mode: plan` or while this pi is in plan.
	forcePlan = false,
): Promise<SingleResult> {
	const agent = agents.find((a) => a.name === agentName);

	if (!agent) {
		const available = agents.map((a) => `"${a.name}"`).join(", ") || "none";
		return {
			agent: agentName,
			agentSource: "unknown",
			task,
			exitCode: 1,
			messages: [],
			stderr: `Unknown agent: "${agentName}". Available agents: ${available}.`,
			usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, contextTokens: 0, turns: 0 },
			step,
		};
	}

	// mode.ts's state, read through globalThis rather than an import.
	const plan = forcePlan || agent.mode === "plan" || (globalThis as any)[Symbol.for("pi-halfmoon-setup/mode")]?.mode === "plan";
	if (agent.model?.startsWith("agy/")) return runAgy(agent, task, cwd ?? defaultCwd, step, signal, onUpdate, makeDetails, plan);

	const args: string[] = ["--mode", "json", "-p", "--no-session"];
	const inheritsDispatchConfig = !agent.model;
	const model = agent.model ?? dispatchDefaults.model;
	if (model) args.push("--model", model);
	if (inheritsDispatchConfig && dispatchDefaults.thinkingLevel) {
		args.push("--thinking", dispatchDefaults.thinkingLevel);
	}
	if (agent.tools && agent.tools.length > 0) args.push("--tools", agent.tools.join(","));
	// `=true`: a bare --plan would take the task as its value.
	if (plan) args.push("--plan=true");

	let tmpPromptDir: string | null = null;
	let tmpPromptPath: string | null = null;

	const currentResult: SingleResult = {
		agent: agentName,
		agentSource: agent.source,
		task,
		exitCode: -1, // -1 = still running, as in parallel's placeholders; the process's exit code replaces it
		messages: [],
		stderr: "",
		usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, contextTokens: 0, turns: 0 },
		model,
		step,
	};

	const emitUpdate = () => {
		if (onUpdate) {
			onUpdate({
				content: [{ type: "text", text: getFinalOutput(currentResult.messages) || "(running...)" }],
				details: makeDetails([currentResult]),
			});
		}
	};

	try {
		if (agent.systemPrompt.trim()) {
			const tmp = await writePromptToTempFile(agent.name, agent.systemPrompt);
			tmpPromptDir = tmp.dir;
			tmpPromptPath = tmp.filePath;
			args.push("--append-system-prompt", tmpPromptPath);
		}

		args.push(`Task: ${task}`);
		let wasAborted = false;

		const exitCode = await new Promise<number>((resolve) => {
			const invocation = getPiInvocation(args);
			const proc = spawn(invocation.command, invocation.args, {
				cwd: cwd ?? defaultCwd,
				shell: false,
				stdio: ["ignore", "pipe", "pipe"],
			});
			let buffer = "";

			const processLine = (line: string) => {
				if (!line.trim()) return;
				let event: any;
				try {
					event = JSON.parse(line);
				} catch {
					return;
				}

				if (event.type === "message_end" && event.message) {
					const msg = event.message as Message;
					currentResult.messages.push(msg);

					if (msg.role === "assistant") {
						currentResult.usage.turns++;
						const usage = msg.usage;
						if (usage) {
							currentResult.usage.input += usage.input || 0;
							currentResult.usage.output += usage.output || 0;
							currentResult.usage.cacheRead += usage.cacheRead || 0;
							currentResult.usage.cacheWrite += usage.cacheWrite || 0;
							currentResult.usage.cost += usage.cost?.total || 0;
							currentResult.usage.contextTokens = usage.totalTokens || 0;
						}
						if (!currentResult.model && msg.model) currentResult.model = msg.model;
						if (msg.stopReason) currentResult.stopReason = msg.stopReason;
						if (msg.errorMessage) currentResult.errorMessage = msg.errorMessage;
					}
					emitUpdate();
				}

				if (event.type === "tool_result_end" && event.message) {
					currentResult.messages.push(event.message as Message);
					emitUpdate();
				}
			};

			proc.stdout.on("data", (data) => {
				buffer += data.toString();
				const lines = buffer.split("\n");
				buffer = lines.pop() || "";
				for (const line of lines) processLine(line);
			});

			proc.stderr.on("data", (data) => {
				currentResult.stderr += data.toString();
			});

			proc.on("close", (code) => {
				if (buffer.trim()) processLine(buffer);
				resolve(code ?? 0);
			});

			proc.on("error", () => {
				resolve(1);
			});

			if (signal) {
				const killProc = () => {
					wasAborted = true;
					proc.kill("SIGTERM");
					setTimeout(() => {
						// proc.killed only says a signal was sent; exitCode/signalCode say the child is gone.
						if (proc.exitCode === null && proc.signalCode === null) proc.kill("SIGKILL");
					}, 5000);
				};
				if (signal.aborted) killProc();
				else signal.addEventListener("abort", killProc, { once: true });
			}
		});

		currentResult.exitCode = exitCode;
		if (wasAborted) throw new Error("Subagent was aborted");
		return currentResult;
	} finally {
		if (tmpPromptPath)
			try {
				fs.unlinkSync(tmpPromptPath);
			} catch {
				/* ignore */
			}
		if (tmpPromptDir)
			try {
				fs.rmdirSync(tmpPromptDir);
			} catch {
				/* ignore */
			}
	}
}

/**
 * Runs an `agy/<id>` agent with `agy -p` (Gemini through the Antigravity CLI). agy's per-session settings allow writes
 * only in the cwd (none for an agent whose tools list neither write nor edit) and deny commands, URL execution, MCP tools,
 * writes to .git and reads of the credential paths: agy's own tool rules, not OS isolation.
 */
async function runAgy(
	agent: AgentConfig,
	task: string,
	cwd: string,
	step: number | undefined,
	signal: AbortSignal | undefined,
	onUpdate: OnUpdateCallback | undefined,
	makeDetails: (results: SingleResult[]) => SubagentDetails,
	plan: boolean,
): Promise<SingleResult> {
	const result: SingleResult = {
		agent: agent.name,
		agentSource: agent.source,
		task,
		exitCode: -1,
		messages: [],
		stderr: "",
		usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, contextTokens: 0, turns: 0 },
		model: agent.model,
		step,
	};
	// agy missing, out of quota or failing: the main model falls back to doing the work itself.
	const fail = (why: string) => Object.assign(result, { exitCode: 1, stopReason: "error", errorMessage: `${why}. Gemini (agy) is unavailable for this call; do the task yourself instead of retrying.` });
	const emitUpdate = () =>
		onUpdate?.({ content: [{ type: "text", text: getFinalOutput(result.messages) || "(running...)" }], details: makeDetails([result]) });
	if (plan) return fail("agy agents do not run in plan mode");

	let dir: string;
	try {
		dir = fs.realpathSync(cwd);
	} catch (e) {
		return fail(`agy: ${(e as Error).message}`);
	}
	const readOnly = !!agent.tools && !agent.tools.includes("write") && !agent.tools.includes("edit");
	const deny = ["command(*)", "execute_url(*)", "mcp(*)", `write_file(${dir}/.git)`, ...credentialPaths().map((p) => `read_file(${p})`)];
	const settings = {
		permissions: { allow: readOnly ? [] : [`write_file(${dir})`], deny: readOnly ? [...deny, "write_file(*)"] : deny },
		trustedWorkspaces: [dir],
	};
	const prompt = agent.systemPrompt.trim() ? `${agent.systemPrompt.trim()}\n\nTask: ${task}` : `Task: ${task}`;
	const id = agent.model!.slice(4);
	// Outside the cwd, so the log is not a file agy or git sees in the project.
	const logDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "pi-agy-"));

	try {
		// Checked after the last await, so an abort during setup never launches agy; from here to the listener is synchronous.
		if (signal?.aborted) throw new Error("Subagent was aborted");
		// The mode read before the await is stale if the user switched to plan meanwhile.
		if ((globalThis as any)[Symbol.for("pi-halfmoon-setup/mode")]?.mode === "plan") return fail("agy agents do not run in plan mode");
		let stdout = "";
		let wasAborted = false;
		emitUpdate();
		const { code, sig } = await new Promise<{ code: number | null; sig: NodeJS.Signals | null }>((resolve) => {
			const args = ["-p", prompt, "--model", id, "--mode", "accept-edits", "--settings", JSON.stringify(settings), "--output-format", "json", "--log-file", path.join(logDir, "agy.log")];
			const proc = spawn("agy", args, { cwd: dir, shell: false, stdio: ["ignore", "pipe", "pipe"] });
			// Decoded per stream, so a multibyte character split across chunks stays whole.
			proc.stdout.setEncoding("utf8").on("data", (d) => (stdout += d));
			proc.stderr.setEncoding("utf8").on("data", (d) => (result.stderr += d));
			proc.on("close", (code, sig) => resolve({ code, sig }));
			proc.on("error", (e) => {
				result.stderr += e.message;
				resolve({ code: 1, sig: null });
			});
			signal?.addEventListener(
				"abort",
				() => {
					wasAborted = true;
					proc.kill("SIGTERM");
					setTimeout(() => {
						if (proc.exitCode === null && proc.signalCode === null) proc.kill("SIGKILL");
					}, 5000);
				},
				{ once: true },
			);
		});
		if (wasAborted) throw new Error("Subagent was aborted");

		let j: any;
		try {
			j = JSON.parse(stdout);
		} catch {
			/* j stays undefined */
		}
		const response = typeof j?.response === "string" ? j.response.trim() : "";
		const denied: unknown[] = Array.isArray(j?.denied_actions) ? j.denied_actions : [];
		if (!j || typeof j !== "object") fail(`agy printed no JSON (exit ${code ?? sig}): ${result.stderr.slice(-500)}`);
		else if (j.status !== "SUCCESS") fail(`agy: ${j.error ?? j.status}`);
		else if (!response && denied.length > 0)
			fail(`agy stopped after a denied action (${denied.map((d: any) => d?.action ?? String(d)).join(", ")}); files may be partly edited, check git diff`);
		else if (code !== 0 || sig) fail(`agy exited ${sig ?? code}`);
		else if (!response) fail("agy returned no response");
		else {
			const n = (k: string) => Number(j.usage?.[k]) || 0;
			const input = n("input_tokens");
			const output = n("output_tokens") + n("thinking_tokens");
			const cacheRead = n("cache_read_tokens");
			const totalTokens = n("total_tokens");
			const cost = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 };
			result.messages.push({ role: "assistant", content: [{ type: "text", text: response }], api: "agy", provider: "agy", model: id, stopReason: "stop", timestamp: Date.now(), usage: { input, output, cacheRead, cacheWrite: 0, totalTokens, cost } } as Message);
			result.usage = { input, output, cacheRead, cacheWrite: 0, cost: 0, contextTokens: totalTokens, turns: 1 };
			Object.assign(result, { exitCode: 0, stopReason: "stop" });
		}
		emitUpdate();
		return result;
	} finally {
		fs.rmSync(logDir, { recursive: true, force: true });
	}
}
