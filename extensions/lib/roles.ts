import { closeSync, constants, fstatSync, mkdirSync, openSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import type { ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import { canonical, modelIds } from "./boundless-models";
import { assertPrivateDirectory } from "./swarm-feed";
import { sensitiveText } from "./swarm-safety";

const defaults = {
  advisor: "Adversarially audit the coordinator's decision. Look for a counterexample that changes the outcome, an unsupported leap or a stronger alternative. Require a discriminating observation, not a vote.",
  analyst: "Develop the strongest solution supported by the evidence. State its assumptions.",
  dreamer: "Invent a non-obvious rival to the obvious approach. Invert one assumption or transfer a mechanism from another field. Label it hypothesis, not evidence. Predict a measurable difference from the baseline and the cheapest experiment that could kill it. Abandon or revise it if contradicted.",
  reviewer: "Check the proposed approach against the acceptance criteria and edge cases.",
  tester: "Design the smallest discriminating test. Specify the input, expected observation and what would falsify the claim. Do not claim to have executed it.",
  extractor: "Compare the evidence on matching units, baselines and conditions. Flag missing facts.",
  critic: "Independently seek the strongest counterexample. Explain what would reverse your conclusion.",
};
const native = ["swarm-builder", "swarm-project", "swarm-web"] as const;
type Native = typeof native[number];
type Profile = { model?: string; instructions?: string };
type Roles = Map<string, Profile>;
const fileName = "swarm/roles.yml";
const rolePath = () => join(process.env.PI_CODING_AGENT_DIR || join(homedir(), ".omp/agent"), fileName);
const isNative = (role: string): role is Native => native.some(name => name === role);

export function initializeRoles(): string {
  const path = rolePath();
  const dir = dirname(path);
  const template = [
    '# Optional model: kimi or model: "@reviewer" (an OMP model role).',
    '# Add a named discussion role with instructions; select it using /swarm --roles=analyst,critic.',
    ...Object.entries(defaults).map(([name, instructions]) => `${name}:\n  instructions: ${JSON.stringify(instructions)}`),
    '# Native agents take a model only. Edit their instructions in OMP agents/*.md.',
    ...native.map(name => `# ${name}: {model: deepseek}`), "",
  ];
  try {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    assertPrivateDirectory(dir);
    writeFileSync(path, template.join("\n"), { flag: "wx", mode: 0o600 });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") return `Already exists; left unchanged: ${path}`;
    throw new Error(`Could not create ${fileName}. Use a private, owner-only swarm directory (0700).`);
  }
  return `Created ${path}. Edit it and use /swarm-roles to check your configuration.`;
}

function readConfig(): unknown {
  const path = rolePath();
  let fd: number | undefined;
  try {
    assertPrivateDirectory(dirname(path));
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const stat = fstatSync(fd);
    if (!stat.isFile() || (process.getuid && (stat.uid !== process.getuid() || (stat.mode & 0o022)))) throw new Error();
    return Bun.YAML.parse(readFileSync(fd, "utf8"));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return {};
    throw new Error(`Cannot load ${fileName}. Use valid YAML in an owned regular file (0600) and a private directory (0700).`);
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

function mapping(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function loadRoles(): Roles {
  const config = readConfig();
  if (!mapping(config)) throw new Error(`${fileName} must map role names to profiles.`);
  const roles: Roles = new Map(Object.entries(defaults).map(([name, instructions]) => [name, { instructions }]));
  for (const [name, profile] of Object.entries(config)) {
    if (!/^[a-z][a-z0-9_-]*$/.test(name) || sensitiveText(name) || !mapping(profile)) {
      throw new Error(`Invalid ${fileName} entry. Use a lowercase role name and a mapping.`);
    }
    const { model, instructions = roles.get(name)?.instructions } = profile;
    if (Object.keys(profile).some(field => field !== "model" && field !== "instructions")) {
      throw new Error(`Unknown ${fileName} field. Only instructions and model are supported.`);
    }
    if (model !== undefined && (typeof model !== "string" || sensitiveText(model) ||
      (!Object.hasOwn(modelIds, model) && !/^@[A-Za-z0-9_][A-Za-z0-9_.-]*$/.test(model)))) {
      throw new Error(`Invalid ${fileName} model. Use a Boundless alias or quoted "@role".`);
    }
    if (isNative(name)) {
      if (!model || instructions !== undefined) throw new Error(`Set only model for ${name}; edit its native OMP agent for instructions.`);
      roles.set(name, { model });
    } else {
      if (typeof instructions !== "string" || !instructions.trim() || sensitiveText(instructions)) {
        throw new Error(`Discussion roles in ${fileName} need nonempty, credential-free instructions.`);
      }
      roles.set(name, { instructions: instructions.trim(), model });
    }
  }
  return roles;
}

function resolvePin(ctx: ExtensionContext, spec: string): string {
  if (!spec.startsWith("@")) return spec;
  const model = ctx.models.resolve(spec);
  const alias = model && Object.keys(modelIds).find(key => canonical(model, modelIds[key]));
  if (!alias) throw new Error(`OMP model role ${spec} must resolve to a supported, authenticated Boundless model.`);
  return alias;
}

function nativePin(ctx: ExtensionContext, role: Native, alias: string): string {
  if (!["deepseek", "kimi", "qwen", "abliterated"].includes(alias) || !ctx.models.list().some(model => canonical(model, modelIds[alias]))) {
    throw new Error(`${role} requires an authenticated Boundless deepseek, kimi, qwen or abliterated model.`);
  }
  return modelIds[alias];
}

export function nativeModel(ctx: ExtensionContext, role: Native): string | undefined {
  const spec = loadRoles().get(role)?.model;
  return spec && nativePin(ctx, role, resolvePin(ctx, spec));
}

export function discussionRoles(ctx: ExtensionContext, roles: Roles, count: number, research: boolean, roster?: readonly (string | undefined)[]) {
  if (roster && roster.length !== count) throw new Error(`The operator selected ${roster.length} roles. Supply exactly that many members in order.`);
  const middle = research ? ["extractor", "dreamer", "tester"] : ["reviewer", "tester", "dreamer"];
  return Array.from({ length: count }, (_, i) => {
    const role = roster?.[i] ?? (i === 0 ? "analyst" : i === count - 1 ? "critic" : middle[(i - 1) % middle.length]);
    const profile = roles.get(role);
    if (!profile?.instructions) throw new Error(`Unknown discussion role: ${role}. Use /swarm-roles to list available roles.`);
    return { role, instructions: profile.instructions, model: profile.model && resolvePin(ctx, profile.model) };
  });
}

export function advisorProfile(ctx: ExtensionContext, roles: Roles) {
  const [profile] = discussionRoles(ctx, roles, 1, false, ["advisor"]);
  const model = profile.model ?? (ctx.models.list().some(candidate => canonical(candidate, modelIds.kimi)) ? "kimi" : "deepseek");
  return { model, instructions: profile.instructions };
}

export function describeRoles(ctx: ExtensionContext): string {
  const roles = loadRoles();
  const lines = [`Edit ${rolePath()} (create with /swarm-roles init).`, "Discussion · /swarm --roles=analyst,critic <goal>"];
  const model = (name: string, fallback: string) => {
    const spec = roles.get(name)?.model;
    if (!spec) return fallback;
    const alias = resolvePin(ctx, spec);
    if (isNative(name)) nativePin(ctx, name, alias);
    return spec === alias ? spec : `${spec} → ${alias}`;
  };
  for (const name of roles.keys()) if (!isNative(name) && name !== "advisor") lines.push(`  ${name} · ${model(name, "automatic")}`);
  lines.push(`Coordinator · advisor · ${model("advisor", "kimi → deepseek")} · challenge, rebuttal and reassessment`);
  lines.push("Native OMP agents · edit agents/<name>.md");
  for (const name of native) lines.push(`  ${name} · ${model(name, "deepseek → kimi → qwen")}`);
  return lines.join("\n");
}
