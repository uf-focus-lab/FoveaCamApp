export type Eye = "L" | "R";
/** A mirror position or angle pair component, per axis. */
export type Pos = { x: number; y: number };
/** A target's eye assignment: one eye, or both. */
export type Eyes = Eye | "stereo";

export const EYES: readonly Eye[] = Object.freeze(["L", "R"]);

export function eyesOf(eyes: Eyes): readonly Eye[] {
  return eyes === "stereo" ? EYES : [eyes];
}

export function uses(eyes: Eyes, eye: Eye): boolean {
  return eyes === "stereo" || eyes === eye;
}

export function otherEye(eye: Eye): Eye {
  return eye === "L" ? "R" : "L";
}
