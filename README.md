# Boundless Swarm for Oh My Pi

Boundless Swarm gives your OMP coordinator a team of researchers, isolated coding workers and an independent advisor. The coordinator owns the decision. The advisor challenges it, then checks the revised claim against the evidence.

[Watch Transit (60 seconds, MP4)](https://github.com/lutr0/omp-boundless-swarm/releases/download/v0.3.0/Boundless-Swarm-Transit-v3.mp4) · [Film script and offline replay](launch/README.md)

In this scripted replay, a 64-agent team checks Kepler-10 observations. Two reviewers receive a candidate period, notice that every other dip is missing, and ask for a test on later data.

```text
Use a swarm to compare the failure modes of these two queue designs.
orchestrate a swarm to implement the parser and formatter in separate files.
workflowz: use a swarm to challenge the proposed rollout and check its rollback plan.
/swarm Which SQLite settings protect commits across power loss? Check the documentation.
```

Use the standalone lowercase word `swarm` in ordinary composer prose, including alongside native `orchestrate` or `workflowz`. Use fenced or inline code to quote it; paths and quote blocks do not activate it. The keyword does not parse slash options; use `/swarm` directly for those. Set `OMP_SWARM_KEYWORD=off` to disable keyword activation.

Type `/swarm <goal>`. The coordinator chooses the team and the next action as results arrive. It can start with design review, investigate a disputed claim, then return to review in the same run. For an implementation request it can also delegate isolated edits, inspect the merged patch and test it. No flags or mode selection needed.

The visible request contains just the run ID and goal. To watch without interrupting OMP, type `/swarm board` or choose **Open Swarm Board** in Tern.

## When to use Swarm

**Use Swarm when one finding can change what several reviewers should check next.** For a small fix with a reliable failing test, stick with plain OMP. You’ll avoid the extra model calls and review time.

```text
/swarm Can this queue charge twice? Cite the decisive lines and give the earliest counterexample.
```

Suppose the queue retries for 48 hours but the payment gateway forgets a key after 24. A reviewer might conclude that reusing the same job ID prevents duplicates. Another can challenge that claim with a lost reply and a retry at exactly 24 hours. Swarm sends the objection back to the author and the other readers of that post. The coordinator must check the expiry boundary, not count votes. Asking the question doesn’t authorize a patch.

**Keep an investigator on the case.** Try `/swarm Keep the same analyst on the retry bug as new evidence arrives, and have a fresh critic challenge each revision.` No flag is needed. Each reviewer keeps its own assignment, replies and delivered peer messages. Idle reviewers make no model calls. Near the context window, an extra call creates a private working note and keeps the current evidence packet intact. The note is not a peer post.

The coordinator can bring a reviewer back with `continueFrom: 1` for a follow-up to wave 1. Use its latest completed wave, the same name, role, scope and private packet, and reassign all prior research source IDs. A new wave gets a separate inbox; reusing a name alone starts fresh. Steering clears saved reviewer conversations. These conversations last for the active run, not across restarts. `--resume` restores a comparison, not private transcripts.

**Who does the work?** With `/swarm`, the coordinator gets three direct investigation calls between fresh results. It needs a reviewer wave or two successful workers before editing, running general shell commands or using eval. Planning, permissions, worker messages, status and diff inspection remain available. Once work lands, the coordinator can integrate it, recheck cited sources and run focused tests. This is a workflow guard, not a shell sandbox. A keyword mention alone does not restrict your tools.

If an authorized `wide-research` or `wide-research-open` lead is available, the board shows its team under qualified names such as `Frontier.Scale`. Each lead needs a successful scout and a separate critic. An advisor asking for another revision requires fresh independent work in that scope while waves remain. If a limit, privacy rule or failure prevents coverage, report the gap rather than inventing another assignment.

Boundless review starts without a fixed concurrency cap. A burst of 429s halves the in-flight request window once. New requests and retries queue together, honor `Retry-After`, and gain one slot per clean window of completed streams. Later waves, compaction, Boundless routing and advice share that window. Explicit task limits and provider retry rules still apply.

In uncapped paired reviews, the recipient can test a delivered opening as soon as its own opening and assigned senders are ready, without waiting for unrelated pairs.

**How deep does a review go?** By default, each reviewer checks the evidence privately before posting. A new check and a new result can extend that investigation without a preset pass count. Repeating a check or result ends the private loop. Only the final post is routed; private checks can appear in Agent Hub. The coordinator handles questions needing new sources or tools.

Reviewers and the advisor request maximum reasoning on capable models. Each uncapped reviewer turn can make multiple model calls. An explicit round cap skips the extra private passes, as does native Ratchet. `--minutes=N`, `--waves=N`, cancellation and native Goal budgets still apply.

If a reviewer sends an assigned opening only to the parent, the finding stays with the parent and the review is marked partial. In research, Swarm flags replies that omit source IDs or mention IDs outside the author’s assigned evidence. These are prompts to check the original sources, not judgments about whether the claim is true.

| What you already have in OMP | What Swarm adds |
| --- | --- |
| `orchestrate` splits work across native tasks and verifies the combined result. | Each review question can get two independent pairs: analyst and critic, dreamer and tester. The board distinguishes an assigned handoff from delivery and an actual reply. |
| `workflowz` runs a repeatable pipeline over known inputs. | When the next question depends on a finding, the coordinator can switch between sourced investigation, review and authorized changes in the same run. Only reviewers with new messages take another turn. |
| `/vibe` keeps a director and persistent workers. | A shared feed shows who saw which finding. A challenge follows the original recipients without broadcasting to the whole team. Swarm does not start Vibe or require a second director. |
| `/goal` keeps an objective active. `/ratchet` evaluates changes against a trusted gate. | Repeated findings trigger a goal check rather than earning another automatic pass. In Ratchet, reviewers can challenge screened training observations; they never grade held-out cases. |
| OMP’s optional advisor can follow the session transcript. | For ordinary Swarm runs, a separate tool-free advisor gets a screened proposal per scope. It must challenge before accepting. An unresolved objection keeps the run incomplete. Acceptance is not a passing test. |

**What you can measure:** the 64-reviewer wave in the [offline replay](launch/README.md) uses **69 reviewer turns**: 64 openings and five follow-ups. Waking every reviewer for all five rounds would take 320 turns. That’s a hypothetical broadcast, **not** a benchmark against native OMP or a measure of token cost. The count excludes other waves, routing, coordination and advisor calls.

On your own task, use `/swarm board` to see who received a finding and replied. Look for the bug reproduced, test passed or decision changed.

## How a decision gets challenged

If a reviewer disputes a finding, `@challenge:Analyst1#2` followed by the counterexample reaches the author and the other reviewers who received that exact round-two post. The challenger must have received it too. This is a request to recheck evidence, not a ruling.

When an ordinary wave repeats only prior findings, the board shows **Goal check**. The coordinator compares the work to your latest objective and looks for a different decisive test instead of repeating the same review. An advisor asking for another revision also triggers that reassessment.

- The coordinator calls `swarm_advice` with a screened proposal and evidence. A separate, tool-free Boundless seat challenges it. The first reply cannot approve the proposal.
- The coordinator answers the objection with a revised claim or new observations. The advisor can accept, ask for another revision, or flag a blocker. Unresolved reviews prevent a successful run. Acceptance is not proof and does not replace an operator check.
- Each scope gets its own exchange: public research, project work or an ordinary reviewer wave. The plugin does not automatically forward the conversation, private reviewer packets, scout outputs or other scopes. Only the coordinator reconciles the findings.
- Budget for at least two extra advisor calls per scope, plus coordinator turns. They are separate from `--agents` and `--waves`. The advisor uses Kimi when available, otherwise DeepSeek. Set `advisor: {model: "@reviewer"}` in `swarm/roles.yml` to pin a supported Boundless OMP role. This does not change OMP's global `/advisor` setting. Native Ratchet keeps its own acceptance process.

## Steering and live boards

Use `/swarm board` to select a live or saved run or `/swarm board <id>` for one run. In the live Tern viewer press `s` to focus the coordinator. Type a correction and press Enter, including while native jobs are pending. `/swarm steer <message>` is also available. Only the coordinator receives your original message. A receipt is not proof a worker acted on it.

The coordinator gets automatic reminders for missed delegation, failed batches and outstanding reviews. If it yields after your correction without resuming work, Swarm does not start another quality pass. The board shows advisor outcomes, not the proposal or objection text.

## Install

Use a recent [Oh My Pi](https://github.com/can1357/oh-my-pi) with Agent Hub and extension stop hooks.

```sh
omp plugin install github:lutr0/omp-boundless-swarm
```

Or, from a local checkout:

```sh
omp plugin link .
```

Start a **new** OMP session. Don't load a second copy of the extension. OMP supplies the runtime imports; no build step, separate orchestration service, or global model-role changes are needed. Native coding teams require ovnfs; the Tern viewers are optional.

### Providers

Keep your normal OMP parent model. Configure a `boundless` provider and, for the default TypeSafe relevance router, a separate `typesafe` credential. Merge the entries you need into the `providers` section of your OMP `models.yml` (normally `~/.omp/agent/models.yml`). Set the named environment variables in the environment running OMP, or use OMP's credential store. Never put a key in a prompt or commit one.

```yaml
providers:
  boundless:
    baseUrl: https://api.inference.boundless.network/v1
    api: openai-completions
    apiKey: BOUNDLESS_API_KEY
    compat:
      reasoningContentField: reasoning_content
    discovery:
      type: litellm
  typesafe:
    baseUrl: https://api.typesafe.ai
    api: typesafe
    apiKey: TYPESAFE_API_KEY
    models:
      - id: jev-1.16.0
        name: Jev 1.16
        reasoning: false
        input: [text]
        contextWindow: 32768
        maxTokens: 1024
```

Check `omp models find deepseek-v4.1-flash-1214` for the default Boundless discussion model. Other aliases are `kimi`, `qwen`, `glm`, `ergo` and `abliterated`. Automatic reviewers can switch to the authenticated Boundless `abliterated` model after a blanket refusal, using only the same screened evidence. The board records the switch. This is not a retry for policy blocks, unavailable evidence, inference errors or cancellation. Explicit model pins stay fixed; a missing requested model is an error, not permission to change providers.

## Direct commands

Submit `/swarm <goal>` in the main session. Describe the outcome and constraints in ordinary language. For example: `/swarm Investigate slow imports, implement the best fix and measure the difference`.

<details>
<summary>Optional operator overrides for exact limits, access restrictions and saved runs</summary>

Put options before the goal; use `--` if the goal itself starts with `--`.

| Options | Behavior |
| --- | --- |
| None | The parent sizes the team to the work: gather evidence, delegate independent edits on implementation requests, review results, and recruit another wave when it can advance the task. At least two tool-free reviewers per wave; no preset roster, wave, or round ceilings. Reviewers start independently and only recipients of new posts wake for later rounds. |
| `--agents=N` | Require exactly N tool-free Boundless reviewers in the first wave, as a safe integer of at least 2. Subsequent waves can resize the team unless `--roles` pins the roster. |
| `--research` | Require source-backed waves. Research is also available by default when evidence would help. Read-only `swarm-web` scouts look at anonymous public sources; `swarm-project` scouts read authorized first-party files. Each research wave uses one scope and stable source IDs. The first wave in each scope starts blind to a preferred answer. |
| `--roles=analyst,critic` | Pin one role per reviewer, in order, for every wave. List at least two roles, or exactly N entries with `--agents=N`. A role can repeat for distinct assignments. |
| `--persistent`, `--waves=N`, `--minutes=N` | Persistent research requires a saved comparison for every wave, including the last. A follow-up in the same scope needs a new challenge and fresh evidence. In any mode, `--waves=N` limits reviewer waves and `--minutes=N` sets a wall-clock limit. |
| `--resume` | Start a new persistent run from the latest saved comparison on this session branch. A checkpoint records the incumbent, alternative, next decisive check, and evidence anchors. Recheck it as untrusted data and start a fresh ledger; this does not replay workers or restore the prior feed. |
| `--read-only` | Disable swarm builders and instruct the parent not to edit. A failed operator check will not prompt repairs. This is not a sandbox. OMP Plan mode also disables builders. |
| `--goal`, `--tokens=N` | Enter native OMP Goal mode in an interactive session, optionally with a native token budget. Goal mode owns continuation, not a second swarm loop. `--tokens=N` requires `--goal`. |
| `--verify` | At settlement, run `OMP_SWARM_VERIFY_JSON` (a nonempty JSON argv array) directly in the parent working directory. No shell expansion or model-generated command. Only status is reported, not raw output. A failed check alone never requests edits: automatic repair requires a successful native edit, write or applied patch, and stops without further progress. Use a short check: OMP's stop-hook timeout still applies. Cannot be combined with `--goal`. |
| `--open` | Imply research and use only directed peer routing; see [Routing and data](#routing-and-data). |
| `--board` | Open the Tern board immediately instead of on demand. |
| `--abliterated` | Start unpinned discussion workers on `abliterated` instead of `deepseek`. No flag is needed to use this alias in a role or for automatic reassignment. |

For example, with normal tool approvals in place:

```sh
omp --wait-async -p '/swarm Compare the documented limits in two releases'
OMP_SWARM_VERIFY_JSON='["bun","test","tests/swarm-feed.test.ts"]' \
  omp --wait-async -p '/swarm --verify --minutes=5 Review the local feed behavior in this plugin checkout'
```

</details>

Use the final explicit `-p` argument for headless activation, not stdin or a tool bridge. OMP's own time, model, context, and tool limits still apply. The plugin does not impose a generated-output token or post-length cap on discussion replies, or truncate the feed by size; the provider can still limit output, and OMP can limit what it displays or returns to the parent.

Use `/ratchet swarm <objective>` to add independent challenges to native OMP Ratchet. Ratchet owns approvals, grading, and acceptance. Swarm sees only screened train-side findings, not raw case transcripts, holdouts, private inputs, or grader answers. It does not dispatch builders in Ratchet.

### Large review waves

In OMP inside a Tern pane, submit:

```text
/swarm Compare the two queue designs with 64 independent reviewers. Do not change any files.
```

The parent submits one tool call with all 64 initial reviewer assignments. Short names like `R1` and concrete, one-line focuses keep the call compact; share success criteria in the goal and assign scoped evidence only where needed. These reviewers have no file tools. Read-only scouts and isolated builders are separate native tasks and are recruited based on the work, not the reviewer count.

If the opening roster is wrong or a selected model is unavailable, the parent can correct the setup before dispatch without consuming a wave or its evidence IDs. The reviewer-wave budget does not block independent scout checks. A failed dispatch or an unchanged repeat of a review does not trigger another automatic quality check.

Budget for 64 opening model turns, plus one turn per reviewer who receives a new peer post in each later round. A round where all 64 receive new posts costs another 64 turns; empty inboxes and duplicate deliveries do not wake reviewers. Relevance routing can add one classifier call per undirected post, scoring up to 63 other reviewers in this example. The actual bill depends on the models, tokens, router, and native tasks. For directed-only coordination without classifier calls, start OMP with `OMP_SWARM_ROUTER=direct`; only directed replies and assigned handoffs wake peers. Use `--waves` or `--minutes` if you need a limit. Provider and host limits still apply.

### Delegate by outcome

For broad work the default is to open all independent lines of investigation together. Ask `/swarm Compare queue designs under retries, restarts and regional outages`. The coordinator can submit these as three **tracks** in one call. Each track launches four tool-free reviewers:

- An **analyst** proposes a baseline. A **critic** starts independently, then attacks that proposal.
- A **dreamer** proposes a non-obvious rival and predicts where it should win. A **tester** designs a way to disprove it. The coordinator checks the prediction before treating it as evidence.

Thirteen questions can launch 52 reviewers without writing 52 briefs. The coordinator chooses how many questions to split out. Each team shares only the evidence IDs assigned to its track at launch. An opening handoff sends a post, not the sender's packet. Reviewers can address other peers; one-round reviews skip handoffs. Use explicit members for individual private packets or a pinned roster. Duplicate questions with the same evidence in one track list are rejected.

The board counts opening posts against the planned roster, handoffs against planned pairs, and which delivered pairs had a round-two post from the recipient. These are delivery receipts, not proof that the recipient addressed the claim. If Boundless returns HTTP 429 while sibling requests are active, a throttled reviewer's next native retry waits for a free slot. Swarm adds no fixed team-size limit, extra retry loop or provider fallback. Exhausted attempts are reported as gaps.

The coordinator keeps the full objective in native Todo, directs corrections to the same active owners, and recruits more specialists when new work appears. It checks the combined result rather than accepting worker reports. With `--goal`, Swarm also blocks premature native goal completion while required work, checks or advisor objections remain open. It doesn't silently turn on Vibe mode, start a second loop, or bypass OMP's own isolation and concurrency settings.

Start with a goal, not a roster. The parent can choose a `role` for each reviewer unless you pinned `--roles`. For example, have an analyst send its opening finding to a `tester` with `handoff: "BoundaryTests"`, where `BoundaryTests` is the tester's member name. The tester designs a discriminating check; tool-free reviewers never run tests. For independent cross-review, pair complementary specialists or arrange a cycle. The recipient gets the post, not the sender's packet. A handoff needs another round; `@parent:` remains parent-only. Failed deliveries and worker errors leave the run marked failed even when partial findings are available.

Native scout and builder batches claim their workstream names while active. The parent can use `swarm_work` after compaction or before reassigning work to see owners, expected counts, worker states and batch patch status. Set `includeSettled: true` for finished batches too. This index lasts for the current run, excludes task bodies and results, and is not a file lock. Identical concurrent builder tickets in the same context are refused; the parent still needs to partition paths and verify the integrated result. A missing receipt or unconfirmed patch is not success. Keep completed work and reassign only uncovered checks.

### Edit roles

Run `/swarm-roles` to see the role names, model choices and local file location. `/swarm-roles init` creates an editable template without overwriting an existing file. Edit `swarm/roles.yml` in your OMP agent directory (normally `~/.omp/agent`; `PI_CODING_AGENT_DIR` is honored). No plugin rebuild or reinstall is needed. Edit between runs. Keep the file user-owned and the `swarm` directory private.

```yaml
analyst:
  model: kimi
latency:
  model: "@performance"
  instructions: Compare tail latency under load. State how to reproduce the worst case.
critic:
  instructions: Look for a simpler explanation and the cheapest check that rules it out.
swarm-builder:
  model: deepseek
```

`@performance` is an example OMP model role. Define it in OMP's `modelRoles` (for example `performance: boundless/moonshotai/kimi-k3.1-pro`), or use an existing quoted `@role`. OMP selects the base model, not tools or reasoning effort. A role pin overrides the planner's model for that position. Only authenticated models from the supported Boundless aliases are accepted; missing or incompatible pins do not fall back to another provider.

```text
/swarm Compare the two queue designs. Include a latency specialist and an independent critic.
```

Without `--roles`, including with the `swarm` keyword, the parent can choose roles per assignment. On an explicit member list, omitted roles default to `analyst` first and `critic` last. Middle seats rotate through `reviewer`, `tester`, `dreamer` (in research: `extractor`, `dreamer`, `tester`). Override any profile by name. New discussion profiles need `instructions`. These go to the assigned Boundless worker, not directly to the router or board. Keep them free of sensitive information. Profiles don't grant tools or remove the independent research challenge.

For native `swarm-builder`, `swarm-project` and `swarm-web`, only `model` is supported here (`deepseek`, `kimi`, `qwen`, `abliterated` or an OMP role resolving to one). Native agents do not switch models in response to refusals. To customize their instructions, use OMP’s native `agents/<name>.md` in the agent directory, starting from the matching file in this package's `agents/`. OMP's nearer project definitions take precedence. Start a new session after changing native agent definitions. Swarm still checks the provider, tools and isolation independently.

### Isolated coding teams

When you request implementation in trusted first-party code, the parent automatically delegates independent edits to native `swarm-builder` tasks where appropriate; a question or review does not authorize writers. Builders run in separate ovnfs checkouts with narrow file assignments and focused local tests. The parent must give builders only checkout-relative target paths, never absolute paths in the parent checkout. Enable `task.isolation.enabled`, use `isolation.backend: auto`, `task.isolation.apply: true`, and `task.isolation.merge: patch`, and make ovnfs available on `PATH` or via `ovnfs.path`. Missing isolation is not permission to retry in the parent checkout.

Builder Bash requires Linux and Bubblewrap (`bwrap`). Checks see the candidate checkout **read-only**. Put temporary output or caches in the command's disposable `$TMPDIR`. Tests that require writing into the source tree must run separately under the parent's approvals. Builders change source only with native editing tools. The wrapper disables networking and binds host files read-only; it is **not** a full sandbox and does not make host files confidential. Without a working wrapper, builder shell checks are blocked.

OMP handles native patch application. The parent must inspect test results and what actually applied, preserve and reconcile conflicts without forcing a merge, then test and independently review the combined tree. Neither a worker report nor a clean application certifies a fix.

## Routing and data

- Set `OMP_SWARM_ROUTER` to `typesafe` (default), `boundless/<alias>` (any non-abliterated discussion alias), or `direct`. The default TypeSafe model is `jev-1.16.0` (`OMP_SWARM_JEV_MODEL` overrides it). Classifiers deliver at or above `OMP_SWARM_THRESHOLD` (default `0.60`); malformed scores deliver nothing. `@Name` bypasses the classifier and is visible to the operator. Reviewers use `@parent:` for a conclusion that should go only to the parent. If a round limit was set, its final round also reports to the parent only.
- An unaddressed opening finding is eligible for relevance routing unless it has an assigned handoff. Later replies go to the parent by default. Use `@Name message` for a specific follow-up, or `@*:` for a new finding that needs relevance routing to multiple peers. Directed-only modes cannot invoke the classifier. A one-round review needs no router credentials.
- Workers retain earlier deliveries separately from new messages. Only new deliveries wake a worker. Explicit exchanges can still continue; set `--minutes` for a hard wall-clock budget.
- The feed and Tern show actual inbox deliveries out of the peers considered for each successfully classified post. Repeated deliveries and stopped recipients are skipped. A direct reply or a failed decision is not a scored comparison.
- `--open` and project research waves always use directed-only routing, regardless of router settings. You can omit TypeSafe credentials if you only use directed or Boundless routing. `--open` scopes swarm delegation to authorized Boundless roles without an external judge or research service; it does not change the parent model or make every host tool or provider open.
- The parent sees the request and results. Boundless discussion workers get the screened goal, assignments, roster, assigned evidence or packets, their own prior posts, and selected peer posts. A classifier receives undirected post text and candidate focuses, not complete packets, but a worker can restate evidence. Native scouts and builders can send relevant project instructions, file contents, and tool results to their Boundless models.
- Keep public and project work separate. Use anonymous sources and a clean context for public scouts. Never dispatch credentials, personal records, private third-party material, raw logs, or datasets. Screening and path/URL checks are not confidentiality or network isolation guarantees.
- Feeds stay under `~/.omp/agent/swarm/` until removed. OMP can separately retain session and Agent Hub history. Provider charges and retention policies apply.

## Inspect a run

`/swarm-feed [id]` shows the local text feed; omit the ID for the latest run on the current session branch. For another run, use the eight characters shown in OMP. Both `/swarm-feed` and `/swarm-board` accept the full ID or a unique prefix of at least four characters, ignoring case. If two runs match, supply more characters. The feed records posts, routes, and outcomes, not raw scout transcripts. Agent Hub shows individual jobs.

Read the **final run status**, not just a wave's `DONE` line. It lists review waves started, native batches settled, operator-check status and outstanding gaps. Completion is not proof of correctness. A direct command that delegates nothing is incomplete. Research requires an actual source-backed wave; scouts alone do not count. A passing check cannot turn a blocked, inconclusive or partial review into a successful run.

Persistent comparisons can cite earlier evidence only when it was assigned again in the current wave. A missing comparison gets one reminder before settlement. On `--resume`, the parent must read the prior comparison before starting the next review. Partial coverage is marked in the saved handoff.

- **Live text split:** `/swarm-feed [id] --split` needs a Tern pane, the Tern CLI, and Bun on `PATH`. No board plugin is needed.
- **Tern:** Install once with `tern plugin install ./tern` from the checkout root. Choose **Open Swarm Board** in the command palette (`Ctrl+Shift+P` on Linux). A single live run opens beside you. With several, select the run by ID. No message goes to the coordinator.
- **By ID:** Choose **Open Swarm Board by ID** and enter the eight characters shown in OMP or the full run ID. Works for running and saved boards.
- **OMP:** `/swarm board` and `/swarm-board` open the interactive picker (a single run opens directly). Live runs come first. `/swarm-board list` shows ongoing runs. `/swarm-board <id>` opens a specific live or saved run. Use a Tern pane with Bun on `PATH`.
- **Automatic:** `/swarm --board <goal>` opens immediately, or set `OMP_SWARM_BOARD=auto` for every run. `/swarm-feed [id] --board` still works.

Direct requests are discoverable from launch. Keyword runs appear when they first create a feed. The live list uses local, private markers containing timing, mode and optionally a pane ID, not your prompt. Closing a board does not cancel work. Closed runs leave the list, and a crashed coordinator ages out within two minutes. Older feeds remain readable by ID.

The board opens on **Feed**. Wide panes show workers, activity and the selected delivery together. Narrow panes show one view at a time. Select a worker to see its assignment, last reported tool, posts, inbox and sent items. Reusing a reviewer name in another wave starts a separate inbox. Select a post to trace direct or relevance-based routing, then select a recipient to open that exact delivery in their inbox. A receipt means the post was routed to that inbox, not that a model read or acted on it. Parent-only posts, no peer delivery, and missing receipts are distinct.

- `/` finds a worker, role or model. `?` searches the current feed by sender or message text. Press `Enter` to apply. `f` cycles filters.
- `Space` pauses the visible feed while new events arrive. Selecting an event or paging through history also pins your place. Choose **Latest** to follow again.
- `Tab` / `Shift+Tab` switch between **Feed**, **Agents**, **Routes**, **Timeline** and **Evidence**. **Routes** groups deliveries by sender and recipient; open a pair to inspect its history. **Timeline** includes routine state changes omitted from highlights.
- `↑` / `↓` or `k` / `j` select; `Enter` inspects. `[` / `]` paginate rows. In a long message, `,` / `.` page through the full text and `<` / `>` jump to the first or last page. `Esc` backs out; `r` retries reading.

## Development

With Bun and OMP on `PATH`, run `bun test tests/swarm.test.ts tests/persistent.test.ts` for native command and continuation coverage using disposable OMP homes and synthetic model responses. For the eight-scout fan-out and isolated edit/test/apply smokes, use Linux with Bubblewrap installed, ovnfs running and Git on `PATH`, then run `SWARM_NATIVE_SMOKE=1 bun test tests/scouts.test.ts tests/builders.test.ts`.

To exercise the native board in a disposable Tern fixture, run `SWARM_BOARD_SMOKE=1 bun test tests/board.test.ts`. Set `TERN_REAL_BIN` to the Tern executable if `tern` is a wrapper that needs your normal home directory.

To remove the OMP plugin, use `omp plugin uninstall omp-boundless-swarm` and start a new session.
