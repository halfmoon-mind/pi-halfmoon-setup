# Routing

**English** | [한국어](routing.ko.md)

## Router tiers

| Tier | Model setting | Used for |
|---|---|---|
| `quick` | `pi-claude-cli/claude-sonnet-*` | Greetings, and questions answerable from general knowledge or the conversation without reading code or files |
| `standard` | `pi-claude-cli/claude-opus-*` | Single features, bug fixes, ordinary debugging, reviews, docs, investigations (e.g. checking a session or log), questions about the project's code, tools or settings, design discussions. **Default fallback** |
| `deep` | `pi-claude-cli/claude-fable-*` | Work spanning many files or modules (large refactors, architecture changes, migrations), performance improvements, concurrency/state/intermittent-failure debugging, security, logic-heavy algorithms, subtle correctness, high-stakes design, math, backend internals, and planning such work |

The main session never runs on GPT. Opus is the default; a `quick` question runs on Sonnet at `medium` thinking, and each new user message in that session is classified again, so the session moves to Opus or Fable (and stays there) once a message asks for real work. That move costs one prompt-cache miss. `deep` work runs on Fable for the whole session. GPT stays in subagents, where a different model family reviews or takes logic-heavy subtasks. The tier still labels the work in the footer and the dataset log.

A Claude `-*` setting picks the newest numbered version of that family in the registered model catalog. Dated snapshots are excluded, so the actual model version depends on pi's catalog.

Claude Haiku classifies through `claude -p` with the same login as pi-claude-cli, so it counts against your subscription limits. It takes about 4 s (p50 3.8 s) and reads up to 16,000 characters of the user message. A missing `claude`, an error, a 30 s timeout, or an answer outside the schema makes the router use `standard`, and a quick session that hits one stays on `standard` for good. This is a **fallback for failed classification**; it does not switch to another provider when the chosen model fails to authenticate or respond.

Each tier runs at a fixed thinking level: `standard` (Opus) at `high`, `quick` and `deep` at `medium`. The classifier answers only the tier, with no effort: in the dataset log its effort was almost always `medium` or `high` with nothing showing which helped. pi's level goes to the `claude` CLI's `--effort` level of the same name for every Claude model. If you pick a thinking level yourself in pi, yours is used for the rest of the session. Picking the level pi was set to when the session was classified is not noticed, so the routed level stays. When the classifier cannot answer, the fallback `standard` tier also runs at `high`.

## Classifier

The router runs:

```bash
claude -p --model haiku --output-format json --json-schema <SCHEMA> --no-session-persistence --tools "" --setting-sources= --strict-mcp-config --disable-slash-commands --system-prompt <SYSTEM>
```

and reads the tier from `.structured_output`. The prompt goes on stdin, because `--tools ""` would take a positional argument after it as its own value. There is no `--bare`: it turns off OAuth and the keychain, so a subscription login could not answer. `--setting-sources=` keeps your hooks and CLAUDE.md away from Haiku.

There are no settings. To skip routing, pick a model with `/model`.

On 30 held-out hand-labelled prompts, Haiku got 28 right against 18 for the previous local classifier, and sent 0 of 20 real work requests to `quick` against its 6 of 20. Haiku's p50 latency was 3.8 s. These were measured on the earlier four-tier prompt. The current prompt was measured on 242 prompts from the dataset log, each labelled from what its session then did: in both of two runs 94% landed in the labelled tier or a tier the label also accepted, against 79% before it sent questions about the project's own code, tools or settings to `standard` (they had gone to `quick`), design discussions to `standard` rather than `deep`, and plans for deep work to `deep`. Standard requests sent to `quick` fell from 36–41 of 197 to 4 and those sent to `deep` from 18–22 to 9, while 15 of 23 deep requests are still found (14–16 before); in exchange, 10–11 of 22 questions answerable from the conversation alone now go to `standard`.

## Dataset log

Each newly routed session appends one JSON line, and a quick session one per classified message until it leaves quick, to `~/.pi/agent/laya-dataset.jsonl` (it follows `PI_CODING_AGENT_DIR`): `time`, `mode`, the prompt Haiku saw (up to 16,000 characters), `classifier`, the tier, model and thinking level used (`tier`, `model`, `thinkingLevel`), `userLevel` (your level when it was classified) when kept, and `unclassified` when the classifier failed, with no probabilities or score. Lines written before the 3-tier router can carry the legacy tiers `complex` and `complex-high` and an `effort` field (the classifier's answer in earlier versions, the tier's fixed level just before this). `session` matches the pi session file, whose `thinking_level_change` and `model_change` entries show where you overrode the route. The file holds prompt text, so treat it like your session files.

The file keeps the name `laya-dataset.jsonl` from the earlier local classifier (Laya), removed together with `/laya`, `laya.json`, `PI_ROUTER_CLASSIFIER` and the `LAYA_*` variables; lines written since carry `"classifier": "haiku"` and no `probabilities` or `score`.
