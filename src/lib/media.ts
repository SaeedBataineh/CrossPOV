/** Whether CrossPOV's own player can play H.265 on this PC (needs the
 * graphics card's decoder, and on some PCs Windows' HEVC extension). */
export const h265Plays = (() => {
  try {
    return document.createElement("video").canPlayType('video/mp4; codecs="hvc1.1.6.L153.B0"') !== "";
  } catch {
    return false;
  }
})();
