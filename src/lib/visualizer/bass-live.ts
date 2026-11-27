/**
 * Live bass-frequency source for the video visualizer.
 *
 * The overlay needs "the exact bass frequency playing right now" — not a
 * noisy live FFT peak (bin resolution at 48 kHz / 2048 is ~23 Hz, which
 * can't even tell 29 Hz from 34 Hz), but the REAL bassline: the same
 * battle-tested `analyzeBass` the Rebasser uses, with the vocal-immunity
 * gate and octave correction. The analysis runs once per loaded file in
 * the background (WeakMap-cached), and both the live preview and the
 * video export simply look up frame = time / hop from then on.
 */

import type { Channels } from "@/lib/audio/dsp";
import { analyzeBass, type BassAnalysis } from "@/lib/audio/pitch";

/** light read-only view consumed by the renderer */
export interface BassLiveTrack {
  /** detected bass fundamental per frame (Hz; 0 = no confident bass) */
  f0: Float32Array;
  /** bass-band RMS level in dB per frame */
  envDb: Float32Array;
  /** loudest frame in dB — normalizes the level meter */
  envMaxDb: number;
  /** hop duration in seconds */
  hopSec: number;
  /** window-center offset in seconds */
  centerOffsetSec: number;
  /** frame count */
  frames: number;
}

const analysisCache = new WeakMap<Channels, Promise<BassAnalysis>>();
const trackCache = new WeakMap<Channels, BassLiveTrack>();

/** promise for the (cached) analysis of a loaded file */
export function getBassAnalysis(
  chs: Channels,
  fs: number
): Promise<BassAnalysis> {
  let p = analysisCache.get(chs);
  if (!p) {
    p = analyzeBass(chs, fs);
    analysisCache.set(chs, p);
    p.catch(() => analysisCache.delete(chs));
  }
  return p;
}

/** convert + cache the analysis into the renderer-facing track */
export function toBassLiveTrack(a: BassAnalysis): BassLiveTrack {
  let envMaxDb = -Infinity;
  for (let i = 0; i < a.envDb.length; i++) {
    if (a.envDb[i] > envMaxDb) envMaxDb = a.envDb[i];
  }
  if (!Number.isFinite(envMaxDb)) envMaxDb = 0;
  return {
    f0: a.f0,
    envDb: a.envDb,
    envMaxDb,
    hopSec: a.hopSec,
    centerOffsetSec: a.centerOffsetSec,
    frames: a.frames,
  };
}

/** convenience: resolve the cached track for a file (kicks off analysis) */
export function getBassLiveTrack(
  chs: Channels,
  fs: number
): Promise<BassLiveTrack> {
  const cached = trackCache.get(chs);
  if (cached) return Promise.resolve(cached);
  return getBassAnalysis(chs, fs).then((a) => {
    const track = toBassLiveTrack(a);
    trackCache.set(chs, track);
    return track;
  });
}
