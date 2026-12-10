# pi-halfmoon-setup

**English** | [한국어](README.ko.md)

[![test](https://github.com/halfmoon-mind/pi-halfmoon-setup/actions/workflows/test.yml/badge.svg)](https://github.com/halfmoon-mind/pi-halfmoon-setup/actions/workflows/test.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

> A personal [pi](https://pi.dev) package that picks a model from the first request and splits work across role-based agents.

Same model router, subagents, and workflow prompts on every machine. `router/auto` classifies the first user message **once** and keeps that tier for the whole session, so model switches never break the prompt cache. (Exception: a question-only `quick` session re-classifies each message until one needs more than Sonnet.)

```mermaid
flowchart LR
  req[First request] --> cls{"Haiku classifies once<br/>(fallback: Opus)"}
  cls -->|quick| sonnet[Sonnet]
  cls -->|standard| opus[Opus]
  cls -->|deep| fable[Fable]
```

```mermaid
flowchart LR
  scout["scout<br/>Haiku"] --> planner["planner<br/>Opus"] --> pr["plan-reviewer<br/>GPT-6.2 Sol"] --> worker["worker<br/>Opus"] --> reviewer["reviewer<br/>GPT-6.2 Sol"]
```

**Contents:** [Features](#features) · [Quick start](#quick-start) · [Usage](#usage) · [Model selection](#model-selection) · [Troubleshooting](#troubleshooting) · [Development](#development)

---

## Features

| Feature | What it does |
|---|---|
| **Per-session routing** | Main session on Opus, quick questions on Sonnet; large, cross-cutting or logic-heavy (`deep`) work on Fable; Opus at high thinking |
| **Haiku classifier** | Claude Haiku picks the tier through your `claude` login; falls back to Opus |
| **Role-based subagents** | Explore, plan, implement, and review in isolated contexts |
| **Workflow commands** | `/implement`, `/scout-and-plan`, `/implement-and-review`, `/deep` |
| **Plan first** | Anything bigger than a quick fix gets a reviewed plan file, then builds in a new session or a worker subagent depending on how full the session is |
| **Review gate** | Another model family reviews each prompt's changes before pi stops and sends blocking issues back |
| **Prompt timing** | Live elapsed time in the footer, a summary line after each prompt, and typical bash durations ([details](#prompt-timing)) |
| **Claude CLI provider** | Uses your logged-in `claude` CLI as a pi model provider |
| **PDF & Office reading** | `read` sends text, plus images only for pages/slides that need them |
| **Modes** | Shift+Tab switches auto (a classifier blocks risky bash, write and edit) and plan (read-only) |

## Quick start

**Requires:** `pi` and Claude Code's `claude` on your PATH. This repo is a package pi loads, not a standalone app.

### 1. Install

```bash
curl -fsSL https://raw.githubusercontent.com/halfmoon-mind/pi-halfmoon-setup/main/setup.sh | bash
# or, from a clone:
./setup.sh
```

On macOS, `setup.sh` installs or signs in to only what is missing, so re-running it changes nothing. On Linux it prints the steps instead, starting with `apt-get install poppler-utils pandoc libreoffice`.

<details>
<summary>What <code>setup.sh</code> does</summary>

- Installs with Homebrew:
  - **poppler** — PDF reading
  - **pandoc** — Word files
  - **LibreOffice** — PowerPoint slide images (without it, those slides come with their embedded pictures only)
- Installs this package: `pi install git:github.com/halfmoon-mind/pi-halfmoon-setup`
- Runs `claude auth login` and `pi auth login openai`
- Adds [the recommended settings](#recommended-settings) to `~/.pi/agent/settings.json` where those keys are not set yet
- Adds `"app.thinking.cycle": "alt+t"` to `~/.pi/agent/keybindings.json` when no thinking-level binding is set, so Shift+Tab can switch [modes](#modes)

</details>

<details>
<summary>Using a local checkout</summary>

Install the checkout (it has no runtime dependencies, so no `npm ci`). Do this before `setup.sh`, which then finds the checkout in `pi list`. After editing, run `/reload` in pi.

```bash
pi install ~/projects/pi-halfmoon-setup
```

</details>

### 2. OpenAI access

The `reviewer`, `plan-reviewer`, and `deep-worker` agents and the review gate use the `openai` provider. A ChatGPT subscription works — `setup.sh` signs in with `pi auth login openai`, or run `/login` in pi. Or use an API key:

```bash
export OPENAI_API_KEY="<your-api-key>"
```

### 3. Run

```bash
pi --model router/auto
```

Or pick `router/auto` with `/model` while pi is running.

At startup, pi warns about anything missing (the `claude` CLI or its login, `openai` credentials, poppler, pandoc, LibreOffice), and a line above the editor lists the workflow commands until the first prompt.

### Recommended settings

Set these in `~/.pi/agent/settings.json` on each machine (`setup.sh` adds any that are missing). A running pi keeps the old values until it restarts.

| Key | Effect |
|---|---|
| `"quietStartup": "header"` | Hides pi's list of loaded skills and extensions |
| `"hideThinkingBlock": true` | Keeps thinking folded until `Ctrl+T`; the tool calls already show where the work is heading. A folded block draws nothing, not even `Thinking...`. Startup warns until this key is set; set `false` to keep thinking shown and drop the warning |
| `"steeringMode": "all"` | Delivers every queued steer together on the next turn, instead of one per turn |
| `"followUpMode": "all"` | Same for follow-ups, which still wait until the agent would stop |

A collapsed bash call shows the model-written description when there is one, otherwise its command's first line (minus a leading `cd` into the session's directory). `Ctrl+O` shows the command as written.

## Usage

Type a prompt command followed by the task:

```text
/scout-and-plan Investigate the login flow and plan better session-expiry handling
/implement Add a theme option to the config file
/implement-and-review Fix the API response parsing error and review the fix
/deep Make the token bucket rate limiter hold its limit under concurrent requests
```

| Command | Steps | Result |
|---|---|---|
| `/scout-and-plan` | scout → planner → plan-reviewer | Exploration and a reviewed plan, no implementation |
| `/implement` | scout → planner → plan-reviewer → worker | Implementation after exploration, planning, and plan review |
| `/implement-and-review` | worker → reviewer → worker | Implementation, review, and fixes for Critical issues |
| `/deep` | deep-worker (→ worker if it escalates) | One logic-heavy goal on GPT-6.2 Sol, handed to the worker when evidence cannot settle a decision |

`/scout-and-plan`, `/implement` and `/implement-and-review` use the `subagent` tool's `chain` mode, passing each step's output to the next with `{previous}`; `/deep` is one `deep-worker` call, then a `worker` call if its output starts with `ESCALATE:`. The tool also supports a single agent (`agent` + `task`) and parallel runs (`tasks`).

Collapsed, a subagent run is one line per agent: its current tool call while running, the first line of its answer (or error) once done, and `waiting` for chain steps not started yet. `Ctrl+O` shows each task, its tool calls, and its full output.

### Workflow

- **Plan first and handoff** — a change bigger than a quick fix first goes through `planner` and `plan-reviewer` to a plan in `docs/plans/<name>.md`; the `handoff` tool runs its build here through a `worker` subagent, or in a new session when this one is full.
- **Review gate** — before pi stops, the `reviewer` agent reviews the prompt's changes and, on a `BLOCK`, sends the issues back to the model. `/review-gate on` and `/review-gate off` turn it on and off.

See [docs/workflow.md](docs/workflow.md) for details.

### Prompt timing

The footer's second line ticks the elapsed time after the context bar while a prompt runs, and one line after it gives the total, the agent time, and the slowest tools. While a bash command runs, the footer shows how long it usually takes, and a run past twice that tells the model.

Durations live in `~/.pi/agent/bash-times.json`, which stores only a hash of the directory and command, the executable's name, and the last 10 times — no paths or arguments.

### File reading

- **PDF** — each page's text, plus an image of only the pages with figures or no text.
- **Word / Excel / PowerPoint** — text with tracked changes, comments, formulas, chart data, and speaker notes, plus an image of only the slides that need one.

See [docs/file-reading.md](docs/file-reading.md) for how pages and slides are picked and the measurements.

### Modes

Shift+Tab (or `/mode`) switches auto and plan. In auto, `openai/gpt-6.1-terra` rates each bash, powershell, write or edit call that is not plainly harmless before it runs and blocks the high-risk ones; you are asked only after repeated blocks. In plan, write and edit work only on `docs/plans/*.md`, handoff is refused, and bash that may change state is blocked. Both refuse reading the listed credential paths. These are tool policies, not OS isolation.

See [docs/modes.md](docs/modes.md) for the rules, what goes to OpenAI, the Shift+Tab setup, and what it does not cover.

## Model selection

`router/auto` classifies the first user message into a tier; `standard` runs at `high` thinking, and the other tiers at `medium`:

| Tier | Model |
|---|---|
| `quick` | Sonnet |
| `standard` | Opus |
| `deep` | Fable |

When classification fails, it uses `standard` on Opus. See [docs/routing.md](docs/routing.md) for the full tier table, the classifier, and the dataset log.

### Agents

| Agent | Model | Role |
|---|---|---|
| `scout` | `pi-claude-cli/claude-haiku:high` | Reads the code and summarizes relevant files and key context |
| `planner` | `pi-claude-cli/claude-opus:high` | Writes an implementation plan from the exploration and requirements |
| `plan-reviewer` | `openai/gpt-6.2-sol:medium` | Fixes blockers in the plan with a different model family before the worker runs it |
| `worker` | `pi-claude-cli/claude-opus:high` | Implements the assigned task |
| `deep-worker` | `openai/gpt-6.2-sol:medium` | Delivers one logic-heavy goal that tests can settle, or replies `ESCALATE` (oh-my-openagent's deep-low lane) |
| `reviewer` | `openai/gpt-6.2-sol:high` | Reviews code quality and security with a different model family; the review gate runs it at `medium` thinking |
| `writer` | `agy/gemini-4-neon-high` | Drafts and edits documents and copy (listings, intros, cover letters) with Gemini through the Antigravity CLI; a draft for the chat comes back in its reply, without a file. When the main model is writing or rewriting a paragraph or more of prose (a new section, a guide, the fixed wording a generator emits), a system prompt rule (from the `subagent` tool) has it ask writer to draft it, naming the file paths and the facts it verified in the code, and never passing user data, personal information or real records, not even through the files writer reads; the main model fixes a sentence or two of fact itself, and tables, numbers, finding lists and other text computed from data are made by code, not by writer |
| `doc-reviewer` | `agy/gemini-4-neon-high` | Reviews documents for contradictions, inconsistencies and improvements with Gemini; read-only. When the main model checks docs for awkward wording, contradictions between docs or translation mismatches, a system prompt rule has it give doc-reviewer the doc file paths (never files holding user data, personal information or real records), check claims against the code itself, and merge both into one report |

- Claude model names are partial names that pi resolves. Set roles and models in [`agents/`](agents/).
- If [pi-web-access](https://www.npmjs.com/package/pi-web-access) is installed (`pi install npm:pi-web-access`), `scout`, `planner` and `plan-reviewer` can use its `web_search`, `fetch_content` and `get_search_content` tools; without it the names are ignored. `reviewer`, which the review gate also runs, does not get them: no mode gate checks those tools, so prompt injection in reviewed code could send data anywhere.
- The `subagent` tool lists agents with their `description`, so the main model can delegate on its own (e.g. a logic-heavy subtask to `deep-worker`). Run `/reload` after adding an agent.
- An `agy/<id>` model runs that agent with `agy -p` (if `agy` is missing, out of quota or fails, the call fails with a note telling the main model to do the task itself; needs `agy` on PATH and an agy login; ids come from `agy models`, effort is in the id; it uses the agy subscription quota) in accept-edits mode, with per-session settings that allow writes only in its cwd and deny shell commands, URL execution, MCP tools, writes to `.git` and reads of the credential paths (an agent whose `tools` lists tools but not write or edit gets no writes at all; an empty `tools` counts as unset, so it can write). Since commands are denied it cannot search, so the task must name the files. What it reads goes to Google under the agy account. These are agy's own tool rules, not OS isolation. It is refused in plan mode. [Antigravity's terms](https://antigravity.google/terms) §6 allow calling agy as a subagent from another harness, but its FAQ still says wrapping agy in third-party coding agents is not supported on consumer plans.

**Agent scope:**

| `agentScope` | Loads | Priority on name collision |
|---|---|---|
| `"user"` (default) | Package agents + `~/.pi/agent/agents/` | User agents win |
| `"both"` | The above + project `.pi/agents/` | Project agents win |
| `"project"` | Project `.pi/agents/` only | — |

## Troubleshooting

| Symptom | What to check |
|---|---|
| Every new session warns `classifier unavailable` | `claude` is on your PATH and `claude auth login` is done |
| The `pi-claude-cli` provider fails to load | `claude` is on your PATH and `claude auth login` is done |
| `is not in the model catalog` | The chosen provider is loaded; check pi's model catalog |
| Auth errors in `deep-worker`, a review step, or the review gate | The `openai` provider's authentication and your access to the model |
| A project agent is not picked up | You pass `agentScope: "both"` or `"project"` |
| `pdfinfo not found` when reading a PDF | `brew install poppler` or `apt-get install poppler-utils` |
| `pandoc not found` when reading a .docx | `brew install pandoc` or `apt-get install pandoc` |
| A .pptx read says LibreOffice could not render the slides | `brew install --cask libreoffice`. Until then, those slides come with their embedded pictures only |

Claude requests run through `claude -p`, so Claude Code's user settings, hooks, and plugins can affect them. Its MCP servers and built-in tools are left out, except web search and fetch; pi's own tools reach Claude through an MCP server, and one `claude` process keeps the conversation between turns. Keep credentials and per-machine UI settings in each machine's pi and Claude config, not in this repository.

## Development

### Repository layout

```text
setup.sh                    Installs and signs in to what the package needs, skipping what is ready
agents/                     Role prompts and model settings
prompts/                    Workflow templates for slash commands
extensions/
  router.ts                 router/auto: classification, tiers and routing
  router.test.ts            Router tests
  mode.ts                   auto/plan modes: the pre-run classifier gate, Shift+Tab and /mode
  footer.ts                 Two-line footer with the routed tier and model, and the session ID's first 13 characters
  review-gate.ts            Stop-time review of each prompt's changes
  handoff.ts                Plan-first note, the handoff tool, and /handoff
  checks.ts                 The plan step format: parse, lint, and run a check
  pdf-read.ts               read for PDFs: page text plus images where needed
  office-read.ts            read for .docx, .xlsx and .pptx: text plus images where needed
  tab-follow-up.ts          Tab during a run holds a message and sends it once pi settles (after the review gate's turns), Alt+Up or Esc puts it back in the editor; a message left queued by an aborted run goes back to the editor; after a run, Haiku may suggest a dimmed reply that Tab or → inserts without sending (excerpts of the last assistant reply and the latest user message go to Haiku through `claude`)
  timing.ts                 Live prompt timer in the footer and a timing line after each prompt
  bash-times.ts             Typical bash durations per command, which timing.ts shows
  compact-tools.ts          Collapsed one-line rendering of read, grep, find, ls and bash calls
  startup.ts                Startup warnings and the workflow-command line
  test-hooks.ts             Loads pi's packages in tests the way pi does
  subagent/                 Subagent runs and agent discovery
  pi-claude-cli/            Claude CLI provider
docs/                       Reference: workflow, routing, file reading, modes
docs/images/                GitHub social preview image
bench/agent/                Agent eval set: pass and false-done rates per model
```

### Tests

Requires Node.js 22.18+ and pi installed. Run from the repository root:

```bash
npm test
```

<details>
<summary>What the tests cover</summary>

- **Router** — classification, fallback, model selection, and the Haiku call's arguments and failures
- **Subagent tool** — agent loading and chain runs
- **Review gate** — change detection, verdicts, and plan checks
- **Handoff** — session signals, the stay-or-leave decision and new session, and keeping plan files out of git
- **PDF read** — which pages get an image, and page ranges
- **Office read** — Word tracked changes, Excel cells and formulas, PowerPoint chart data, notes and pictures
- **Claude CLI provider** — system prompt handoff, tool calls, and CLI error handling

pi's packages load from the installed pi (`~/.pi/agent/install`), and fake processes stand in for `pi` and `claude`. Real provider authentication and full workflow runs need to be checked separately.

</details>

GitHub Actions runs the same tests on every push to main and every PR, and weekly against the newest pi from npm, so a pi update that breaks this package shows up right away.

### Eval set

`PI_EVAL=1` gates print mode (`pi -p`) like an interactive session: the plan-first note, `handoff` (which then never moves the build to a new session), plan checks, and the review gate. Subagents run in json mode and are never gated.

`bench/agent/` holds 14 tasks that measure pass rate and false-done rate per model, with and without the gate:

```bash
node --import ./extensions/test-hooks.ts bench/agent/run.ts --dry
```

`--dry` checks the fixtures with no model calls, but needs the installed pi since it loads pi's packages through `test-hooks.ts`. Real runs are manual and billed, and a gate run needs `/review-gate on`; see [`bench/agent/README.md`](bench/agent/README.md).

## License and attribution

[MIT](LICENSE). The `subagent` extension comes from pi's examples, modified to load this package's agents. The Claude CLI provider is `pi-claude-cli` 0.3.1, modified for pi 0.99, and includes its [MIT license](extensions/pi-claude-cli/LICENSE).
