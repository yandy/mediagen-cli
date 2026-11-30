/**
 * `skills install`: copy the skill this package ships into a directory an agent reads.
 */

import fs from "node:fs";
import path from "node:path";
import type { Command } from "commander";
import { installSkills } from "../skill.js";
import { writeErrLine, writeLine } from "./emit.js";

/** `skills install` needs no config and no network; stdout carries the paths only. */
function runSkillInstall(flags: { dir?: string; json?: boolean }): void {
  const installed = installSkills(flags.dir ?? "");
  const container = path.dirname(installed[0].path);

  // `--dir` names the directory that holds skills. Pointing it at one skill's own
  // directory nests a level deeper than any agent looks, so say so rather than
  // leaving a silently unusable install.
  if (fs.existsSync(path.join(container, "SKILL.md"))) {
    writeErrLine(
      `note: ${container} already holds a SKILL.md; --dir names the directory that contains ` +
        `skills, so the skill landed in ${installed[0].path}`,
    );
  }

  if (flags.json === true) {
    writeLine(JSON.stringify({ skills: installed }));
    return;
  }

  for (const entry of installed) {
    if (entry.replaced) writeErrLine(`replaced the existing copy at ${entry.path}`);
  }
  for (const entry of installed) writeLine(entry.path);
}

/** Registers `skills install`. */
export function registerSkills(program: Command): void {
  const skills = program
    .command("skills")
    .description("Install the agent skill this package ships");
  skills
    .command("install")
    .description(
      "Copy the skill into a directory an agent reads skills from, replacing an older copy",
    )
    .option(
      "--dir <path>",
      "the skills directory, e.g. ~/.claude/skills (the skill lands in <path>/mediagen)",
    )
    .option("--json", "print a JSON result")
    .action(async (flags: { dir?: string; json?: boolean }) => {
      runSkillInstall(flags);
    });
}
