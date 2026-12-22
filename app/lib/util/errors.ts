// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.

/** An error's message, or the thrown value as text. */
export function errorMessage(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

/** The first line of an error's message. */
export function errorLine(e: unknown): string {
  return errorMessage(e).split("\n", 1)[0]!;
}
