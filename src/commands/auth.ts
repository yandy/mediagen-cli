/**
 * `login`, `logout` and `auth status`: the commands that only touch auth.json.
 */

import readline from "node:readline";
import { Writable } from "node:stream";
import type { Command } from "commander";
import {
  authPath,
  maskKey,
  removeApiKey,
  resolveApiKey,
  saveApiKey,
  type StoredKeySource,
} from "../auth.js";
import {
  configPath,
  loadConfig,
  noProviderSelectedMessage,
  validateProviderShape,
  type TaskConfig,
} from "../config.js";
import { UsageError } from "../errors.js";
import { shellArg, tomlKey } from "../toml.js";
import type { CliDeps } from "../cli.js";
import { writeLine } from "./emit.js";

interface LoginFlags {
  provider?: string;
  apiKey?: string;
  json?: boolean;
}

interface ProviderFlags {
  provider?: string;
  json?: boolean;
}

export interface KeyStatus {
  configured: boolean;
  source: StoredKeySource | "none";
  masked_key?: string;
}

/** The body of `login --help`: where a key comes from, and which entry owns it. */
const LOGIN_HELP = `
A key belongs to a provider entry in config.toml, and every task of that entry uses it:
--api-key on any command, else the entry's api_key_env variable, else auth.json. There is no
protocol-level default variable, so two entries that speak the same protocol can hold
different keys. Stored keys are only ever printed masked.`;

async function runLogin(flags: LoginFlags, deps: CliDeps): Promise<void> {
  const config = loadConfig();
  const name = flags.provider ?? config.default_provider;
  assertKnownProvider(name, config);

  const key = await resolveLoginKey(name, flags.apiKey, deps);
  saveApiKey(name, key);

  const masked = maskKey(key);
  if (flags.json === true) {
    writeLine(
      JSON.stringify({
        ok: true,
        provider: name,
        masked_key: masked,
        auth_file: authPath(),
      }),
    );
    return;
  }

  writeLine(`saved API key ${masked} for provider "${name}" to ${authPath()}`);
}

/**
 * login stores keys but never creates a provider: a provider definition
 * (api_type/base_url/model) lives in config.toml, so an unknown name is a usage
 * error that points at the two ways to create one.
 */
function assertKnownProvider(name: string, config: TaskConfig): void {
  if (name === "") throw new UsageError(noProviderSelectedMessage());
  if (!Object.hasOwn(config.providers, name)) {
    throw new UsageError(
      `unknown provider "${name}": login stores API keys but never creates providers; ` +
        `add a [providers.${tomlKey(name)}] table to ${configPath()} first ` +
        `(or run "mediagen config add ${shellArg(name)} ...")`,
    );
  }
  // A provider that exists but has no usable shape is just as unusable as a
  // missing one, and storing a key for it would look like success and then fail
  // later. This check is task-free on purpose: a video-only provider needs a key
  // just as much as an image-only one.
  try {
    validateProviderShape(name, config);
  } catch (error) {
    throw new UsageError(error instanceof Error ? error.message : String(error));
  }
}

async function resolveLoginKey(
  provider: string,
  flagKey: string | undefined,
  deps: CliDeps,
): Promise<string> {
  const fromFlag = flagKey?.trim();
  if (fromFlag !== undefined && fromFlag !== "") return fromFlag;

  const isTTY = deps.isTTY ?? (() => Boolean(process.stdin.isTTY));
  if (!isTTY()) {
    throw new UsageError(
      `no API key for provider "${provider}": pass --api-key <key>; ` +
        "reading the key interactively needs a TTY on stdin",
    );
  }

  const readSecret = deps.readSecret ?? readSecretFromTerminal;
  const key = (await readSecret(`API key for provider "${provider}" (input is hidden): `)).trim();
  if (key === "") throw new UsageError("the API key was empty; nothing was saved");
  return key;
}

/**
 * Reads one line from the terminal without echoing it: readline thinks it has a
 * terminal, but its output stream discards everything, so the keystrokes stay
 * invisible while editing (backspace) still works.
 */
function readSecretFromTerminal(promptText: string): Promise<string> {
  return new Promise((resolve, reject) => {
    process.stderr.write(promptText);

    const muted = new Writable({
      write(_chunk, _encoding, callback) {
        callback();
      },
    });
    const rl = readline.createInterface({
      input: process.stdin,
      output: muted,
      terminal: true,
    });

    const finish = (action: () => void): void => {
      rl.close();
      process.stderr.write("\n");
      action();
    };

    rl.on("SIGINT", () => {
      finish(() => reject(new UsageError("login cancelled")));
    });
    rl.question("", (answer) => {
      finish(() => resolve(answer));
    });
  });
}

function runLogout(flags: ProviderFlags): void {
  const config = loadConfig();
  const name = flags.provider ?? config.default_provider;
  if (name === "") throw new UsageError(noProviderSelectedMessage());
  const removed = removeApiKey(name);

  if (flags.json === true) {
    writeLine(JSON.stringify({ ok: true, provider: name, removed }));
    return;
  }
  writeLine(
    removed
      ? `removed the API key for provider "${name}" from ${authPath()}`
      : `no API key stored for provider "${name}"; nothing to do`,
  );
}

function runAuthStatus(flags: { json?: boolean }): void {
  const config = loadConfig();
  const entries: (KeyStatus & { name: string })[] = [];
  const details: string[] = [];

  for (const [name, override] of Object.entries(config.providers)) {
    const apiKeyEnv = override.api_key_env;
    const resolved = resolveApiKey({ name, api_key_env: apiKeyEnv }, undefined, process.env);

    const entry: KeyStatus & { name: string } = {
      name,
      configured: resolved !== null,
      source: resolved?.source ?? "none",
    };
    if (resolved !== null) {
      entry.masked_key = maskKey(resolved.key);
      details.push(`${entry.masked_key} (${describeKeySource(apiKeyEnv, resolved.source)})`);
    } else {
      details.push(`not configured (${missingKeyHint(name, apiKeyEnv)})`);
    }
    entries.push(entry);
  }

  if (flags.json === true) {
    writeLine(JSON.stringify({ providers: entries }));
    return;
  }

  const width = entries.reduce((max, entry) => Math.max(max, entry.name.length), 0);
  const lines = entries.map((entry, index) => `${entry.name.padEnd(width)}  ${details[index]}`);
  lines.push(`auth file: ${authPath()}`);
  writeLine(lines.join("\n"));
}

/**
 * `auth.json` is keyed by provider name, and `resolveApiKey()` needs nothing but
 * that name and the entry's own `api_key_env`. An incomplete config.toml entry
 * can therefore still be reported instead of failing the whole command.
 */
export function describeKeySource(apiKeyEnv: string | undefined, source: StoredKeySource): string {
  if (source === "env") return `env ${apiKeyEnv ?? "environment variable"}`;
  return `auth.json: ${authPath()}`;
}

export function missingKeyHint(name: string, apiKeyEnv: string | undefined): string {
  const hints = [`run "mediagen login --provider ${shellArg(name)}"`];
  if (apiKeyEnv !== undefined) hints.push(`set ${apiKeyEnv}`);
  hints.push("pass --api-key");
  return hints.join(", ");
}

/** Registers `login`, `logout` and `auth status`, in that order. */
export function registerAuth(program: Command, deps: CliDeps): void {
  program
    .command("login")
    .description("Store an API key for a provider in auth.json (mode 600)")
    .option("--provider <name>", "provider name (default: config default_provider)")
    .option("--api-key <key>", "the key; omit to be prompted (needs a TTY)")
    .option("--json", "print a JSON result")
    .addHelpText("after", LOGIN_HELP)
    .action(async (flags: LoginFlags) => {
      await runLogin(flags, deps);
    });

  program
    .command("logout")
    .description("Remove the stored API key for a provider")
    .option("--provider <name>", "provider name (default: config default_provider)")
    .option("--json", "print a JSON result")
    .action(async (flags: ProviderFlags) => {
      runLogout(flags);
    });

  const auth = program.command("auth").description("Inspect stored credentials");
  auth
    .command("status")
    .description("Show which API key each provider would use, and where it came from")
    .option("--json", "print a JSON result")
    .action(async (flags: { json?: boolean }) => {
      runAuthStatus(flags);
    });
}
