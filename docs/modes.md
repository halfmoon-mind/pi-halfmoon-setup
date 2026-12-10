# Modes

**English** | [한국어](modes.ko.md)

`extensions/mode.ts` checks each tool call before it runs and never asks per call. There are two modes, shown on the footer's second line before the model as `[auto mode]` or `[plan mode]`. Shift+Tab (or `/mode`) switches between them. These are tool policies decided by a classifier, not OS isolation: every call that runs has your full permissions.

## auto

The default. A call runs unrated when it is plainly harmless; anything else goes to `openai/gpt-6.1-terra`, which rates it `low` or `high`. An overload is retried twice (after 1 s and 2 s), then `openai/gpt-6-luna` is tried once if the request has not timed out or been cancelled. An answer with no valid verdict is asked once more. Writing in temp dirs (`/tmp`, `/var/folders`, `$TMPDIR`) and running the project's own tests, builds, linters and check scripts for your task are rated low unless a high rule applies; a deploy, publish or release step still needs your request. Low runs silently. High is blocked, and the model is told why and not to retry or work around it. Each rating that gets a response is recorded in the session as a `mode-classifier` entry with the model that answered (`openai/gpt-6.1-terra` or `openai/gpt-6-luna`), its usage, the tool and the risk; one that throws records nothing.

- **bash** runs unrated only for listed read commands, alone or joined by `&&`, `||`, `;` or `|`, optionally after `cd` to an absolute or `~/` dir, with no other `&`, `>` or `<`, no backtick, `$` (outside single quotes) or newline; `2>&1`, `2>/dev/null` and `>/dev/null` are allowed. The commands: `ls`, `cat`, `head`, `tail`, `wc`, `pwd`, `echo`, `which`, `file`, `stat`, `du`, `df`, `tree`, `rg`, `grep`, `cut`, `nl`, `tr`, `sort`, `uniq` (options only), `sed -n` printing a line range (`10,20p`, `1,$p`), or `git` with `status`, `diff`, `log`, `show`, `rev-parse`, `ls-files` or `blame`. A credential path is checked from every dir the chain may be in, since a `cd` that fails before `;` leaves the shell where it was. Flags that make those write or run code (`rg --pre`, `git --output` or `--ext-diff`, `tree -o`, `file -C`, `sort -o` or `--compress-program`, and similar) an argument that names a credential path, and any glob, brace, `~user` or `..` operand (whose matches or target the gate cannot see, such as a symlink to a credential) send it to the classifier. `find` and `git branch` are always rated. A listed command can still run code through a repository config that was already planted (a git config that `git status` reads, for example); that is accepted.
- **powershell** is always rated, since PowerShell runs a parenthesized argument as a command.
- **write** and **edit** run unrated only for a path inside the project (pi's cwd) with no component starting with `.`, through no symlink, in a project that is not `/`, your home dir, or under a dot dir in your home. Everything else is rated.
- Other tools are not checked (see Not covered).

**Fallback.** Once this session has blocked 3 highs in a row or 20 in all (a high you approved does not count), a later high asks you `Auto mode: run this?` with the command (or tool and path) and the reason. Only Yes runs it; No or a dismissed dialog blocks it. Only with a UI and only in auto: a pi without a UI never asks.

**A failed check** (an error, a timeout, or no valid verdict after the second ask) is not a judgment of the call: with a UI it asks you `Auto mode: run this?` at once with the error, and without one it is blocked with a note that the model may run it once more. It never counts toward the 3 or 20. In plan it is blocked like any high.

## plan

For reading and planning. `pi --plan` starts in it.

- **write** and **edit** work only for a `.md` file under `docs/plans/` of the project, where no existing part of the path (`docs`, `plans`, the file) is a symlink; missing `docs/plans` directories are created, so a first plan can be written in plan mode. Anything else is refused.
- **handoff** is refused: building waits until you switch to auto.
- **bash** runs unrated for the same read commands as in auto; any other command is rated with a stricter rule (high if it may change project files, files outside temp dirs, Git state, installed packages or remote state, access credentials, or use the network; a name like `npm test` or `node -e` does not make it safe). High is blocked, with no fallback dialog. **powershell** is always rated the same way.
- Subagents started while this pi is in plan run in plan too (`--plan=true`).

## Both modes

- **Credential reads**: `read`, `grep`, `find` and `ls` are refused, with no classifier, when their target is under `~/.ssh` (except `config` and `known_hosts`), `~/.aws`, `~/.gnupg`, `~/.netrc`, `~/.config/gh` or pi's `auth.json`. A recursive `grep` or `find` over your home dir still reaches them.
- **What goes to OpenAI** for each rating: the call (bash/powershell command, or the write/edit path), its cwd and the mode; your last 5 messages on the session's current branch (oldest first, about 6000 chars in all, a long one cut in the middle); the latest handoff kickoff as the plan (3,000 chars at most), which gives context but never counts as your request; the agent's last 10 tool calls (name and arguments, 500 chars each; for write and edit only the path and the sizes of the other arguments, never the text); and whether this pi has no UI. Tool outputs, the agent's prose and thinking are not sent. No OpenAI auth, a timeout (30 s) or an invalid answer counts as high.
- A rating or a Yes that lands after its session ended, or after the call was aborted, runs nothing.

## The review gate and plan checks

- The review gate's `reviewer` always runs in plan, whatever its agent file says (a user `reviewer.md` replaces the package's, frontmatter included). Its task tells it not to bypass a denied command and to list what it could not run under `Unverified`. The package's `reviewer` runs on agy, which runs it with no commands and no writes at all, and gets the diff in its task instead.
- The checks a handoff plan lists run in the harness, outside the tool gate. In auto each is rated like a bash call at its cwd, with the plan file's text treated as untrusted, and a high, a failure or an abort means it is not run; `sudo`, `git push` and `rm -r` never run. In plan (also after a switch to plan mid-round) none runs, pi says so, and those checks run at the next prompt after you switch to auto.

## Switching

- **Shift+Tab** toggles auto and plan. pi binds Shift+Tab to cycling the thinking level by default, which keeps an extension from taking it, so `setup.sh` adds `"app.thinking.cycle": "alt+t"` to `~/.pi/agent/keybindings.json` (it leaves a binding you set alone, and warns if that binding is still Shift+Tab). Run `/reload` in a running pi afterwards.
- **`/mode`** shows the mode; `/mode auto` and `/mode plan` set it. The mode lasts across `/new`, `/resume` and `/reload` in the same pi process.
- **`pi --plan`** starts in plan. When a task follows, write `pi --plan=true "task"`: a bare `--plan` would take the task as its value.
- An agent file with `mode: plan` in its frontmatter (only that value counts) always starts its pi in plan; this package sets it on `reviewer`.

## Not covered

- A classifier is not a boundary: prompt injection in your messages, files or tool output can still get a harmful call rated low, and a call rated low runs with your full permissions. There is no OS isolation.
- Reads are not checked beyond the direct credential paths above, and other tools are not checked at all: web tools, MCP tools, and the Claude CLI's own WebSearch and WebFetch.
- Commands you type with `!` or `!!`.
- pi itself and the extensions it trusts, and the poppler, pandoc and LibreOffice converters `read` runs.
- agy agents (`reviewer`, `plan-reviewer`, `writer`, `doc-reviewer`): pi does not rate what they read or write; agy's own per-session rules deny them commands, URLs, MCP tools, the credential paths and agy's login, allow reads anywhere else, and allow writes only in the cwd, none for a read-only agent; pi's agy hook also denies `.env` files anywhere.
