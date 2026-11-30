/**
 * `config show` and `config path`: the resolved configuration, and where it lives.
 */

import fs from "node:fs";
import { parse as parseToml, type TomlTable } from "smol-toml";
import type { Command } from "commander";
import { adapterPath } from "../api/index.js";
import { authPath, maskKey, resolveApiKey } from "../auth.js";
import {
  configPath,
  loadConfig,
  DEFAULT_TIMEOUT_SECONDS,
  KNOWN_TASKS,
  vendorPathIssue,
  type ProviderEntry,
} from "../config.js";
import { UsageError } from "../errors.js";

import { normalizeHttpBaseUrl } from "../util.js";
import { describeKeySource, missingKeyHint, type KeyStatus } from "./auth.js";
import { registerConfigAdd } from "./config-add.js";
import { writeLine } from "./emit.js";

/** Where a configuration value came from, for `config show`. */
type ValueSource = "config.toml" | "default";

interface ConfiguredValue {
  value: string;
  source: ValueSource;
  /** Extra context rendered beside the value, e.g. a deprecated-alias notice. */
  note?: string;
}

interface TaskView {
  task: string;
  /** The protocol this task resolved to, with the provider default as fallback. */
  api_type?: ConfiguredValue;
  default?: ConfiguredValue;
  models?: string[];
  timeout_seconds?: number;
  path?: ConfiguredValue;
  /** True when the value is the task's built-in default, not a configured one. */
  timeout_seconds_default?: boolean;
  /** Set when the endpoint cannot be computed, naming which half is missing. */
  endpoint_note?: string;
  /** base_url + the adapter path: the URL a request for this task would hit. */
  endpoint?: string;
}

interface ProviderView {
  name: string;
  api_type?: ConfiguredValue;
  base_url?: ConfiguredValue;
  tasks?: TaskView[];
  api_key_env?: ConfiguredValue;
  api_key: KeyStatus;
  missing?: string[];
}

function runConfigPath(flags: { json?: boolean }): void {
  if (flags.json === true) {
    writeLine(JSON.stringify({ config_path: configPath(), auth_path: authPath() }));
    return;
  }
  writeLine(configPath());
}

function runConfigShow(flags: { json?: boolean }): void {
  const config = loadConfig();
  const file = configPath();
  const exists = fs.existsSync(file);
  // loadConfig() above already validated the file, so this parse cannot fail.
  const declared: TomlTable = exists ? parseToml(fs.readFileSync(file, "utf8")) : {};

  const defaultProvider = configuredValue(config.default_provider, declared.default_provider);
  const outputDir = configuredValue(config.output_dir, declared.output_dir);
  const views = Object.entries(config.providers).map(([name, entry]) => ({
    name,
    apiKeyEnv: entry.api_key_env,
    view: buildProviderView(name, entry),
  }));

  if (flags.json === true) {
    writeLine(
      JSON.stringify({
        config_file: { path: file, exists },
        default_provider: defaultProvider,
        output_dir: outputDir,
        providers: views.map(({ view }) => view),
      }),
    );
    return;
  }

  const lines = [
    `config file: ${file} (loaded)`,
    `default_provider: ${
      defaultProvider.value === "" ? `(not set) (${defaultProvider.source})` : show(defaultProvider)
    }`,
    `output_dir: ${outputDir.value} (${
      outputDir.source === "default" ? "default: current directory" : outputDir.source
    })`,
    "",
    "providers:",
  ];

  if (views.length === 0) {
    lines.push(
      '  (none; run "mediagen config add <name> --api-type <openai|dashscope|ark|minimax> --base-url <origin> --model <id>")',
    );
  }

  for (const { name, apiKeyEnv, view } of views) {
    lines.push(
      `  ${view.name} (dialect ${
        view.api_type?.value ??
        (view.tasks?.some((task) => task.api_type !== undefined) === true ? "per task" : "unknown")
      })`,
    );
    for (const field of ["api_type", "base_url", "api_key_env"] as const) {
      const value = view[field];
      if (value !== undefined) lines.push(`    ${field}: ${show(value)}${noteSuffix(value)}`);
    }
    if (view.missing !== undefined && view.missing.length > 0) {
      lines.push(`    missing: ${view.missing.join(", ")} (required in ${file})`);
    }
    lines.push(
      view.api_key.configured && view.api_key.source !== "none"
        ? `    api_key: ${view.api_key.masked_key} (${describeKeySource(apiKeyEnv, view.api_key.source)})`
        : `    api_key: not set (${missingKeyHint(name, apiKeyEnv)})`,
    );

    for (const taskView of view.tasks ?? []) {
      lines.push(`    ${taskView.task}:`);
      if (taskView.api_type !== undefined) {
        lines.push(`      api_type: ${show(taskView.api_type)}${noteSuffix(taskView.api_type)}`);
      }
      if (taskView.default !== undefined) lines.push(`      default: ${show(taskView.default)}`);
      if (taskView.models !== undefined) {
        lines.push(`      models: ${taskView.models.join(", ")}`);
      }
      if (taskView.path !== undefined) {
        lines.push(`      path: ${show(taskView.path)}`);
      }
      if (taskView.timeout_seconds !== undefined) {
        lines.push(
          `      timeout_seconds: ${taskView.timeout_seconds}` +
            (taskView.timeout_seconds_default === true ? " (default)" : ""),
        );
      }
      // A task with no adapter has no endpoint to show: the path belongs to the
      // adapter, and inventing one here would be a second source of truth.
      // Naming the missing half matters: a dialect note on a task that has
      // one, but a placeholder host, sends the user looking for the wrong fix.
      if (taskView.endpoint !== undefined) {
        lines.push(`      endpoint: ${taskView.endpoint} (computed)`);
      } else {
        // Keeps the `endpoint:` prefix so a reader can grep for the one line that
        // says whether a URL exists at all.
        lines.push(`      endpoint: (${taskView.endpoint_note ?? "no endpoint"})`);
      }
    }
  }

  writeLine(lines.join("\n"));
}

function show(value: ConfiguredValue): string {
  return `${value.value} (${value.source})`;
}

/** The trailing half of a configured value's note, or nothing. */
function noteSuffix(value: ConfiguredValue): string {
  return value.note === undefined ? "" : `; ${value.note}`;
}

/** A top-level value came from config.toml when the file declares the key. */
function configuredValue(value: string, declared: unknown): ConfiguredValue {
  return declared === undefined ? { value, source: "default" } : { value, source: "config.toml" };
}

function buildProviderView(name: string, entry: ProviderEntry): ProviderView {
  const missing: string[] = [];
  const fields: Partial<Record<"api_type" | "base_url" | "api_key_env", ConfiguredValue>> = {};

  for (const key of ["api_type", "base_url", "api_key_env"] as const) {
    const value = entry[key];
    if (value === undefined) {
      // api_key_env is optional everywhere, and api_type may live on the task
      // tables instead; the rest are required, and missing them is exactly what
      // resolveSelection() will complain about.
      if (key === "base_url") missing.push(key);
      continue;
    }
    fields[key] = { value, source: "config.toml" };
    if (key === "api_type" && entry.api_type_alias === true) {
      fields[key] = {
        value,
        source: "config.toml",
        note: 'declared as the deprecated alias "qwen"',
      };
    }
  }

  const declaresProtocol =
    entry.api_type !== undefined ||
    KNOWN_TASKS.some((task) => entry.tasks[task]?.api_type !== undefined);
  if (!declaresProtocol) missing.push("api_type");

  const view: ProviderView = {
    name,
    ...fields,
    api_key: keyStatus(name, entry.api_key_env),
  };

  // The adapter owns the endpoint, so this is the URL a request would hit. A
  // base_url that cannot be parsed gets no endpoint line rather than a throw:
  // config show has to survive a half-written file.
  const base =
    fields.base_url === undefined ? undefined : normalizeHttpBaseUrl(fields.base_url.value);
  const tasks: TaskView[] = KNOWN_TASKS.filter((task) => entry.tasks[task] !== undefined).map(
    (task) => {
      const block = entry.tasks[task] ?? {};
      const taskView: TaskView = { task };
      // The task's own protocol wins; the provider-level value is the default it
      // falls back to, and it is shown here so `config show` answers "what will
      // this task actually speak" without the reader resolving it themselves.
      const ownDialect = block.api_type;
      const effectiveDialect = ownDialect ?? entry.api_type;
      if (ownDialect !== undefined) {
        taskView.api_type = {
          value: ownDialect,
          source: "config.toml",
          ...(block.api_type_alias === true
            ? { note: 'declared as the deprecated alias "qwen"' }
            : {}),
        };
      } else if (effectiveDialect !== undefined) {
        taskView.api_type = {
          value: effectiveDialect,
          source: "default",
          note: "provider default",
        };
      }
      if (block.default !== undefined) {
        taskView.default = { value: block.default, source: "config.toml" };
      }
      if (block.models !== undefined) taskView.models = block.models;
      // The effective budget, marked so a default is never mistaken for a
      // setting someone wrote.
      taskView.timeout_seconds = block.timeout_seconds ?? DEFAULT_TIMEOUT_SECONDS[task];
      taskView.timeout_seconds_default = block.timeout_seconds === undefined;

      if (block.path !== undefined) {
        taskView.path = { value: block.path, source: "config.toml" };
      }
      const path =
        block.path ??
        (effectiveDialect === undefined ? undefined : adapterPath(effectiveDialect, task));
      if (effectiveDialect === undefined) {
        taskView.endpoint_note = "api_type is not set";
      } else if (path === undefined) {
        // Not "yet": this dialect is not going to grow this task. Saying so is the
        // difference between "edit your config" and "wait for a release".
        taskView.endpoint_note = `the ${effectiveDialect} dialect has no ${task} task`;
      } else if (base === undefined) {
        taskView.endpoint_note = "base_url is not a URL yet";
      } else if (block.path === undefined && vendorPathIssue(base) !== undefined) {
        // Printing the doubled path here would advertise a URL the validator
        // refuses, which is the one thing a diagnostic command must not do.
        taskView.endpoint_note = "base_url carries a path; declare path = ... or use the origin";
      } else {
        taskView.endpoint = `${base}${path}`;
      }
      return taskView;
    },
  );
  if (tasks.length > 0) view.tasks = tasks;
  // A provider with no task table cannot serve anything, and `config show` is
  // where that has to be visible: resolution only says it once you try to use it.
  if (viewsTaskCount(entry) === 0) missing.push("image or video task table");
  if (missing.length > 0) view.missing = missing;
  return view;
}

function viewsTaskCount(entry: ProviderEntry): number {
  return KNOWN_TASKS.filter((task) => entry.tasks[task] !== undefined).length;
}

function keyStatus(name: string, apiKeyEnv: string | undefined): KeyStatus {
  const resolved = resolveApiKey({ name, api_key_env: apiKeyEnv }, undefined, process.env);
  if (resolved === null) return { configured: false, source: "none" };
  return { configured: true, source: resolved.source, masked_key: maskKey(resolved.key) };
}

/**
 * A provider's base_url is an origin: the version segment belongs to the
 * adapter's path. Rejecting a leftover prefix here keeps `config add` from
 * writing a file that every later command would refuse to use.
 */
export function originBaseUrl(value: string): string {
  const normalized = normalizeBaseUrl(value);
  const issue = vendorPathIssue(normalized);
  if (issue !== undefined) {
    throw new UsageError(
      `invalid --base-url ${JSON.stringify(value)}: it points at the sub-path "${issue.prefix}", ` +
        `and the dialect appends its own path; set base_url to the origin, e.g. "${issue.origin}", ` +
        `or declare path = "<path from there>" on the task table by hand`,
    );
  }
  return normalized;
}

function normalizeBaseUrl(value: string): string {
  // normalizeHttpBaseUrl() trims, so whatever passes validation is exactly what
  // gets persisted and concatenated with the dialect endpoint.
  const normalized = normalizeHttpBaseUrl(value);
  if (normalized === undefined) {
    throw new UsageError(
      `invalid --base-url ${JSON.stringify(value)}: expected an absolute http(s) URL without credentials, query or fragment`,
    );
  }
  return normalized;
}

/** Registers `config show` and `config path`, then `config add` from its own module. */
export function registerConfig(program: Command): void {
  const config = program.command("config").description("Inspect the resolved configuration");
  config
    .command("show")
    .description("Print the effective configuration with a source note for each value")
    .option("--json", "print a JSON result")
    .action(async (flags: { json?: boolean }) => {
      runConfigShow(flags);
    });
  config
    .command("path")
    .description("Print the path of config.toml")
    .option("--json", "print a JSON result")
    .action(async (flags: { json?: boolean }) => {
      runConfigPath(flags);
    });
  registerConfigAdd(config);
}
