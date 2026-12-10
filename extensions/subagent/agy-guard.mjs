// agy PreToolUse hook for the agy runs pi starts: run.ts installs it in agy's global hooks.json and sets PI_AGY_GUARD to
// the run's cwd, and without that variable it is never started. agy's own permission rules take no patterns, and a deny
// there overrides any allow, so two checks live here: a file tool on a .env file is denied wherever the file is, and a
// write outside the cwd is denied as an error the model sees, where headless agy would end the run with no answer.
// Printing nothing leaves the call to agy's rules, which also decide it when this hook fails.
import { realpathSync } from "node:fs";
import { basename, dirname, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

// .env and .env.<anything>, but not the committed templates.
const SECRET = /^\.env(\.(?!(example|sample|template)$).+)?$/;
// agy's tools that change files; a tool not named here (a read, or one unknown) is left to agy's rules.
const WRITES = /write|edit|create|delete|remove|rename|move|copy|replace|patch|save|append/;

/** p with symlinks resolved in its longest existing part, so /tmp/x and /private/tmp/x compare equal. */
function real(p) {
	try {
		return realpathSync(p);
	} catch {
		const up = dirname(p);
		return up === p ? p : resolve(real(up), basename(p));
	}
}

/** The hook's answer for an agy tool call made in dir, or undefined to leave it to agy's rules. */
export function decide(call, dir) {
	const paths = Object.entries(call?.args ?? {})
		.filter(([k, v]) => typeof v === "string" && v && /path|file|source|dest/i.test(k))
		.map(([, v]) => real(resolve(dir, v)));
	const secret = paths.find((p) => SECRET.test(basename(p)));
	if (secret) return { decision: "deny", reason: `${secret} may hold secrets, so it is not opened here.` };
	if (!WRITES.test(String(call?.name))) return undefined;
	const root = real(dir);
	const outside = paths.find((p) => p !== root && !p.startsWith(root + sep));
	if (outside) return { decision: "deny", reason: `Files can be changed only inside ${root}; ${outside} is outside it.` };
	return undefined;
}

// Run as the hook (node resolves the main module's symlinks, so argv[1] is compared resolved), not when imported.
if (process.argv[1] && real(process.argv[1]) === fileURLToPath(import.meta.url)) {
	let input = "";
	process.stdin.setEncoding("utf8");
	process.stdin.on("data", (d) => (input += d));
	process.stdin.on("end", () => {
		const dir = process.env.PI_AGY_GUARD;
		const answer = dir ? decide(JSON.parse(input).toolCall, dir) : undefined;
		if (answer) process.stdout.write(JSON.stringify(answer));
	});
}
