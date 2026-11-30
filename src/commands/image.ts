/**
 * `image generate` and `image edit`: one command body behind two names, because `--image`
 * is the only difference between generating and editing.
 */

import type { Command } from "commander";
import { runGenerate, type GenerateOptions } from "../generate.js";
import { renderHuman, renderJson } from "../output.js";
import { emit, writeLine } from "./emit.js";
import { collectImage, parseBool, parseChoice, parseInteger } from "./flags.js";

interface ImageFlags {
  provider?: string;
  model?: string;
  image?: string[];
  size?: string;
  n?: string;
  seed?: string;
  watermark?: string;
  negativePrompt?: string;
  promptExtend?: string;
  promptExtendMode?: string;
  enableThinking?: string;
  outputFormat?: string;
  optimizePrompt?: string;
  layerDecomposition?: string;
  background?: string;
  outDir?: string;
  json?: boolean;
  apiKey?: string;
  baseUrl?: string;
}

/** Shared body of the `image generate` / `image edit` help; examples match the command. */
function imageHelpText(command: "generate" | "edit"): string {
  const intro =
    command === "edit"
      ? 'Edit images: identical to "mediagen image generate" except that at least one --image is required.'
      : "Generate an image from a prompt. Add --image to switch to image-to-image editing.";

  const examples =
    command === "edit"
      ? `  # edit a local file (local paths are read and sent as base64 data URLs)
  mediagen image edit "make the sky sunset orange, keep the composition" --image ./photo.jpg --provider aliyun

  # combine several references
  mediagen image edit "put the character from the first image into the scene from the second" --image ./character.png --image ./scene.jpg --provider aliyun

  # ark layer decomposition: one paid request, several files back (base + layers)
  mediagen image edit "separate the sticker from its background" --image ./sticker.png --provider volcengine --layer-decomposition true --json

  # a third-party proxy declared as [providers.my-proxy] in config.toml
  mediagen image edit "remove the timestamp" --image ./shot.png --provider my-proxy --out-dir ./out`
      : `  # text to image
  mediagen image generate "a red fox in fresh snow, soft morning light" --provider aliyun --size 1024x1024 --out-dir ./out

  # image to image; "mediagen image edit" is the same command with --image required
  mediagen image generate "make the sky sunset orange, keep the composition" --image ./photo.jpg --provider aliyun

  # several references at once
  mediagen image generate "the character from the first image wearing the jacket from the second" --image ./character.png --image ./jacket.png --provider aliyun

  # four ark variants as JSON, for an agent to parse
  mediagen image generate "minimalist logo for a coffee roastery" --provider volcengine --model doubao-seedream-5-0-pro --n 4 --seed 42 --json

  # a third-party proxy declared as [providers.my-proxy] in config.toml
  mediagen image generate "product photo on a white background" --provider my-proxy --out-dir ./shots

  # a one-off test against a proxy, without touching config.toml
  mediagen image generate "colour test card" --provider aliyun --base-url https://proxy.example.com --api-key sk-...`;

  return `
${intro}

Models (--provider picks the account, --model the exact id; config.toml decides what is allowed):
  qwen-image-3.0              aliyun      best text rendering (CJK + Latin) and image editing
  doubao-seedream-5-0-flash   volcengine  fastest; use it for drafts and iteration
  doubao-seedream-5-0-pro     volcengine  highest quality; slower and more expensive
  A model must be listed in models = [...] under [providers.<name>.image]; the provider
  names above are what the first run writes into config.toml, and a second model of the
  same vendor is one more entry there, not another provider.

Protocols (api_type, declared per task in config.toml):
  openai     the OpenAI-compatible wire format; "qwen" still works as an alias
  dashscope  Alibaba's native form: input.messages + parameters, output.choices[].image
  ark        Volcengine's own API (image + video)

Sizes (--size, passed through to the vendor; omit it for the vendor default):
  tiers    1K | 1.5K | 2K | 3K | 4K     ark and openai take these (ark defaults to 2K)
  pixels   WxH with a lowercase x, e.g. 2048x2048, 1536x2048, 1024x1024
  auto     openai only; omitting --size lets the model choose from the prompt
  dashscope takes pixels only; it sends 宽*高 and rejects tiers and auto.

Images and count:
  --image <path-or-url>  repeatable; a local file becomes a data:<mime>;base64 URL
  --n <count>            1-6 images. ark fans out into one paid request per image
                         (seeds seed, seed+1, ...); openai and dashscope send a single request.

Output:
  Files are written to --out-dir (default: config output_dir, else the current
  directory) as <provider>-<model>-<yyyyMMdd-HHmmss>-<index>.<ext>. Human mode prints
  one absolute path per line on stdout and warnings on stderr; --json prints a single
  object with ok, partial, files[], errors[], usage and request_id. Partial success
  exits 0 and lists each failure: the images on disk were already paid for, so do not
  retry the whole request.

Protocol-specific flags:
  openai only  --prompt-extend-mode --enable-thinking
  openai and dashscope  --negative-prompt --prompt-extend
  ark only  --output-format --optimize-prompt --layer-decomposition --background
  A flag the selected dialect does not accept fails before any paid request is sent.
  Boolean flags take an explicit value: --watermark false, not --no-watermark.

Examples:
${examples}`;
}

const IMAGE_OPTION_HELP = {
  provider: "provider name declared in config.toml (default: config default_provider)",
  model: "model id, must be listed in the task's models (default: the task's default)",
  image: "reference image, repeatable; local files are sent as data URLs",
  size: "1K|1.5K|2K|3K|4K, WxH pixels, or auto (openai only; dashscope takes pixels)",
  n: "how many images, 1-6 (ark sends one paid request per image)",
  seed: "random seed; ark fan-out uses seed, seed+1, ...",
  watermark: "true|false (default: the vendor default, false on openai and dashscope)",
  negativePrompt: "openai and dashscope: what the image must not contain",
  promptExtend: "openai and dashscope: true|false prompt rewriting",
  promptExtendMode: "openai only: agent mode is text-to-image only",
  enableThinking: "openai only: true|false",
  outputFormat: "ark only (default: the vendor default, jpeg)",
  optimizePrompt: "ark only; flash models accept standard only",
  layerDecomposition: "ark only: true|false, needs --image, returns several files",
  background: "ark only: transparent needs one input with an alpha channel",
  outDir: "where to write files (default: config output_dir, else cwd)",
  json: "print one JSON object instead of file paths",
  apiKey: "one-off API key; overrides env and auth.json",
  baseUrl:
    "one-off provider origin, e.g. https://ark.cn-beijing.volces.com (a proxy prefix is allowed)",
} as const;

/** Adds the flags shared by `image generate` and `image edit`. */
function addImageOptions(command: Command): Command {
  return command
    .option("--provider <name>", IMAGE_OPTION_HELP.provider)
    .option("--model <id>", IMAGE_OPTION_HELP.model)
    .option("--image <path-or-url>", IMAGE_OPTION_HELP.image, collectImage)
    .option("--size <size>", IMAGE_OPTION_HELP.size)
    .option("--n <count>", IMAGE_OPTION_HELP.n)
    .option("--seed <seed>", IMAGE_OPTION_HELP.seed)
    .option("--watermark <bool>", IMAGE_OPTION_HELP.watermark)
    .option("--negative-prompt <text>", IMAGE_OPTION_HELP.negativePrompt)
    .option("--prompt-extend <bool>", IMAGE_OPTION_HELP.promptExtend)
    .option("--prompt-extend-mode <direct|agent>", IMAGE_OPTION_HELP.promptExtendMode)
    .option("--enable-thinking <bool>", IMAGE_OPTION_HELP.enableThinking)
    .option("--output-format <png|jpeg>", IMAGE_OPTION_HELP.outputFormat)
    .option("--optimize-prompt <standard|fast>", IMAGE_OPTION_HELP.optimizePrompt)
    .option("--layer-decomposition <bool>", IMAGE_OPTION_HELP.layerDecomposition)
    .option("--background <transparent|opaque>", IMAGE_OPTION_HELP.background)
    .option("--out-dir <dir>", IMAGE_OPTION_HELP.outDir)
    .option("--json", IMAGE_OPTION_HELP.json)
    .option("--api-key <key>", IMAGE_OPTION_HELP.apiKey)
    .option("--base-url <url>", IMAGE_OPTION_HELP.baseUrl);
}

async function runImage(prompt: string, flags: ImageFlags, edit: boolean): Promise<void> {
  const options = toGenerateOptions(flags, edit);
  const result = await runGenerate(prompt, options);

  if (flags.json === true) {
    writeLine(renderJson(result.saved, result.response));
    return;
  }
  emit(renderHuman(result.saved, result.response));
}

/** Converts the raw flag strings into `GenerateOptions`, so every failure is a UsageError. */
function toGenerateOptions(flags: ImageFlags, edit: boolean): GenerateOptions {
  return {
    provider: flags.provider,
    model: flags.model,
    images: flags.image ?? [],
    size: flags.size,
    n: parseInteger(flags.n, "--n"),
    seed: parseInteger(flags.seed, "--seed"),
    watermark: parseBool(flags.watermark, "--watermark"),
    negativePrompt: flags.negativePrompt,
    promptExtend: parseBool(flags.promptExtend, "--prompt-extend"),
    promptExtendMode: parseChoice(
      flags.promptExtendMode,
      ["direct", "agent"],
      "--prompt-extend-mode",
    ),
    enableThinking: parseBool(flags.enableThinking, "--enable-thinking"),
    outputFormat: parseChoice(flags.outputFormat, ["png", "jpeg"], "--output-format"),
    optimizePrompt: parseChoice(flags.optimizePrompt, ["standard", "fast"], "--optimize-prompt"),
    layerDecomposition: parseBool(flags.layerDecomposition, "--layer-decomposition"),
    background: parseChoice(flags.background, ["transparent", "opaque"], "--background"),
    outDir: flags.outDir,
    apiKey: flags.apiKey,
    baseUrl: flags.baseUrl,
    edit,
  };
}

/** Registers `image generate` and `image edit`. */
export function registerImage(program: Command): void {
  const image = program.command("image").description("Generate and edit images");

  const generate = image
    .command("generate")
    .description("Generate an image from a prompt; add --image to edit")
    .argument("<prompt>", "what to draw; quote it and describe the subject, style and text");
  addImageOptions(generate).addHelpText("after", imageHelpText("generate"));
  generate.action(async (prompt: string, flags: ImageFlags) => {
    await runImage(prompt, flags, false);
  });

  const edit = image
    .command("edit")
    .description("Edit images: like generate, but --image is required")
    .argument("<prompt>", "the edit to perform; quote it and name what must stay unchanged");
  addImageOptions(edit).addHelpText("after", imageHelpText("edit"));
  edit.action(async (prompt: string, flags: ImageFlags) => {
    await runImage(prompt, flags, true);
  });
}
