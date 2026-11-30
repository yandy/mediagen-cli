/**
 * Flag parsing and option collectors shared by more than one command: the three shapes of
 * `--flag <value>` that must fail as a usage error rather than as a throw, and the
 * collector that turns a repeated `--image` into a list.
 */

import { UsageError } from "../errors.js";

export function parseBool(value: string | undefined, flag: string): boolean | undefined {
  if (value === undefined) return undefined;
  const normalized = value.trim().toLowerCase();
  if (normalized === "true") return true;
  if (normalized === "false") return false;
  throw new UsageError(`invalid ${flag} ${JSON.stringify(value)}: expected true or false`);
}

/**
 * Only plain decimal integers. `Number()` alone would accept `1e2`, `0x10` and
 * `1.0`, so `--n 1e2` would slip through as 100 images.
 */
const INTEGER_PATTERN = /^[+-]?\d+$/;

export function parseInteger(value: string | undefined, flag: string): number | undefined {
  if (value === undefined) return undefined;
  const trimmed = value.trim();
  if (!INTEGER_PATTERN.test(trimmed)) {
    throw new UsageError(`invalid ${flag} ${JSON.stringify(value)}: expected an integer`);
  }
  return Number(trimmed);
}

export function parseChoice<T extends string>(
  value: string | undefined,
  allowed: readonly T[],
  flag: string,
): T | undefined {
  if (value === undefined) return undefined;
  const normalized = value.trim().toLowerCase();
  const match = allowed.find((entry) => entry === normalized);
  if (match === undefined) {
    throw new UsageError(
      `invalid ${flag} ${JSON.stringify(value)}: expected one of ${allowed.join(", ")}`,
    );
  }
  return match;
}

export function collectImage(value: string, previous: string[] | undefined): string[] {
  return previous === undefined ? [value] : [...previous, value];
}
