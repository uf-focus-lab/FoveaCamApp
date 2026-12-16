import { MARKER_PATTERNS } from '@lib/marker-patterns.generated';

// Playground only needs the dictionary lookup from the native detector.
export class MarkerDetector {
  constructor(dictionary) {
    this.dictionary = dictionary;
  }

  pattern(id) {
    const grid = MARKER_PATTERNS[this.dictionary][id];
    return Object.assign([...grid], { width: grid[0].length, height: grid.length });
  }
}
