// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
const two = (value: number) => String(value).padStart(2, "0");

/** How long a recording runs, minutes and seconds, from an hour on hours and minutes: five characters up to ten hours. */
export function elapsedText(ms: number): string {
  const seconds = Math.max(0, Math.floor(ms / 1000)), minutes = Math.floor(seconds / 60);
  return minutes < 60 ? `${two(minutes)}:${two(seconds % 60)}` : `${Math.floor(minutes / 60)}h${two(minutes % 60)}m`;
}
