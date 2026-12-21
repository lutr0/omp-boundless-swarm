# Boundless Swarm for Oh My Pi

Run an independent review or a source-backed investigation from one OMP command. A swarm starts with separate assessments, delivers only relevant peer messages, then returns the evidence and disagreements to the parent session. Research is built in: no external orchestration service or second lead is required.

```text
/swarm Compare the failure modes of these two queue designs
/swarm --research Which SQLite settings protect committed writes across power loss?
/swarm --open --persistent Check that answer against the strongest counterexample
/swarm-feed --split
```

## Install

Use a recent [Oh My Pi](https://github.com/can1357/oh-my-pi) with Agent Hub and extension stop hooks (tested with 19.8.6 on Linux). Pass this repository's HTTPS clone URL to `omp plugin install`, or download the source and run the following from its root:

```sh
omp plugin link .
```

Start a **new** OMP session. Don't load a second copy of the extension. OMP supplies the runtime imports; no build step, separate service, or global model-role changes are needed. Tern and a standalone Bun executable are optional for the live split.

### Providers

Keep your normal OMP parent model. Configure a `boundless` provider and, for automatic relevance routing, a separate `typesafe` credential. If not already configured, merge the following into the `providers` section of your OMP `models.yml` (normally `~/.omp/agent/models.yml`). Set the named environment variables in the environment running OMP, or use OMP's credential store. Never put a key in a prompt or commit one.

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

For directed-only research, omit `typesafe` and use `--open`. Check `omp models find deepseek-v4.1-flash-1214` for an available Boundless model. The default is `deepseek/deepseek-v4.1-flash-1214`. Discussion aliases also include `kimi`, `qwen`, `glm`, `ergo` and optionally `abliterated`. Availability depends on the provider catalog. A missing requested model is an error, not permission to change providers.

## One command, three ways to work

- **Review** — `/swarm <goal>` runs one wave of 2–8 tool-free Boundless workers. They get the shared goal, roster, individual assignments, screened packets, their own history and selected new posts. The first round is independent. Subsequent rounds wake recipients, not the whole group. Each worker has one 2,000-character post per round; a wave stops when inboxes are empty or after 2–4 rounds (default 3).
- **Research** — `--research` adds source collection and an evidence ledger. The parent can dispatch read-only `swarm-web` scouts for anonymous public sources and `swarm-project` scouts for approved local files. It checks anchors and assigns short excerpts to analysts by stable source ID. The first member develops the case; the last starts blind to the proposed answer. The parent compares alternatives, verifies primary sources and reports unresolved conflicts. A citation is an anchor to check, not proof of truth.
- **Persistent research** — `--persistent` includes research. When a wave finishes, the parent asks which feasible check would most improve or reverse its best answer. It can gather new evidence, challenge the incumbent and keep the better-supported result. A stop hook allows one reassessment per completed wave; no new wave means no further continuation. Duplicate evidence cannot buy a new wave. Stop early on convergence, blockers or user limits. Four waves is a ceiling, not a target. Normal cancellation still applies. This does not change OMP's global persistent mode.

`--open` implies research and disables TypeSafe for this swarm. Boundless discussion workers use explicit `@Name` replies; other posts go to the parent. Project evidence also uses directed-only routing. The parent is still the OMP session you chose. For an all-open run, select an open Boundless parent as well and review your host's other tools and providers.

`--abliterated` separately permits the parent to select the corresponding Boundless model for an individual discussion worker. It is never an automatic fallback. Put all options before the goal. With unattended execution and appropriate tool approvals, use a final, explicit print argument:

```sh
omp --wait-async -p '/swarm --open --persistent Compare the documented limits in two releases'
```

## Inspect a run

`/swarm-feed` prints the latest feed in the current session. `/swarm-feed <id>` opens an earlier local feed; add `--split` inside Tern to follow it live. In another session, use the explicit ID shown during dispatch. The feed records discussion and delivery decisions, not raw scout transcripts. Agent Hub also shows individual jobs.

For normal public discussion, one TypeSafe System One request per undirected post asks `jev-preview` which peer focuses are relevant. A score of at least 0.60 delivers the post. A missing or malformed score fails the batch closed. `@Name` bypasses the classifier; it is not private from the operator. Final replies are for the parent alone.

## Data boundaries

- The OMP parent sees the request and results. Boundless processes worker inputs. The Jev route sends undirected post text and possible recipients' focuses, not entire packets. Workers can restate material; filtering is not a confidentiality guarantee.
- Use only shareable evidence. Keep public and project questions separate. Never dispatch credentials, private third-party content, personal records, raw logs or datasets. Secret-pattern checks are a backstop, not a substitute for screening.
- Native scouts are OMP subagents, not sandboxes. OMP may supply project instructions and directory context. Use a clean working directory for public research; do not use scouts when inherited context is unsafe. Path and URL checks do not isolate filesystems, DNS or redirects.
- Feed files stay under `~/.omp/agent/swarm/` until removed. OMP may separately retain session and Agent Hub history. Provider charges and retention policies apply. The plugin does not publish any run data to GitHub.

## Development

With Bun and OMP on `PATH`, run `bun test tests`. Native tests use disposable OMP homes and synthetic model responses. To remove a linked or installed plugin, use `omp plugin uninstall omp-boundless-swarm` and start a new session.
