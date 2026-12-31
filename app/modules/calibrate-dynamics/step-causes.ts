// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
// Why a step failed, in the words its picture uses: the pictures label their tiles with these,
// and the message line names the cause of a failed step with the same text.
import { ROLE } from "@lib/camera-config";
import type { AimPicture, AimRejection, AimSearch, AimSituation, AxesPicture, AxesVerdict, PatternPicture, VerifyPicture,
  VerifyVerdict } from "./procedure";
import { patternReason } from "./pattern-readouts";
import type { LiveEye } from "./study";

export const AIM_REJECTION: Record<AimRejection, string> = {
  none: "No LED", dim: "Dim", saturated: "Saturated", multiple: "Several spots", edge: "At edge", busy: "Scene flickers",
};
export const AIM_SEARCH: Record<Exclude<AimSearch, "searching" | "aimed">, string> = {
  "not-found": "LED not found inside the aim limit", "outside-limit": "LED beyond the aim limit",
};
export const AIM_SITUATION: Record<AimSituation, string> = { "several-leds": "Several LEDs", "not-flashing": "LED not flashing" };
export const AXES_VERDICT: Record<AxesVerdict, string> = {
  ok: "", missing: "Step not seen", direction: "Unexpected direction", skew: "Axes not orthogonal", outside: "Drive leaves the frame",
};
export const VERIFY_VERDICT: Record<VerifyVerdict, string> = { ok: "", spread: "Rings differ", missing: "Ring missing", refused: "Drive refused" };

/** One cause per eye, or one for all when they agree. */
function perEye(eyes: readonly LiveEye[], reason: (eye: LiveEye) => string) {
  const found = eyes.map(eye => [eye, reason(eye)] as const).filter(([, text]) => text);
  if (!found.length) return "";
  if (found.length === eyes.length && found.every(([, text]) => text === found[0][1])) return found[0][1];
  return found.map(([eye, text]) => `${eye} ${text}`).join(" · ");
}

/** Volts a need reads in, rounded up: a need is never shown below what it is. */
export const needVolts = (v: number) => (Math.ceil(Math.round(v * 1e6) / 1e5) / 10).toFixed(1);
/** An eye's need for its aim pose as read everywhere: one value once the LED's distance is known; past the
 *  limit only the least need ("≥"), else the span over the searched distances. */
export const needText = ({ lo, hi }: { lo: number; hi: number }, limitV: number) =>
  lo === hi ? needVolts(lo) : hi > limitV ? `≥${needVolts(lo)}` : `${needVolts(lo)}–${needVolts(hi)}`;

export function aimCause(picture: AimPicture | null, eyes: readonly LiveEye[]) {
  if (!picture) return "";
  if (picture.situation) return AIM_SITUATION[picture.situation];
  if (picture.search === "not-found" || picture.search === "outside-limit") {
    const over = eyes.filter(eye => picture.unaimed?.includes(eye) && (picture.needs?.[eye]?.hi ?? 0) > picture.limitV)
      .map(eye => `${eye} needs ${needText(picture.needs![eye]!, picture.limitV)} V`);
    return [AIM_SEARCH[picture.search], ...over].join(" · ") + (over.length ? ` · limit ±${picture.limitV} V` : "");
  }
  const wide = picture.views.C;
  if (wide?.rejection) return `${ROLE.C} · ` + AIM_REJECTION[wide.rejection];
  return perEye(eyes, eye => {
    const rejection = picture.views[eye]?.rejection;
    return rejection ? AIM_REJECTION[rejection] : "";
  }) || (wide && !wide.spot ? `${ROLE.C} · no LED` : "");
}

export const patternCause = (picture: PatternPicture | null, eyes: readonly LiveEye[]) =>
  perEye(eyes, eye => patternReason(picture?.eyes[eye]));
export const axesCause = (picture: AxesPicture | null, eyes: readonly LiveEye[]) =>
  perEye(eyes, eye => AXES_VERDICT[picture?.eyes[eye]?.verdict ?? "ok"]);
export const verifyCause = (picture: VerifyPicture | null, eyes: readonly LiveEye[]) =>
  perEye(eyes, eye => VERIFY_VERDICT[picture?.eyes[eye]?.verdict ?? "ok"]);
