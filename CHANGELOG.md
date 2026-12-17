# Changelog

All notable changes to `@privos_ai/privos-agent-sdk` are documented here.

## [0.6.5] — 2026-12-17

### Fixed

- A compaction lived only in memory: the store kept every message, and each resume replayed the whole transcript on
  its first request. A host that resumes a session for every user message (one run per message) therefore sent the
  full history every time, compacted it again within the run, and failed for good once the transcript passed the
  model's window (seen on a 1M-token MiniMax route: every later message of the thread failed). The compacted view is
  now saved in session meta (`privos.compaction`) next to the stored message it ends on, and a resume sends that view
  plus the messages stored after it. The transcript is never rewritten. A view whose message was deleted or changed
  (a rewind that reuses its seq, a truncation) is ignored and the transcript replays in full, as before.
- The first request of a resumed session never compacted, because the size of the last request was unknown. The
  input tokens of a run's last request are now saved (`privos.lastInputTokens`) and seed the threshold check on
  resume; a session without them is estimated high (2.5 characters per token), so a long thread that never called a
  tool compacts before its first request instead of sending its whole history.
- A compaction's summary request carried the whole older part, so a near-window history made one request that timed
  out rather than overflowed, and the turn failed on every later message. The summary now covers the newest older
  turns that fit 80% of the window, cut where a turn begins; the earlier ones are named as dropped.
- Context overflow is recognized whatever the route words it: MiniMax through LiteLLM ("context window exceeds limit
  (2013)"), Anthropic's "input length and max_tokens exceed context limit", LiteLLM `ContextWindowExceededError`,
  GLM, Kimi, Gemini and DashScope messages, on a 400 or 413. The OpenAI mapper checks the message also when a proxy
  fills `code` (LiteLLM sends `"400"`). Output caps, thinking budgets, quotas and MiniMax's other 2013 error ("tool
  call result does not follow tool call") are not matched. Such an error now gets the forced compaction and one retry
  instead of ending the run.

## [0.6.4] — 2026-12-12

### Fixed

- Compaction asked for its summary only in the system text, and the conversation it sent ended on the session's own
  last turn, as a rule a tool result. Models answered that turn and went on with the task: the "summary" was a
  next step or a tool call in the model's own markup (seen on both lawdev routes). The summary request now ends on
  the instruction to summarize, added to the last user message as one more text block (or as a user message of its
  own after an assistant message). Both `defaultCompaction` and `keepFirstMessageCompaction` use it; the session's
  messages are not changed.

## [0.6.3] — 2026-12-11

### Added

- `keepFirstMessageCompaction`, a compaction strategy exported from the main entry. It works like the default
  (the last 10 assistant turns stay, everything before them is summarized), but the session's first user message
  survives word for word; the summary is added to it as one more text block. A host whose first message carries
  the role instruction and the task sets `compaction: keepFirstMessageCompaction`. A first message larger than a
  quarter of the context window (estimated at 4 characters per token; 200,000 tokens assumed when no window is
  configured) compacts as the default does.

### Fixed

- `Read` counted the lines after its page by building one string of the rest of the file, so a long stretch
  without a newline took quadratic time and, at V8's string limit, crashed the host. The streaming path now works
  on bytes: lines outside the page are only counted, and page text stops at what one call can show.
- `Read` cut every line at 2,000 characters (`… (N chars truncated)`), and no `offset` or `limit` reached the
  rest of the line. Lines are now shown whole; the 400,000-character cap per call stays.
- `Read` stopped at its page (2,000 lines by default, or `limit`) without saying that the file goes on. A result
  that stops before the end of the file now ends with `… <N> more lines; continue with offset=<k>`. When the
  400,000-character cap stops it, the result ends at a whole line with the same note. A single line longer than
  the cap is shown up to the cap, followed by `… line <k> has <n> characters, more than one Read can show
  (<m> shown); print the rest of it in parts with Bash.` and, if lines follow, where to continue.
- The `Read` tool description says this instead of "Lines longer than 2000 chars are truncated."

## [0.6.2] — 2026-11-28

### Added

- `AgentOptions.excludeSkills` names skills the agent must not offer. An excluded skill is left out of the
  skill listing and the `Skill` tool rejects it as unknown. Names match case-insensitively.

### Fixed

- `Grep` with `path` set to a file searched nothing and failed with `ENOTDIR` (`posix_spawn` under ripgrep,
  `scandir` in the JS fallback). It now searches that one file on both paths. As with ripgrep's explicit
  targets, the `glob`, `type` and `.gitignore` filters do not apply to it.
- `Grep` output keeps the `path:line` and `path:count` shapes when the target is a single file (ripgrep is
  run with `--with-filename`).
- `Grep` with a path that does not exist returns `Grep error: path not found: <path>`. Before, ripgrep
  reported a misleading `spawn … ENOENT` and the fallback answered "No matches found."
- The JS fallback no longer prints `--` between non-adjacent matches in content mode when no context lines
  were requested, matching ripgrep.

## [0.6.1] — 2026-11-19

### Fixed

- An Anthropic-compatible gateway (Z.ai GLM) refuses an oversized prompt with HTTP 200 and
  `stop_reason: model_context_window_exceeded` instead of a 400. That stop reason now raises
  `ContextLengthError`, so the loop compacts once and retries the turn; before, it ended the run as
  `stop_reason: "error"` and every later run on the session failed the same way.
- When the older part of a session is itself too large to summarize, the default compaction drops it
  (keeping the last 10 turns and a note) instead of failing.
- An assistant message with no content is no longer persisted. Each failed call used to append one to
  the session it failed on, and providers reject an empty assistant turn on replay.

## [0.6.0] — 2026-11-16

### Added

- `AskUser` credential questions take `auth_type` (`bearer` default, `basic`, `header`, `query`) and `auth_name`
  (camelCase `authType`/`authName` accepted). The host's key form opens on that auth type; for `basic` the user types
  the login pair and the form sends `Authorization: Basic`. `auth_name` names the header or query parameter and is
  required for `query`.

### Changed

- **Breaking for models, not hosts:** every `AskUser` question except a credential question must carry
  `context` (what was found and which items the question is about). `validate()` rejects a call without it
  and passes the trimmed text to the host as `AskUserQuestion.context`, to be shown above the question.

## [0.5.5] — 2026-11-04

### Changed

- The `AskUser` tool description asks the model to write 2–4 short lines (what it found, why it needs a
  decision, which option it recommends) before calling, so a paused reply is never empty. The `header`
  description asks for 1–3 plain topic words and never an ID, ticket or code.

## [0.5.4] — 2026-10-29

### Added

- `AgentOptions.resolveModel(requestedModel)` selects an exact effective model and optional
  `ModelConfiguration` (`contextWindow`, output capability `maxOutputTokens`, desired `outputTokenBudget`).
  The SDK resolves it once per assistant turn, after any Skill override, and uses that same selection
  for compaction, the normal request and its one-shot context-error retry. Hosts can use it for a
  persistent model phase without rewriting provider requests or context queries.
- Optional `BaseProvider.defaultOutputTokens(model)` exposes a known request default. Anthropic
  returns 32768; providers without a known client-side default leave it absent. Provider wrappers
  should forward it, like `contextWindow`.

### Fixed

- Request budget precedence is Run option, Agent option, model budget, then known provider default.
  A configured output capability bounds a selected budget but does not invent one. OpenAI requests
  with no desired/default budget continue to omit the wire field; a model's full capacity is not
  automatically requested or reserved. Summary requests keep their own 4096 budget, bounded by the
  selected model's capability rather than replaced by the normal request budget.
- Compaction uses the selected model's context and the actual resolved request budget. It triggers
  at the earlier of 80% input use and `context - output budget`, so the 20% headroom does not reserve
  the requested output a second time. Without a known/requested budget there is no guessed reserve.
  A normal or default-summary budget at least as large as an explicitly configured context reports `ConfigError`; it is not
  silently reduced. This check does not treat an SDK alias fallback as authoritative configuration.
- A Skill's explicit model ID stays exact; it no longer silently acquires the parent model's `[1m]`
  suffix. Omission or `model: inherit` keeps the Agent model selection. A context-error retry stays
  on the selected Skill model and budget; the next normal turn resumes the Agent selection.

## [0.5.3] — 2026-10-29

### Fixed

- 0.5.2 changed the `openStream` seam: overrides received a per-call child signal instead of the request signal, which
  broke hosts that key per-request state by that signal (privos-sandbox's completion tracking lost every finish
  reason). `openStream` overrides receive the request signal again. The default `openStream` of the Anthropic, OpenAI
  Chat and OpenAI Responses providers now creates the child signal itself and unlinks it when the vendor stream settles
  (`done()`). The memory fix from 0.5.2 is unchanged: on Node, 200 calls with 1 MB bodies retained 200.5 MB on 0.5.1
  and 0.2 MB on 0.5.3.

## [0.5.2] — 2026-10-29

### Fixed

- Every streamed LLM call stayed in memory until the process exited. The vendor SDKs (`MessageStream`,
  `fetchWithTimeout`) add abort listeners to the request signal and never remove them, and on Node the run's
  `AbortSignal.any` signal is pinned while it has abort listeners. Each call's request body (system prompt plus
  history, 0.5–2 MB) therefore stayed reachable. Long-running hosts grew by about 250 MB/h until the V8 heap limit
  killed them. The Anthropic, OpenAI Chat and OpenAI Responses providers now give the vendor SDK a per-call child
  signal and unlink it when the call ends. Measured on Node, 200 calls with 1 MB bodies retained 200 MB before the
  fix and 0.2 MB after.
- `AskUser` accepts the camelCase credential fields the host askUser tool sends (`pathPrefix`, `envName`,
  `baseUrlEnvName`). They were dropped silently before, so a credential question lost its env names. A camelCase and
  snake_case pair that disagree is refused.

## [0.5.1] — 2026-10-27

### Fixed

- `AskUser` treats a `credential` object whose every field is empty as no credential. Models that fill
  every schema field (GPT through OpenRouter) send `credential: { host: "", purpose: "", … }` on ordinary
  questions. 0.4.0–0.5.0 read that as a credential request and rejected any call with more than one
  question, so the model repeated the same call until its turn ran out. A credential with only some
  fields set is still validated as before.

## [0.5.0] — 2026-10-17

Every runtime identifier inherited from upstream skawld-sdk now carries the PrivOS name.

### BREAKING

The old names are removed, not aliased. Code, skills and environments written for 0.4.x must be updated:

| Kind | Before 0.5.0 | Since 0.5.0 |
|---|---|---|
| Skill variables (SKILL.md) | `${SKAWLD_SKILL_DIR}`, `${SKAWLD_SESSION_ID}` | `${PRIVOS_SKILL_DIR}`, `${PRIVOS_SESSION_ID}` |
| Environment variables | `SKAWLD_MODEL`, `SKAWLD_PROVIDER`, `SKAWLD_BASE_URL`, `SKAWLD_PERMISSION_MODE`, `SKAWLD_SYSTEM_PROMPT_FILE`, `SKAWLD_MAX_TURNS`, `SKAWLD_DB_PATH`, `SKAWLD_CONFIG`, `SKAWLD_MAX_TOOL_CONCURRENCY` | `PRIVOS_AGENT_` + the same suffix |
| User config | `~/.skawld/config.json` | `~/.privos-agent-sdk/config.json` |
| Project config | `<cwd>/.skawld/config.json` | `<cwd>/.privos-agent-sdk/config.json` |
| Default session DB | `<cwd>/.skawld/sessions.db` | `<cwd>/.privos-agent-sdk/sessions.db` |
| Error class | `SkawldError` | `PrivOSAgentError` |
| Types | `SkawldConfig`, `SkawldContentBlock` | `PrivOSAgentConfig`, `PrivOSAgentContentBlock` |
| Version constant | `SKAWLD_VERSION` | `PRIVOS_AGENT_SDK_VERSION` |
| Default system prompt | "You are skawld", "skawld version:" | "You are PrivOS Agent", "PrivOS Agent SDK version:" |
| System prompt input field | `skawldVersion` | `sdkVersion` |
| Bundled dev skill | `skills/skawld-sdk-dev/` | `skills/privos-agent-sdk-dev/` |
| MCP client name | `skawld` | `privos-agent-sdk` |

A SKILL.md that still writes `${SKAWLD_SKILL_DIR}` now reaches the model as literal text. A session DB at the old
default path is not moved; pass `databasePath` to keep using it.

## [0.4.1] — 2026-10-08

### Fixed

- A credential `AskUser` question no longer fails validation when the model leaves out `header` or `question`; they
  default to "API key" and the credential's `purpose`, since the host never shows that text. Plain questions still
  require both.

## [0.4.0] — 2026-10-07

Additive release; every input that was valid in 0.3.0 stays valid.

### Added

- **`AskUser` credential question.** A question may carry `credential`
  (`host`, `path_prefix`, `purpose`, `env_name`, `base_url_env_name`, `rotate`) to ask the user
  for an API key or token through a host-provided secure form. It must be the only question and
  takes no options. `validate()` copies only the known credential fields, so model-supplied
  `request_id`, `status` and other extras are dropped, and the SDK renders only the text the host
  handler returns. The new `AskUserCredential` type is exported from the main entry.
- **Host-supplied env for stdio MCP servers.** `connectMcpServers(servers, { extraEnv })` and
  `AgentOptions.mcpExtraEnv` take a `(serverName) => Record<string, string>` callback. Its values
  are layered over the safe base env and under a server's own `env`, so a server that pins a
  variable keeps it. Pass relay tokens, never raw secrets. `McpConnectOptions` is exported.

### Changed

- The `AskUser` tool schema no longer lists `options` as required (it is still required unless
  `credential` is set) and its description explains when to use `credential`.

## [0.3.1] — 2026-10-07

Patch release. A request changes only if one of its strings contains an unpaired UTF-16 surrogate,
and then only by losing that one code unit; every other request is sent exactly as before.

### Fixed

- **Lone UTF-16 surrogates are stripped from every outgoing provider request.** Text cut through an
  emoji (`text.slice(0, n)` over 📱) ends in an unpaired high surrogate. `JSON.stringify` writes it
  as a `\ud83d` escape, the gateway decodes that back into a lone surrogate and cannot re-encode
  the prompt as UTF-8, so it rejects the whole request (Z.ai answers HTTP 500
  `surrogates not allowed`) and LiteLLM then takes the model offline for every tenant behind the
  gateway. This is the 2026-10-07 incident: one half-cut emoji in a prompt left a shared gateway
  without that model for ten minutes. `AnthropicProvider`, `OpenAIChatCompletionsProvider` and
  `OpenAIResponsesProvider` now deep-copy the request payload with every unpaired half removed
  (string values, array items and object keys; valid pairs, all other text and binary data are
  untouched) right before it is handed to the provider SDK. The two OpenAI providers also clean the
  request itself before the payload is built, so a lone half inside a replayed tool call's input is
  removed before that input is serialized into the call's JSON `arguments` string.

### Added

- **`sanitizeLoneSurrogates?: boolean`** on `AnthropicProviderOptions` and
  `OpenAIChatProviderOptions` (inherited by `OpenAIResponsesProviderOptions`). Default `true`; pass
  `false` to send requests exactly as built.
- `stripLoneSurrogates(text)` and `sanitizeLoneSurrogates(value)` are exported from
  `@privos_ai/privos-agent-sdk/providers` for callers that assemble prompts outside the providers.

## [0.3.0] — 2026-08-13

First stable release of the PrivOS fork. Published from a workstation, so this
tarball carries **no npm provenance** — the attestation is a signed statement
about where a build happened and only the builder can produce it. The release
workflow that publishes from CI is in place (`.github/workflows/release.yml`);
it needs an npm automation token on the repository before it can run, so the
next release is the first attested one. `0.3.0-rc.0` is this release without
the name-collision fix below. Everything below `0.2.0` is upstream
[skawld-sdk](https://github.com/skawld/skawld-sdk) history, kept verbatim.

### Added

- **`configDir` accepts `string[]`** — imported from upstream PR #1
  (`5290006b2c2030c75a0af9927b25c5e4b7657e68`, applied as `3cfabfc`). Skills and subagents load
  from several roots in first-directory-wins order; a single string behaves exactly as before.
- **Tolerant SSE streaming** — imported from upstream PR #2
  (`56e28678a90634ce7a2c7f27febbbcc961fea655`, applied as `2c2e758`). Malformed frames are
  repaired or dropped instead of aborting the run, with an opt-out and an observer for dropped
  frames.

### Changed

- Package renamed to `@privos_ai/privos-agent-sdk`; repository is
  [PrivOS-AI/privos-agent-sdk](https://github.com/PrivOS-AI/privos-agent-sdk). Runtime
  identifiers are untouched on purpose — `.privos-agent-sdk`, `PRIVOS_AGENT_*`, `PrivOSAgentError`, class names,
  exports and the session format are all unchanged, so an existing consumer only swaps the
  import specifier.

### Fixed

- **Name-collision precedence is deterministic.** Both the skill and subagent loaders walked
  `readdir` order, which the filesystem defines, so when two entries in one directory claimed the
  same name the winner differed between machines — the same tree resolved one way locally and the
  other way in CI. Entries are now walked in lexicographic order, so within a directory the first
  file wins exactly as the first directory wins across directories. This is the contract the
  multi-root feature exists to provide; previously it only held across directories, not inside one.
- **Skill-loader test fixtures ship with the repository.** `tests/fixtures/skills` was listed in
  `.gitignore`, so a fresh clone ran 18 skill-loader and skills-wiring tests against a directory
  that was never committed and failed all of them — indistinguishable from a broken fork. Base
  is upstream `7216fab`.

## [0.2.0] — 2026-06-13

### Added

- **AskUser tool** — Agents can now pause mid-run to elicit structured input from the user. Supports single-select, multi-select, and free-text responses with a 1–4 question format, option validation, and graceful decline handling.
- **Hooks system** — Introduced a first-class hook API (`PreToolUse`, `PostToolUse`, `UserPromptSubmit`, `Stop`, `PreCompact`) that allows consumers to intercept, modify, or block agent actions at runtime without modifying core loop logic.
- **Steering & interruption** — Added `Session.steer()` and `Session.interrupt()` for active-run control. `steer()` injects a user message at the next turn boundary without aborting the run; `interrupt()` ends the current run cleanly while preserving all in-flight turn state.

### Improved

- Hardened abort signal propagation across parallel tool execution, ensuring in-flight tool calls emit proper `tool_call_end` events before surfacing `AbortError`.
- Improved adjacent-batch partitioning in the tool scheduler to preserve strict result ordering across mixed read/write batches.
- Strengthened session store concurrency guarantees; concurrent `updateMeta` calls now correctly accumulate all patches without loss.
- Expanded provider error normalization for OpenAI Chat and Responses APIs, covering HTTP-date `retry-after` headers and mid-stream abort detection.
- Refined compaction logic to correctly re-inject skill listings and invoked skill bodies after context threshold is crossed.

## [0.1.0] — 2026-06-01

Initial release.
