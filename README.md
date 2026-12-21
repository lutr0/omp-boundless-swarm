# Boundless Swarm for Oh My Pi

Boundless Swarm 0.2.1 adds independent review, source-backed research, and isolated coding teams to your OMP session. The parent owns the task and the final judgment; the swarm provides evidence and challenges, not a vote or a proof.

```text
Use a swarm to compare the failure modes of these two queue designs.
orchestrate a swarm to implement the parser and formatter in separate files.
workflowz: use a swarm to challenge the proposed rollout and check its rollback plan.
/swarm --open --persistent --waves=3 Which SQLite settings protect commits across power loss?
```

Use the standalone lowercase word `swarm` in ordinary composer prose, including alongside native `orchestrate` or `workflowz`. Use fenced or inline code to quote it; paths and quote blocks do not activate it. The keyword does not parse slash options; use `/swarm` directly for those. Set `OMP_SWARM_KEYWORD=off` to disable keyword activation.

## Install

Use a recent [Oh My Pi](https://github.com/can1357/oh-my-pi) with Agent Hub and extension stop hooks. Pass this repository's HTTPS clone URL to `omp plugin install`, or download the source and run this from its root:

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
      - id: jev-preview
        name: Jev Preview
        reasoning: false
        input: [text]
        contextWindow: 32768
        maxTokens: 1024
```

Check `omp models find deepseek-v4.1-flash-1214` for the default Boundless discussion model. Other aliases are `kimi`, `qwen`, `glm`, and `ergo`. `--abliterated` separately permits that alias for an individual discussion worker, never as a fallback. Availability depends on the provider catalog; a missing requested model is an error, not permission to change providers.

## Direct commands

Submit `/swarm` in the main session. Put options before the goal; use `--` if the goal itself starts with `--`.

| Options | Behavior |
| --- | --- |
| None | One review wave with 2–8 tool-free Boundless reviewers. The first round is independent; only recipients with new posts wake in later rounds. Three rounds by default, stopping earlier when inboxes are empty. |
| `--research` | Collect and cross-check sources. Read-only `swarm-web` scouts look at anonymous public sources; `swarm-project` scouts read authorized first-party files. Each wave uses one scope and stable source IDs. The first wave in each scope starts blind to a preferred answer. |
| `--persistent`, `--waves=N`, `--minutes=N` | Persistent research compares the best current answer with a distinct challenge supported by fresh evidence. Duplicate evidence cannot earn another wave. It can reconsider once per completed wave and stops on convergence, blockers, cancellation, or limits. `--waves=N` requires persistent mode; there is no default persistent wave ceiling. `--minutes=N` sets a wall-clock limit for the run. |
| `--resume` | Start a new persistent run from the latest saved comparison on this session branch. A checkpoint records the incumbent, alternative, next decisive check, and evidence anchors. Recheck it as untrusted data and start a fresh ledger; this does not replay workers or restore the prior feed. |
| `--read-only` | Disable swarm builders and instruct the parent not to edit. A failed operator check will not prompt repairs. This is not a sandbox. OMP Plan mode also disables builders. |
| `--goal`, `--tokens=N` | Enter native OMP Goal mode in an interactive session, optionally with a native token budget. Goal mode owns continuation, not a second swarm loop. `--tokens=N` requires `--goal`. |
| `--verify` | At settlement, run the operator's command from `OMP_SWARM_VERIFY_JSON`, a nonempty JSON argv array, directly in the parent working directory. No shell expansion or model-generated command; the check reports status rather than raw output. Repeated failures without intervening changes stop automatic repairs, even if the diagnostic changes. Use a short check: OMP's stop-hook timeout still applies. Cannot be combined with `--goal`. |
| `--open` | Imply research and use only directed peer routing; see [Routing and data](#routing-and-data). |
| `--board`, `--abliterated` | Open the native Tern board, or explicitly allow the optional discussion alias, respectively. |

For example, with normal tool approvals in place:

```sh
omp --wait-async -p '/swarm --open --persistent --waves=3 Compare the documented limits in two releases'
OMP_SWARM_VERIFY_JSON='["bun","test","tests/swarm-feed.test.ts"]' \
  omp --wait-async -p '/swarm --verify --minutes=5 Review the local feed behavior in this plugin checkout'
```

Use the final explicit `-p` argument for headless activation, not stdin or a tool bridge. OMP's own time, model, context, and tool limits still apply. The plugin does not impose a generated-output token or post-length cap on discussion replies, or truncate the feed by size; the provider can still limit output, and OMP can limit what it displays or returns to the parent.

Use `/ratchet swarm <objective>` to add independent challenges to native OMP Ratchet. Ratchet owns approvals, grading, and acceptance. Swarm sees only screened train-side findings, not raw case transcripts, holdouts, private inputs, or grader answers. It does not dispatch builders in Ratchet.

### Isolated coding teams

When you request implementation in trusted first-party code, the parent automatically delegates independent edits to native `swarm-builder` tasks where appropriate; a question or review does not authorize writers. Builders run in separate ovnfs checkouts with narrow file assignments and focused local tests. The parent must give builders only checkout-relative target paths, never absolute paths in the parent checkout. Enable `task.isolation.enabled`, use `isolation.backend: auto`, `task.isolation.apply: true`, and `task.isolation.merge: patch`, and make ovnfs available on `PATH` or via `ovnfs.path`. Missing isolation is not permission to retry in the parent checkout.

Builder Bash requires Linux and Bubblewrap (`bwrap`). The wrapper disables networking and binds host files read-only; it is **not** a full sandbox and does not make host files confidential. Without a working wrapper, builder shell checks are blocked. Builders use native editing tools for source changes, never Bash to work around an edit denial. Normal OMP approvals still apply.

OMP handles native patch application. The parent must inspect test results and what actually applied, preserve and reconcile conflicts without forcing a merge, then test and independently review the combined tree. Neither a worker report nor a clean application certifies a fix.

## Routing and data

- Set `OMP_SWARM_ROUTER` to `typesafe` (default), `boundless/<alias>` (any non-abliterated discussion alias), or `direct`. The default TypeSafe model is `jev-preview` (`OMP_SWARM_JEV_MODEL` overrides it). Classifiers deliver at or above `OMP_SWARM_THRESHOLD` (default `0.60`); malformed scores deliver nothing. `@Name` bypasses the classifier and is visible to the operator. Final-round posts go to the parent.
- `--open` and project research waves always use directed-only routing, regardless of router settings. You can omit TypeSafe credentials if you only use directed or Boundless routing. `--open` scopes swarm delegation to authorized Boundless roles without an external judge or research service; it does not change the parent model or make every host tool or provider open.
- The parent sees the request and results. Boundless discussion workers get the screened goal, assignments, roster, assigned evidence or packets, their own prior posts, and selected peer posts. A classifier receives undirected post text and candidate focuses, not complete packets, but a worker can restate evidence. Native scouts and builders can send relevant project instructions, file contents, and tool results to their Boundless models.
- Keep public and project work separate. Use anonymous sources and a clean context for public scouts. Never dispatch credentials, personal records, private third-party material, raw logs, or datasets. Screening and path/URL checks are not confidentiality or network isolation guarantees.
- Feeds stay under `~/.omp/agent/swarm/` until removed. OMP can separately retain session and Agent Hub history. Provider charges and retention policies apply.

## Inspect a run

`/swarm-feed [id]` shows the local text feed; omit the ID to read the latest feed in the current session. Use the dispatch ID from another session. The feed records posts, routes, and outcomes, not raw scout transcripts. Agent Hub shows individual jobs.

- **Live text split:** `/swarm-feed [id] --split` needs a Tern pane, the Tern CLI, and Bun on `PATH`. No board plugin is needed.
- **Native board:** From the source checkout root, run `tern plugin install ./tern` and check that `swarm` is ready in `tern plugin list --json`. In a Tern pane, use `/swarm-feed [id] --board` for an existing run, `/swarm --board <goal>` for a new one, or set `OMP_SWARM_BOARD=auto` to open it when a feed starts. The board follows the local `.swarm` file and is read-only; it does not need a standalone Bun executable.

The board has **Agents, Timeline, Routes, and Evidence** tabs. Routes shows a directed graph with delivery counts; inspect a sender–recipient pair to see its history. Use `Tab` / `Shift+Tab` to switch tabs, `↑` / `↓` or `k` / `j` to select, and `Enter` to inspect or drill into an agent or route. `f` cycles filters; `[` / `]` paginate rows. In a long message, `,` / `.` page through the full text and `<` / `>` jump to the first or last page. `Esc` backs out or clears a drill-down; `r` retries reading.

## Development

With Bun and OMP on `PATH`, run `bun test tests/swarm.test.ts tests/persistent.test.ts` for native command and continuation coverage using disposable OMP homes and synthetic model responses. For the isolated edit/test/apply smoke, use Linux with Bubblewrap installed, ovnfs running and Git on `PATH`, then run `SWARM_NATIVE_SMOKE=1 bun test tests/builders.test.ts`.

To remove the OMP plugin, use `omp plugin uninstall omp-boundless-swarm` and start a new session.
