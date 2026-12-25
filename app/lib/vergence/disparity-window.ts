// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.

/** Independent gaze angles allow either sign of disparity. */
export const SIGNED_DISPARITY_WINDOW = { numDisparities: 512, minDisparity: -256 };
/** The colors of a disparity view, fixed to the matcher's window: a scale per frame
 *  would follow the marker of unmatched pixels, one below the window. */
export const DISPARITY_RANGE = {
  min: SIGNED_DISPARITY_WINDOW.minDisparity,
  max: SIGNED_DISPARITY_WINDOW.minDisparity + SIGNED_DISPARITY_WINDOW.numDisparities - 1,
};
