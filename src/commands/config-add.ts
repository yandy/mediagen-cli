/**
 * `config add`: the only command that writes config.toml. Everything here exists to keep
 * that write faithful — comments, key order and unrelated tables survive, and a value the
 * rewrite could not preserve stops the write instead of landing.
 */

import fs from "node:fs";
import { parse as parseToml, type TomlTable } from "smol-toml";
import { configPath, loadConfig, writeConfigFile } from "../config.js";
import { ConfigError, UsageError } from "../errors.js";
import { shellArg, tomlBasicString, tomlKey } from "../toml.js";
import type { Command } from "commander";
import type { Task } from "../types.js";
import { adapterPath } from "../api/index.js";
import { originBaseUrl } from "./config.js";
import { writeErrLine, writeLine } from "./emit.js";
import { parseChoice } from "./flags.js";

interface ConfigAddFlags {
  apiType?: string;
  baseUrl?: string;
  task?: string;
  model?: string;
  apiKeyEnv?: string;
  json?: boolean;
}

/**
 * Creates one `[providers.<name>]` table. This is the only place the CLI creates
 * a provider, and it writes every required field at once: a table that exists but
 * is missing `base_url` or `model` cannot be produced from the command line.
 * Anything else — changing a value, removing an entry — is a text edit by hand.
 */
export function runConfigAdd(name: string, flags: ConfigAddFlags): void {
  const provider = name.trim();
  if (provider === "") throw new UsageError("a provider name is required");

  const apiType = parseChoice(
    flags.apiType,
    ["openai", "dashscope", "ark", "minimax", "qwen"],
    "--api-type",
  );
  if (apiType === undefined) {
    throw new UsageError(
      '--api-type is required: "openai", "dashscope", "ark" or "minimax" ("qwen" still works as a deprecated alias of "openai")',
    );
  }
  if (flags.baseUrl === undefined) throw new UsageError("--base-url is required");
  const task: Task = parseChoice(flags.task, ["image", "video"], "--task") ?? "image";

  const model = (flags.model ?? "").trim();
  if (model === "") throw new UsageError("--model is required");
  // A blank optional field would be written out as an empty string, so it is
  // either sane or absent.
  const apiKeyEnv = flags.apiKeyEnv?.trim();
  if (flags.apiKeyEnv !== undefined && apiKeyEnv === "") {
    throw new UsageError("--api-key-env must not be empty");
  }

  const file = configPath();
  // The bootstrap in main() already created and validated this file, so the
  // append below sees exactly what the user will edit.
  const config = loadConfig();
  if (Object.hasOwn(config.providers, provider)) {
    // True whether the name is a real entry or a table that already nests one
    // (`[providers.a.b]`), which appending would also redefine.
    throw new UsageError(
      `a [providers.${tomlKey(provider)}] section already exists in ${file}; ` +
        `add a model with one more entry in models = [...] under ` +
        `[providers.${tomlKey(provider)}.${task}], or edit the table by hand`,
    );
  }

  // The protocol is declared per task: `api_type` is written into the task table
  // below, so the provider table is only the account (host + key).
  const dialect = apiType === "qwen" ? "openai" : apiType;
  const fields: Record<string, string> = {
    base_url: originBaseUrl(flags.baseUrl),
  };
  if (apiKeyEnv !== undefined) fields.api_key_env = apiKeyEnv;

  const before = fs.existsSync(file) ? fs.readFileSync(file, "utf8") : "";
  const beforeTable = before.trim() === "" ? undefined : parseToml(before);
  if (apiType === "qwen") {
    writeErrLine('note: api_type "qwen" is a deprecated alias; writing api_type = "openai"');
  }
  const after = appendProviderTable(before, provider, fields, task, model, dialect);
  assertFaithfulRewrite(beforeTable, after, provider, fields, task, model, dialect, file);
  try {
    writeConfigFile(after);
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    throw new ConfigError(`cannot write ${file}: ${reason}`);
  }

  if (flags.json === true) {
    writeLine(
      JSON.stringify({
        ok: true,
        provider,
        task,
        model,
        config_file: file,
        fields: { ...fields, api_type: dialect },
      }),
    );
    return;
  }

  const loginHint = `mediagen login --provider ${shellArg(provider)} --api-key ...`;
  const keyRoute =
    apiKeyEnv === undefined
      ? `run "${loginHint}" to store its key`
      : `set ${shellArg(apiKeyEnv)}, or run "${loginHint}"`;
  if (adapterPath(dialect, task) === undefined) {
    writeErrLine(
      `note: the "${dialect}" dialect has no "${task}" task; the table is stored, and ` +
        `"config show" will say the same`,
    );
  }

  writeLine(
    [
      `added provider "${provider}" to ${file} with an ${task} table defaulting to "${model}"`,
      `another model of the same provider is one more entry in models = [...] under [providers.${tomlKey(provider)}.${task}]`,
      keyRoute,
    ].join("\n"),
  );
}

/**
 * Appends a complete `[providers.<name>]` table plus one task table; the caller
 * checked the provider is absent. The pair is written together because a
 * provider with no task table cannot be used for anything.
 */
function appendProviderTable(
  text: string,
  name: string,
  fields: Record<string, string>,
  task: string,
  model: string,
  dialect: string,
): string {
  const lines = [`[providers.${tomlKey(name)}]`];
  for (const [key, value] of Object.entries(fields)) {
    lines.push(`${key} = ${tomlBasicString(value)}`);
  }
  lines.push("", `[providers.${tomlKey(name)}.${task}]`);
  lines.push(`api_type = ${tomlBasicString(dialect)}`);
  lines.push(`default = ${tomlBasicString(model)}`);
  lines.push(`models = [${tomlBasicString(model)}]`);
  const base = text.trim() === "" ? "" : text.endsWith("\n") ? `${text}\n` : `${text}\n\n`;
  return `${base}${lines.join("\n")}\n`;
}

/**
 * Confirms the rewritten TOML still parses, carries every field the rewrite
 * meant to write, and still contains every value the user had. A partial rewrite
 * that silently dropped a setting is worse than no rewrite, so the user is told
 * to edit the file instead.
 */
function assertFaithfulRewrite(
  before: TomlTable | undefined,
  after: string,
  name: string,
  expected: Record<string, string>,
  task: string,
  model: string,
  apiType: string,
  file: string,
): void {
  function fail(): never {
    throw new UsageError(
      `cannot safely rewrite ${file} for provider "${name}"; edit ${file} by hand instead`,
    );
  }

  let parsed: TomlTable;
  try {
    parsed = parseToml(after);
  } catch {
    fail();
  }

  const table = tableAt(parsed, ["providers", name]);
  for (const [key, value] of Object.entries(expected)) {
    if (table?.[key] !== value) fail();
  }

  const taskTable = tableAt(parsed, ["providers", name, task]);
  if (taskTable?.api_type !== apiType) fail();
  if (taskTable?.default !== model) fail();
  const models = taskTable?.models;
  if (!Array.isArray(models) || models.length !== 1 || models[0] !== model) fail();
  // A brand new provider table is an addition, so nothing needs exempting.
  if (before !== undefined && !isPreserved(before, parsed, [])) fail();
}

function tableAt(table: TomlTable, keys: string[]): TomlTable | undefined {
  let current: unknown = table;
  for (const key of keys) {
    if (!isRecord(current)) return undefined;
    current = current[key];
  }
  return isRecord(current) ? (current as TomlTable) : undefined;
}

/**
 * True when every leaf of `before` is present and unchanged in `after`. The
 * `exempt` path names the one value the rewrite is allowed to replace; anything
 * `after` adds (a brand new provider section, for instance) is fine.
 *
 * TOML datetimes parse into `TomlDate` objects, so two parses of the same
 * document never share a reference and a Date is also `isRecord()`-shaped with
 * no enumerable keys: compare datetimes by time value first, or the check is
 * blind to them in both directions.
 */
function isPreserved(before: unknown, after: unknown, exempt: string[]): boolean {
  if (before instanceof Date || after instanceof Date) {
    return sameInstant(before, after);
  }

  if (isRecord(before)) {
    if (!isRecord(after)) return false;
    for (const [key, value] of Object.entries(before)) {
      if (exempt.length === 1 && exempt[0] === key) continue;
      if (!(key in after)) return false;
      const nested = exempt.length > 1 && exempt[0] === key ? exempt.slice(1) : [];
      if (!isPreserved(value, after[key], nested)) return false;
    }
    return true;
  }

  if (Array.isArray(before)) {
    if (!Array.isArray(after) || after.length !== before.length) return false;
    return before.every((entry, index) => isPreserved(entry, after[index], []));
  }

  return before === after;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Compares two TOML datetimes by the instant they name, not by reference. */
function sameInstant(before: unknown, after: unknown): boolean {
  if (!(before instanceof Date) || !(after instanceof Date)) return false;
  const left = before.getTime();
  const right = after.getTime();
  // A datetime no Date can represent is NaN on both sides of an unchanged file.
  return Number.isNaN(left) ? Number.isNaN(right) : left === right;
}

/** Registers `config add`. Called from `registerConfig`, so `config` reads as one command. */
export function registerConfigAdd(config: Command): void {
  config
    .command("add <name>")
    .description("Create a [providers.<name>] table in config.toml")
    .option("--api-type <dialect>", "protocol dialect: openai, dashscope, ark or minimax")
    .option("--base-url <url>", "the provider's origin, e.g. https://ark.cn-beijing.volces.com")
    .option("--task <image|video>", "which task table to create (default: image)")
    .option("--model <id>", "the model id this task defaults to")
    .option("--api-key-env <VAR>", "environment variable holding this provider's key")
    .option("--json", "print a JSON result")
    .action(async (name: string, flags: ConfigAddFlags) => {
      runConfigAdd(name, flags);
    });
}
