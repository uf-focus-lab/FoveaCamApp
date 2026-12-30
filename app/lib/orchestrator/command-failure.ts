// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
const failures = new WeakSet<Error>();

/** Marks what a rejected command rejects with; the session client does, and reports it. */
export const markCommandFailure = (error: unknown): void => { if (error instanceof Error) failures.add(error); };
export const isCommandFailure = (error: Error): boolean => failures.has(error);
