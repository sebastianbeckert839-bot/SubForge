/**
 * Small per-sample effect kernels: bitcrusher, distortion, chorus.
 * All operate on channel copies so the source stays untouched.
 */

import {
  copyChannels,
  dbToGain,
  type Channels,
} from "./dsp";

/* ------------------------------------------------------------------ */
/* Bitcrusher — lo-fi sample-rate + bit-depth reduction                */
/* ------------------------------------------------------------------ */

export interface CrushOptions {
  /** 4..16 — quantization levels */
  bits: number;
  /** 1..32 — hold every Nth sample (sample-rate reduction) */
  divisor: number;
  /** 0..1 dry/wet */
  mix: number;
}

export function crushChannels(chs: Channels, opts: CrushOptions): Channels {
  const out = copyChannels(chs);
  const q = Math.pow(2, opts.bits - 1);
  const mix = opts.mix;
  const step = Math.max(1, Math.round(opts.divisor));
  for (let c = 0; c < out.length; c++) {
    const src = chs[c];
    const dst = out[c];
    const n = dst.length;
    for (let i = 0; i < n; i++) {
      // zero-order hold on the ORIGINAL samples (dst is being rewritten)
      const held = src[Math.floor(i / step) * step];
      let wet = Math.round(held * q) / q;
      if (wet > 1) wet = 1;
      else if (wet < -1) wet = -1;
      dst[i] = held * (1 - mix) + wet * mix;
    }
  }
  return out;
}

/* ------------------------------------------------------------------ */
/* Distortion — waveshaping with post tone control                     */
/* ------------------------------------------------------------------ */

export type DriveCharacter = "soft" | "hard" | "fold";

export interface DriveOptions {
  /** 0..36 dB pre-gain into the shaper */
  driveDb: number;
  character: DriveCharacter;
  /** one-pole lowpass cutoff on the wet path, Hz */
  toneHz: number;
  /** 0..1 dry/wet */
  mix: number;
}

export function driveChannels(
  chs: Channels,
  fs: number,
  opts: DriveOptions
): Channels {
  const out = copyChannels(chs);
  const g = dbToGain(opts.driveDb);
  const mix = opts.mix;
  const a = 1 - Math.exp((-2 * Math.PI * opts.toneHz) / fs);
  const shape = (x: number): number => {
    const v = x * g;
    if (opts.character === "soft") return Math.tanh(v);
    if (opts.character === "hard") return v < -1 ? -1 : v > 1 ? 1 : v;
    // foldback — reflects past ±1 back inward, the "mangled" sound
    return 1 - Math.abs((Math.abs(v) % 2) - 1);
  };
  for (let c = 0; c < out.length; c++) {
    const dst = out[c];
    let lp = 0;
    for (let i = 0; i < dst.length; i++) {
      const y = shape(dst[i]);
      lp += a * (y - lp);
      dst[i] = dst[i] * (1 - mix) + lp * mix;
    }
  }
  return out;
}

/* ------------------------------------------------------------------ */
/* Chorus — modulated delay, mono inputs get stereoized                */
/* ------------------------------------------------------------------ */

export interface ChorusOptions {
  /** LFO rate, Hz */
  rateHz: number;
  /** LFO depth in ms */
  depthMs: number;
  /** base delay in ms */
  delayMs: number;
  /** 0..1 — LFO phase offset between left and right */
  spread: number;
  /** 0..1 dry/wet */
  mix: number;
}

export function chorusChannels(
  chs: Channels,
  fs: number,
  opts: ChorusOptions
): Channels {
  const inStereo = chs.length >= 2;
  // mono input → stereo output so the width effect has room to work
  const out: Channels = inStereo
    ? copyChannels(chs)
    : [chs[0].slice(), chs[0].slice()];

  const base = (opts.delayMs / 1000) * fs;
  const depth = (opts.depthMs / 1000) * fs;
  const w = 2 * Math.PI * opts.rateHz;
  const phaseOffset = opts.spread * Math.PI;
  const mix = opts.mix;

  for (let c = 0; c < out.length; c++) {
    const src = chs[Math.min(c, chs.length - 1)];
    const dst = out[c];
    const n = dst.length;
    const phase = c * phaseOffset;
    for (let i = 0; i < n; i++) {
      const d = base + Math.sin((i / fs) * w + phase) * depth;
      const di = i - d;
      let wet = 0;
      if (di >= 0) {
        const i0 = Math.floor(di);
        const fr = di - i0;
        const s0 = i0 < n ? src[i0] : 0;
        const s1 = i0 + 1 < n ? src[i0 + 1] : 0;
        wet = s0 + (s1 - s0) * fr;
      }
      dst[i] = src[i] * (1 - mix) + wet * mix;
    }
  }
  return out;
}
