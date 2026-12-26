// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
// Whether the serial port falls behind what is written to it.

/** More than this waiting at one look is behind: about what the port takes in one write. */
export const BACKLOG_BYTES = 4096;

/** Looked at once a second: true while more waits than BACKLOG_BYTES, or it grew at two looks running. */
export function backlogWatch(): (queued: number | null) => boolean {
  let last = 0, grew = 0;
  return (queued) => {
    grew = queued !== null && queued > last ? grew + 1 : 0;
    last = queued ?? 0;
    return last > BACKLOG_BYTES || grew >= 2;
  };
}
