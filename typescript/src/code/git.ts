import { execFileSync } from "node:child_process";
import { ValidationError } from "../errors.js";
import { GIT_TIMEOUT, gitEnv } from "./remote.js";

/**
 * Read the safe.directory entries of the user's system and global git config, which the hardened env hides.
 *
 * @return (string[]): one "-c", "safe.directory=..." pair per entry.
 */
function safeDirectories(): string[] {
  const out: string[] = [];
  for (const scope of ["--system", "--global"]) {
    let printed = "";
    try {
      printed = execFileSync("git", ["config", scope, "--get-all", "safe.directory"], {
        stdio: ["ignore", "pipe", "ignore"],
        timeout: GIT_TIMEOUT * 1000,
        windowsHide: true,
      }).toString("utf8");
    } catch {}
    for (const value of printed.split(/\r?\n/).filter(Boolean)) out.push("-c", `safe.directory=${value}`);
  }
  return out;
}

/**
 * Run one read-only git command in a working tree and return what it prints.
 *
 * @param args (string[]): the git arguments.
 * @param field (string): the argument or flag at fault when git fails.
 * @param cwd (string | undefined): the working directory, or undefined for the current one.
 * @return (string): git's standard output; throws ValidationError naming git's own message when git fails.
 */
export function gitOutput(args: string[], field: string, cwd?: string): string {
  try {
    return execFileSync("git", [...safeDirectories(), "-c", "core.quotePath=false", ...args], {
      cwd,
      env: gitEnv(),
      stdio: ["ignore", "pipe", "pipe"],
      timeout: GIT_TIMEOUT * 1000,
      maxBuffer: Number.POSITIVE_INFINITY,
      windowsHide: true,
    }).toString("utf8");
  } catch (exc) {
    const error = exc as NodeJS.ErrnoException & { stderr?: Buffer };
    if (error.code === "ENOENT") throw new ValidationError("git is not installed or not on PATH", { field });
    if (error.code === "ETIMEDOUT") {
      throw new ValidationError(`git ${args.join(" ")} failed: no answer in ${GIT_TIMEOUT} seconds`, { field });
    }
    const reason = (error.stderr?.toString("utf8") ?? "").trim().split(/\r\n|\n|\r/)[0];
    const detail = reason ? `: ${reason}` : "";
    throw new ValidationError(`git ${args.join(" ")} failed${detail}`, { field });
  }
}
