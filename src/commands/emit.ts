/**
 * Where results and notes go. stdout carries results only, which is what keeps `--json`
 * parseable; notes and warnings go to stderr.
 */

import type { RenderedOutput } from "../output.js";

/** Writes each non-empty stream of a rendered result, adding the trailing newline. */
export function emit(rendered: RenderedOutput): void {
  if (rendered.stdout !== "") process.stdout.write(`${rendered.stdout}\n`);
  if (rendered.stderr !== "") process.stderr.write(`${rendered.stderr}\n`);
}

export function writeLine(text: string): void {
  process.stdout.write(`${text}\n`);
}

/** Notes and warnings: stdout carries results only. */
export function writeErrLine(text: string): void {
  process.stderr.write(`${text}\n`);
}
