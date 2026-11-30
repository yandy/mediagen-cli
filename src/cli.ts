#!/usr/bin/env node
import fs from "node:fs";
import { fileURLToPath, pathToFileURL } from "node:url";
import { Command, CommanderError } from "commander";
import { registerAuth } from "./commands/auth.js";
import { registerConfig } from "./commands/config.js";
import { emit } from "./commands/emit.js";
import { registerImage } from "./commands/image.js";
import { registerSkills } from "./commands/skills.js";
import { registerVideo } from "./commands/video.js";
import { prepareConfigFile } from "./config.js";
import { UsageError } from "./errors.js";
import { renderError } from "./output.js";

/**
 * Everything the CLI needs from the outside world that tests must be able to
 * replace. `isTTY` is a function because a test decides it per invocation.
 */
export interface CliDeps {
  isTTY?: () => boolean;
  /** Reads one line of secret input without echoing it. */
  readSecret?: (prompt: string) => Promise<string>;
}

export interface ProgramOptions {
  deps?: CliDeps;
  /** Where commander writes help and usage errors; defaults to the process streams. */
  writeOut?: (text: string) => void;
  writeErr?: (text: string) => void;
}

const ROOT_HELP = `
Built for AI agents: explicit flags, no interactive prompts, machine-readable output.

Quickstart:
  mediagen config show                                    # any command creates config.toml on first use
  mediagen config add my-proxy --api-type openai --base-url https://proxy.example.com --model qwen-image-3.0
  mediagen login --provider my-proxy --api-key sk-...      # store a key in auth.json
  mediagen image generate "a red fox in fresh snow" --provider my-proxy --out-dir ./out
  mediagen image edit "make the sky sunset orange" --image ./photo.jpg
  mediagen image generate "..." --json               # {"ok":..,"files":[..],"errors":[..]}
  mediagen video generate "a fox running through deep snow" --provider volcengine
  mediagen video generate "..." --no-wait --json     # returns the task id immediately
  mediagen video status <task-id>                    # check a task you already paid for

Subcommands:
  login / logout    store or remove a provider's API key in auth.json; provider
                    definitions live in config.toml
  auth status       which key each provider would use and where it came from (masked)
  config show       the resolved configuration, with a source note for each value
  config path       where config.toml lives
  config add        create a provider in config.toml (edit the file for anything else)
  skills install    copy the agent skill this package ships into a directory you name
  video generate    create and pay for a video task, then save the result
  video status      look at one task once, and save its video if it finished

Exit codes: 0 success — including a partial image success that saved at least one
file, a video task that was created and is still running, or a video task that was
merely read; 1 an API/config/runtime failure, 2 a usage error.

Run "mediagen image generate --help" or "mediagen video generate --help" for the flag
list, the model table and examples.`;

/**
 * The string behind `--version`, read from the `package.json` that ships beside
 * `dist/cli.js` — the tarball's version is the only version worth reporting, and
 * hard-coding it here would drift at the next bump. `undefined` when the file is
 * not there (the CLI inlined into some other bundle), in which case the flag is
 * simply not registered instead of printing a made-up number.
 */
function packageVersion(): string | undefined {
  try {
    const raw = fs.readFileSync(new URL("../package.json", import.meta.url), "utf8");
    const parsed = JSON.parse(raw) as { version?: unknown };
    return typeof parsed.version === "string" ? parsed.version : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Assembles the command tree. `exitOverride()` and `configureOutput()` must be set before
 * any `.command()` call: commander copies both to a subcommand when it is created, so
 * setting them later would only affect the root command.
 *
 * Each subject lives in `src/commands/` and registers its own subtree; the call order
 * below is the order `--help` lists the commands in.
 */
export function createProgram(options: ProgramOptions = {}): Command {
  const deps = options.deps ?? {};
  const program = new Command("mediagen");

  const version = packageVersion();
  if (version !== undefined) {
    program.version(version, "-V, --version", "print the packaged version and exit");
  }

  program
    .description(
      "Generate and edit images (Bailian qwen, Volcengine Ark doubao/seedream) and generate video (Ark seedance, MiniMax H3).",
    )
    .exitOverride()
    .configureOutput({
      writeOut: options.writeOut ?? ((text) => process.stdout.write(text)),
      writeErr: options.writeErr ?? ((text) => process.stderr.write(text)),
    })
    .addHelpText("after", ROOT_HELP);

  registerAuth(program, deps);
  registerConfig(program);
  registerSkills(program);
  registerImage(program);
  registerVideo(program);

  return program;
}

/**
 * `--help` and `--version` must work when config.toml is broken or cannot be
 * created, so they skip the bootstrap. Commander's implicit `help` command is
 * exempt too: it is printed in the CLI's own command list, so a user whose config
 * is broken will reach for it. The scan stops at `--` so a prompt that happens to
 * read "--help" (`image generate -- --help`) is not mistaken for a request for
 * help.
 */
export function requestsHelpOrVersion(argv: string[]): boolean {
  // `help [command]` only exists as the first token; anything later is a value.
  if (argv[0] === "help") return true;

  for (const arg of argv) {
    if (arg === "--") return false;
    if (arg === "-h" || arg === "--help" || arg === "-V" || arg === "--version") return true;
  }
  return false;
}

/**
 * Runs the CLI and returns the exit code without ever calling `process.exit`,
 * so tests can drive it in-process and the bin wrapper owns the exit.
 *
 * The bootstrap stage runs before commander dispatches: config.toml is created
 * when absent and validated when present, so every command sees the same file
 * and a broken one is reported as a `ConfigError` before any command logic runs.
 */
export async function main(argv: string[], deps: CliDeps = {}): Promise<number> {
  // Commander's own diagnostics are buffered so that a usage error can still be
  // reported as JSON when the caller asked for --json.
  const buffer: string[] = [];

  try {
    if (!requestsHelpOrVersion(argv)) prepareConfigFile();

    const program = createProgram({
      deps,
      writeOut: (text) => buffer.push(text),
      writeErr: (text) => buffer.push(text),
    });
    await program.parseAsync(argv, { from: "user" });
    return 0;
  } catch (error) {
    if (error instanceof CommanderError) {
      return reportCommanderError(error, buffer.join(""), argv.includes("--json"));
    }
    return reportError(error, argv.includes("--json"));
  }
}

function reportError(error: unknown, jsonMode: boolean): number {
  const rendered = renderError(error, jsonMode);
  emit(rendered);
  return rendered.exitCode;
}

/**
 * Commander throws instead of exiting because of `exitOverride()`. Help output is
 * a success; anything else is a usage error, which this CLI reports as exit 2.
 */
function reportCommanderError(error: CommanderError, text: string, jsonMode: boolean): number {
  if (error.exitCode === 0) {
    if (text !== "") process.stdout.write(text);
    return 0;
  }

  // A bare group command (`mediagen`, `mediagen image`, ...): show its help, then fail.
  if (error.code === "commander.help") {
    if (!jsonMode) {
      if (text !== "") process.stdout.write(text);
      return 2;
    }
    return reportError(
      new UsageError('missing command; run "mediagen --help" to list the commands'),
      true,
    );
  }

  const message = error.message.replace(/^error:\s*/, "").trim();
  if (jsonMode) return reportError(new UsageError(message), true);

  process.stderr.write(text.trim() === "" ? `${message}\n` : text);
  return 2;
}

/**
 * The canonical `file://` URL of a module path, or `undefined` when there is no
 * such path (`node -e`, a REPL) or it cannot be resolved.
 *
 * Both sides of the guard below go through `realpathSync` because Node resolves the
 * *main* module through `realpath` too (that is what `--preserve-symlinks-main`
 * disables). Comparing a realpath'd `import.meta.url` against the raw `argv[1]` is
 * false for every symlinked invocation — the `mediagen` shim npm creates for
 * `bin.mediagen`, `npx`, `node_modules/.bin/mediagen` — which made the packaged binary
 * print nothing and exit 0, the worst failure mode for an agent-facing CLI.
 * Resolving both sides keeps `--preserve-symlinks-main` working as well.
 */
function realHref(modulePath: string | undefined): string | undefined {
  if (modulePath === undefined) return undefined;
  try {
    return pathToFileURL(fs.realpathSync(modulePath)).href;
  } catch {
    return undefined;
  }
}

/** This module's canonical URL, or `undefined` if a loader gave it a non-`file:` one. */
function selfHref(moduleUrl: string): string | undefined {
  try {
    return realHref(fileURLToPath(moduleUrl));
  } catch {
    return undefined;
  }
}

const thisModule = selfHref(import.meta.url);

const invokedAsScript = thisModule !== undefined && thisModule === realHref(process.argv[1]);

if (invokedAsScript) {
  process.exit(await main(process.argv.slice(2)));
}
