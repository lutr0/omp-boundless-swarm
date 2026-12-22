import { constants } from "node:fs";
import { access, realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, join, relative, sep } from "node:path";

const bubblewrap = "/usr/bin/bwrap";
const bash = "/bin/bash";
const systemPath = "/usr/local/bin:/usr/bin:/bin";
const toolBin = "/tmp/swarm-bin";
const localTools = ["bun", "git", "node", "python", "python3"];

function quote(word: string): string {
  return `'${word.replaceAll("'", "'\\''")}'`;
}

function atOrBelow(path: string, dir: string): boolean {
  const offset = relative(dir, path);
  return offset === "" || (offset !== ".." && !offset.startsWith(`..${sep}`) && !isAbsolute(offset));
}

export async function isolatedCheck(root: string, gitdir: string, command: string): Promise<string | undefined> {
  if (process.platform !== "linux") return;
  try {
    const [home, gitSource] = await Promise.all([
      realpath(homedir()), realpath(gitdir), access(bubblewrap, constants.X_OK), access(bash, constants.X_OK),
    ]);
    if (home === "/" || atOrBelow(home, root) || atOrBelow(bubblewrap, home) || atOrBelow(bash, home)) return;

    const args = [
      "--ro-bind / /", "--dev /dev", "--proc /proc",
      "--unshare-net", "--unshare-pid", "--unshare-ipc", "--die-with-parent", "--new-session", "--cap-drop ALL",
      "--tmpfs /tmp", "--tmpfs /run",
    ];
    const bind = (option: string, source: string, target = source) => args.push(option, quote(source), quote(target));
    if (!atOrBelow(home, "/tmp") && !atOrBelow(home, "/run")) args.push("--tmpfs", quote(home));
    // Checks inspect the candidate patch; only native edit/write may change it.
    bind("--ro-bind", root);
    // Keep the ovnfs repository readable even when a private mount covers its host path.
    if ([home, "/tmp", "/run", root].some(dir => atOrBelow(gitdir, dir) || atOrBelow(gitSource, dir))) {
      bind("--ro-bind", gitSource, gitdir);
    }

    args.push("--dir /tmp/swarm-home", `--dir ${toolBin}`);
    for (const name of localTools) {
      if (Bun.which(name, { PATH: systemPath })) continue;
      const executable = Bun.which(name);
      if (executable && isAbsolute(executable)) {
        const source = await realpath(executable);
        if (!atOrBelow(source, root)) bind("--ro-bind", source, join(toolBin, name));
      }
    }
    // A leading comment prevents OMP from treating the script as an external
    // argument of the form name=scheme://path before Bubblewrap sees it.
    const script = command.includes("://") ? `#=\n${command}` : command;
    args.push(
      "--clearenv", "--setenv HOME /tmp/swarm-home", "--setenv TMPDIR /tmp",
      `--setenv PATH ${systemPath}:${toolBin}`, "--setenv LC_ALL C",
      "--chdir", quote(root), "--", bash, "--noprofile --norc -c", quote(script),
    );
    // OMP hoists the literal cd before shell setup, so checkout-controlled direnv
    // files never run in the outer shell. The payload itself is one literal argv.
    return `cd / && ${bubblewrap} ${args.join(" ")}`;
  } catch {
    return undefined;
  }
}
