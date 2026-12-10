/**
 * The Rebasser — flagship processor.
 *
 * Pipeline:
 *  1. Analyze the track's bassline (pitch track + envelope, see pitch.ts).
 *     The analysis is cached per file so live-preview re-runs are fast.
 *  2. Transcribe the bassline to semitone notes and transpose the WHOLE
 *     line by one global semitone count so its median centers on the
 *     user's target band. A global transposition preserves every
 *     interval exactly — the sub plays the same melody, note for note,
 *     just deeper. When the melody is WIDER than the band (a 29–34 Hz
 *     band spans only ~2.8 semitones), steady mode compresses the
 *     contour into the band so every note still moves inside it — the
 *     old octave-only fold mapped whole lines onto the band floor (the
 *     "sub sits on one pitch all song" bug). Every note is followed
 *     (floor-clamped so nothing sinks below the band) — one raw, loud
 *     sub, pure sine.
 *     Frame data is applied at the CENTER of each analysis window (see
 *     BassAnalysis.centerOffsetSec) plus a note-confirmation delay
 *     (~1.5 hops): a straddling window can lock onto a new note's attack
 *     up to ~100 ms before the note truly starts, which made the sub
 *     switch pitches before the original bass changed. The delay keeps
 *     the sub on the old note until the new one is actually there.
 *  3. Remove the original low end with a steep high-pass (cached per
 *     cutoff/slope). "Auto" clears the entire detected bassline, not just
 *     the sub band, so the track never plays two bass lines at once.
 *  4. Synthesize the new sub: a pure sine with constant per-note
 *     frequency, a short portamento glide between notes, and a
 *     per-sample attack/release envelope scaled to the sub period. A
 *     line-level anti-collision
 *     guard never leaves the sub's core in unison with original notes
 *     that survive the removal filter — two sines at the same pitch
 *     drift in and out of phase, the classic "two basses wobbling"
 *     artefact. The guard shifts the WHOLE line one octave when needed
 *     (a single consistent move — the old per-note guard made
 *     individual notes leap octaves and the sub audibly bounced).
 *     "Survives" is measured slope-aware: an N dB/oct high-pass leaves
 *     a note below its corner only N·log2(corner/f) dB down, so notes
 *     several semitones below the cutoff still count as audible when
 *     the slope is gentle (or the note is close to the corner).
 *  5. Mix with a sidechain duck — while the sub sounds, the original's
 *     low band dips a few dB so the two layers never fight — then limit
 *     with a slow-release limiter whose release is far longer than a sub
 *     cycle, so it never wobbles the low end.
 */

import {
  applyBiquadInPlace,
  copyChannels,
  dbToGain,
  designBiquad,
  filterChannels,
  gainToDb,
  limitChannels,
  mixdown,
  truePeak,
  type Channels,
  type LimiterStats,
  type ProgressFn,
} from "./dsp";
import { analyzeBass, type BassAnalysis } from "./pitch";

export type RebassFollow = "slow" | "natural" | "fast";
/**
 * "steady" (default): short upper-register excursions are absorbed and
 * notes that would map above the band fold back down into it — the sub
 * stays locked in the pocket instead of swinging up and down with every
 * upper-bass move. "raw": every note is followed exactly, floor-clamped
 * only.
 */
export type RebassStability = "raw" | "steady";

export interface RebassOptions {
  /** target band, e.g. 29–34 Hz */
  rangeLow: number;
  rangeHigh: number;
  /**
   * High-pass the original below this frequency first (removes the
   * current bass). "auto" resolves inside processRebass to a cutoff that
   * clears the entire detected bassline — at least the top of the target
   * band — so the original line and the new sub never play at once.
   */
  removeBelowHz: number | "auto";
  /** high-pass steepness in dB/oct */
  removeSlope: 12 | 24 | 36 | 48;
  /** sub level relative to the original bass level, dB */
  subLevelDb: number;
  follow: RebassFollow;
  /** swing suppression + band lock (see RebassStability) */
  stability: RebassStability;
  /**
   * Beat punch: transient boost in dB applied on detected drum/bass
   * onsets so the beat cuts through the sub instead of being buried
   * under it (0 = off). Detected on the ORIGINAL mix — the output's low
   * band is ducked, which would weaken every onset before we could see
   * it.
   */
  beatPunchDb: number;
}

export interface RebassInfo {
  analysis: BassAnalysis;
  /** resolved removal cutoff in Hz (what "auto" became) */
  cutoffHz: number;
  /** actual sub frequency span produced, Hz; [0, 0] when nothing mapped */
  subRangeHz: [number, number];
  /** share of samples where the sub is audible */
  subActivePct: number;
  /** semitone transposition of the dominant note (positive = down) */
  semitoneShift: number;
  /** true when the melody was contour-compressed into the band */
  compressed: boolean;
  /** sub output peak in dBFS */
  subPeakDb: number;
  limiter: LimiterStats;
  /** true when almost no bass was detected */
  lowConfidence: boolean;
  /** number of distinct bass notes mapped into the sub */
  noteCount: number;
  /** beat onsets the beat-punch boost fired on (0 when punch is off) */
  punchOnsets: number;
  /** per-frame sub frequency + level, so players can show the exact
   * frequency the synthesized sub is playing at any moment */
  subTrack: SubFrequencyTrack;
}

/**
 * The synthesized sub's frequency over time, one entry per analysis
 * frame. Consumers map playback time → frame with
 * `(t − centerOffsetSec − confirmSec) / hopSec` — the exact same mapping
 * the synthesizer applies, so a readout driven by this track is sample-
 * accurate to what is actually audible.
 */
export interface SubFrequencyTrack {
  /** mapped sub frequency per frame (Hz); the note the sub is playing */
  hz: Float32Array;
  /** sub envelope per frame, 0..1 (0 = sub silent that frame) */
  level: Float32Array;
  /** hop duration in seconds */
  hopSec: number;
  /** window-center offset in seconds */
  centerOffsetSec: number;
  /** note-confirmation delay applied by the synth, seconds */
  confirmSec: number;
}

/** glide / attack / release times per follow mode (seconds) */
const FOLLOW_TIMES: Record<
  RebassFollow,
  { glide: number; atk: number; rel: number }
> = {
  slow: { glide: 0.045, atk: 0.04, rel: 0.28 },
  natural: { glide: 0.025, atk: 0.02, rel: 0.15 },
  fast: { glide: 0.012, atk: 0.01, rel: 0.08 },
};

/**
 * sub output peak ceiling (dBFS). Kept just under the limiter ceiling
 * so the sub dominates the mix without the limiter riding every sub
 * cycle (which trembles the low end) — raw pressure, clean sine.
 */
const SUB_PEAK_CAP_DB = -1.5;

/* ------------------------------------------------------------------ */
/* Per-file cache (analysis + high-passed dry signal)                   */
/* ------------------------------------------------------------------ */

interface FileCache {
  analysis: BassAnalysis;
  envMax: number;
  gateDb: number;
  /** gated mean bass RMS (linear) of the original */
  bassRms: number;
  lowConfidence: boolean;
  /** single-slot cache for the high-passed original */
  hpKey: string | null;
  hpChannels: Channels | null;
}

const fileCache = new WeakMap<Channels, FileCache>();

async function getFileCache(
  chs: Channels,
  fs: number,
  onProgress?: ProgressFn
): Promise<FileCache> {
  let c = fileCache.get(chs);
  if (c) return c;

  const analysis = await analyzeBass(chs, fs, async (f, s) => {
    if (onProgress) await onProgress(f * 0.5, s ?? "Analyzing bass");
  });

  const frames = analysis.frames;
  let validFrames = 0;
  for (let i = 0; i < frames; i++) {
    if (analysis.f0[i] > 0 && analysis.conf[i] > 0.22) validFrames++;
  }
  const validRatio = frames > 0 ? validFrames / frames : 0;
  const lowConfidence = validFrames < 24 || validRatio < 0.02;

  let envMax = -Infinity;
  for (let i = 0; i < analysis.envDb.length; i++) {
    if (analysis.envDb[i] > envMax) envMax = analysis.envDb[i];
  }
  if (!isFinite(envMax)) envMax = 0;
  const gateDb = envMax - 32;

  let bassRmsSum = 0;
  let bassRmsCount = 0;
  for (let i = 0; i < frames; i++) {
    if (analysis.envDb[i] > gateDb) {
      bassRmsSum += Math.pow(10, (analysis.envDb[i] - envMax) / 20);
      bassRmsCount++;
    }
  }
  const bassRms = bassRmsCount > 0 ? bassRmsSum / bassRmsCount : 0.4;

  c = {
    analysis,
    envMax,
    gateDb,
    bassRms,
    lowConfidence,
    hpKey: null,
    hpChannels: null,
  };
  fileCache.set(chs, c);
  return c;
}

/* ------------------------------------------------------------------ */
/* Note transcription & octave mapping                                  */
/* ------------------------------------------------------------------ */

/** nearest semitone index (12-TET; anchor is irrelevant, A1 = 55 Hz) */
function snapToNote(f: number): number {
  return Math.round(12 * Math.log2(f / 55));
}

const noteToHz = (n: number) => 55 * Math.pow(2, n / 12);

/** Result of transcribing + mapping the bassline into the sub band. */
export interface BasslineMap {
  /** mapped sub frequency per frame (Hz); 0 where nothing is mapped yet */
  targets: Float32Array;
  /** semitone transposition of the dominant note (positive = down) */
  semitoneShift: number;
  /** true when the melody was contour-compressed to fit inside the band */
  compressed: boolean;
  /** distinct source notes mapped */
  noteCount: number;
  /** span of mapped sub frequencies over confirmed notes (Hz); [0,0] if none */
  subRange: [number, number];
}

/**
 * Deterministic global mapping. The whole bassline is transposed by ONE
 * semitone count so its weighted-median note centers on the band —
 * intervals are preserved exactly, so the sub plays the original melody
 * instead of the per-note "closest octave" zigzag (which turned a
 * 2-semitone step into a 10-semitone leap and sounded like a second,
 * unrelated bass line).
 *
 * When the melody is WIDER than the band (a 29–34 Hz window spans just
 * ~2.8 semitones — most basslines don't fit), steady mode COMPRESSES the
 * contour into the band around the median note. The previous octave-grid
 * shift + octave fold quantized whole lines onto the band floor: a
 * 41–55 Hz bassline against a 29–34 Hz band rounds to 0 octaves, folds
 * 41→20.5 Hz and 55→27.5 Hz, and every note clamps to exactly 29 Hz —
 * the "sub sits on one pitch the entire song" bug. Compression keeps
 * every note MOVING inside the band, contour-faithful. Raw mode never
 * compresses and only floor-clamps: upper notes play above the band,
 * exactly as played.
 *
 * Anti-collision: after mapping, if the dominant sub note lands in
 * (near-)unison with an original note that survives the removal
 * high-pass, the whole map is nudged by whole semitones (bounded ±3)
 * until clear — one consistent move, no per-note leaps. Two sines at
 * the same pitch but different phase drift in and out of phase — the
 * "two bass frequencies modulating" wobble. Octave-related originals
 * collapsing onto the same sub pitch is normal rebass behaviour.
 *
 * Never below the band: every mapped frequency is held at or above
 * rangeLow, so a 29–34 Hz setting never turns into a 20 Hz rumble
 * small speakers can't even reproduce.
 */
export function mapBasslineNotes(
  analysis: BassAnalysis,
  low: number,
  high: number,
  /** resolved removal cutoff in Hz — originals near/above it survive */
  cutoffHz: number,
  /** removal filter steepness in dB/oct — decides how far below the cutoff a note is still audible */
  removeSlopeDb: number,
  /** "steady" absorbs short excursions + folds upper notes into the band */
  stability: RebassStability = "steady"
): BasslineMap {
  const frames = analysis.frames;
  // sentinel for "no confident bass this frame" — must NOT collide with a
  // real note index: notes below A1 (55 Hz) have negative indices too
  const NO_NOTE = -1000;

  // snap every confident frame to a semitone index. Sticky deadband: once
  // a note is current, a frame only switches to another note when its f0
  // is clearly closer to it (> 0.85 semitone away). This kills the
  // semitone flip-flop on borderline/detuned basslines — and the pitch
  // sag of a decaying note (synth releases and plucked strings drift
  // flat at the tail) no longer flips the sub off its note before the
  // next note actually arrives.
  const noteIdx = new Int32Array(frames).fill(NO_NOTE);
  let curNote = Number.NaN;
  for (let i = 0; i < frames; i++) {
    const f = analysis.f0[i];
    if (f <= 0 || analysis.conf[i] <= 0.22) continue;
    if (Number.isFinite(curNote)) {
      const semi = Math.abs(12 * Math.log2(f / noteToHz(curNote)));
      if (semi < 0.85) {
        noteIdx[i] = curNote;
        continue;
      }
    }
    curNote = snapToNote(f);
    noteIdx[i] = curNote;
  }

  // group consecutive frames into note runs (single-frame gaps tolerated)
  interface Run {
    note: number;
    start: number;
    end: number;
    len: number;
  }
  const runs: Run[] = [];
  let i = 0;
  while (i < frames) {
    if (noteIdx[i] === NO_NOTE) {
      i++;
      continue;
    }
    const note = noteIdx[i];
    let j = i;
    let len = 0;
    while (j < frames) {
      if (noteIdx[j] === note) {
        len++;
        j++;
      } else if (
        noteIdx[j] === NO_NOTE &&
        j + 1 < frames &&
        noteIdx[j + 1] === note
      ) {
        j++; // tolerate a single dropout frame inside the run
      } else {
        break;
      }
    }
    runs.push({ note, start: i, end: j, len });
    i = j;
  }

  // which original notes actually occur (pre-absorption superset), and
  // which of them the removal high-pass leaves audible. Slope-aware
  // threshold: an N dB/oct high-pass leaves a note at f roughly
  // N·log2(cutoff/f) dB down, so a note stays audible (≥ −18 dB, before
  // the sidechain duck takes another 6–12 dB) down to cutoff·2^(−18/N).
  // A sub note at (near-)unison with such a residual beats slowly
  // against it — the "two bass frequencies modulating" wobble.
  const AUDIBLE_RESIDUAL_DB = 18;
  const usedNotes = new Set<number>();
  for (const r of runs) if (r.len >= 2) usedNotes.add(r.note);
  const surviveThresh =
    cutoffHz *
    Math.pow(2, -AUDIBLE_RESIDUAL_DB / Math.max(12, removeSlopeDb));
  // surviving originals as semitone indices — checked against the
  // mapped dominant note AFTER the mapping is built (see below)
  const surviving: number[] = [];
  for (const n of usedNotes) {
    if (noteToHz(n) >= surviveThresh) surviving.push(n);
  }

  /* Steady-mode swing suppression. Basslines that roam their upper
   * register (and detectors that flicker octaves on tricky material)
   * produce SHORT runs that yank the sub up and down — the "upper bass
   * swings" wobble, made worse by the note-confirmation delay landing
   * each late swing. Runs shorter than ~110 ms are absorbed into their
   * nearest STABLE run (long enough to be a real held note), so the sub
   * just holds its note through the excursion. Only runs that HAVE a
   * stable neighbour are absorbed — a genuinely fast melodic line where
   * every run is short keeps its movement (that's real music, not a
   * swing). */
  if (stability === "steady") {
    const minLen = Math.max(3, Math.ceil(0.11 / analysis.hopSec));
    const stable = runs.map((r) => r.len >= minLen);
    if (stable.some(Boolean)) {
      let best = -1;
      let bestLen = -1;
      for (let j = 0; j < runs.length; j++) {
        if (stable[j] && runs[j].len > bestLen) {
          best = j;
          bestLen = runs[j].len;
        }
      }
      for (let i = 0; i < runs.length; i++) {
        if (stable[i]) continue;
        // nearest stable run (search outward from i; tie → the longer run)
        let pick = -1;
        let pickD = Infinity;
        for (let j = 0; j < runs.length; j++) {
          if (!stable[j]) continue;
          const d = Math.abs(j - i);
          if (d < pickD || (d === pickD && runs[j].len > runs[pick].len)) {
            pick = j;
            pickD = d;
          }
        }
        if (pick < 0) pick = best;
        if (pick >= 0 && runs[pick].note !== runs[i].note) {
          runs[i] = { ...runs[i], note: runs[pick].note };
        }
      }
    }
  }

  const targets = new Float32Array(frames);

  /* Line stats from the FINAL runs (post-absorption): every note is
   * weighted by the number of frames it actually holds, so the mapping
   * centers on what is really played. */
  const noteWeight = new Map<number, number>();
  for (const r of runs) {
    if (r.len < 2) continue;
    noteWeight.set(r.note, (noteWeight.get(r.note) ?? 0) + r.len);
  }
  const noteCount = noteWeight.size;

  let minHz = Infinity;
  let maxHz = 0;
  let semitoneShift = 0;
  let wasCompressed = false;

  if (noteCount > 0) {
    const entries = [...noteWeight.entries()].sort((a, b) => a[0] - b[0]);
    const totalW = entries.reduce((a, e) => a + e[1], 0);
    // weighted percentile over the sorted (note, weight) list
    const pct = (p: number): number => {
      let acc = 0;
      for (const e of entries) {
        acc += e[1];
        if (acc >= totalW * p) return e[0];
      }
      return entries[entries.length - 1][0];
    };
    const medNote = pct(0.5);

    // band coordinates in semitones (anchor A1 = 55 Hz)
    const loSemi = 12 * Math.log2(low / 55);
    const hiSemi = 12 * Math.log2(high / 55);
    const centerSemi = (loSemi + hiSemi) / 2;
    const bandSemi = hiSemi - loSemi;

    /* Core mapping — the "stuck at 29 Hz" fix. Transposition is
     * SEMITONE-exact (an octave grid misses a 29–34 Hz band for ~3 of 4
     * songs), and melodies wider than the band are contour-COMPRESSED
     * into it instead of octave-folded: the fold mapped a 41–55 Hz line
     * to 20–28 Hz and every note clamped to the 29 Hz floor — the sub
     * sat on one pitch the whole song. Compression keeps every note
     * moving INSIDE the band. The span is measured between weighted
     * p5/p95 so one rare high fill can't flatten the main line. */
    const robustSpan = Math.max(1, pct(0.95) - pct(0.05));
    const compress = stability === "steady" && robustSpan > bandSemi;
    const k = compress ? bandSemi / robustSpan : 1;

    // dominant (most-played) note — drives the collision check + the
    // reported shift
    let domNote = entries[0][0];
    let domW = -1;
    for (const e of entries) {
      if (e[1] > domW) {
        domW = e[1];
        domNote = e[0];
      }
    }

    // integer-semitone transposition centering the median on the band
    let shift = Math.round(centerSemi - medNote);
    if (shift > 48) shift = 48;
    if (shift < -48) shift = -48;

    // source note index → mapped sub position in semitones:
    //  - transposition: note + shift (on the 12-TET grid)
    //  - compression: contour squeezed around the median note
    const mappedBase = (note: number) =>
      compress ? centerSemi + (note - medNote) * k : note + shift;

    // anti-collision: nudge the whole map by whole semitones until the
    // dominant sub note is clear of surviving originals (bounded ±3)
    const collides = (m: number) =>
      surviving.some((sv) => Math.abs(sv - m) < 0.45);
    let ds = 0;
    if (surviving.length > 0) {
      for (const cand of [0, 1, -1, 2, -2, 3, -3]) {
        if (!collides(mappedBase(domNote) + cand)) {
          ds = cand;
          break;
        }
      }
    }
    const mapped = (note: number) => {
      let m = mappedBase(note) + ds;
      // floor: never below the band (small speakers can't reproduce it)
      if (m < loSemi) m = loSemi;
      // ceiling: steady keeps the line inside the band; raw lets upper
      // notes play above it ("follows every upper note")
      if (stability === "steady" && m > hiSemi) m = hiSemi;
      return m;
    };

    // reported shift: dominant note's transposition (positive = down)
    semitoneShift = Math.round(domNote - mapped(domNote));
    wasCompressed = compress;

    const noteHz = new Map<number, number>();
    for (const e of entries) noteHz.set(e[0], noteToHz(mapped(e[0])));

    // per-run targets: single-frame runs inherit the previous run's note
    let lastHz = 0;
    for (const r of runs) {
      const own = r.len >= 2 ? noteHz.get(r.note) : undefined;
      const hz = own !== undefined ? own : lastHz;
      if (hz > 0) {
        for (let f = r.start; f < r.end; f++) targets[f] = hz;
        if (own !== undefined) {
          lastHz = own;
          if (hz < minHz) minHz = hz;
          if (hz > maxHz) maxHz = hz;
        }
      }
    }
  }
  const subRange: [number, number] = maxHz > 0 ? [minHz, maxHz] : [0, 0];

  // fill gaps between runs with the nearest run's frequency so the glide
  // never has to travel from silence
  let prev = 0;
  for (let f = 0; f < frames; f++) {
    if (targets[f] > 0) prev = targets[f];
    else targets[f] = prev;
  }
  // fill any remaining leading gap with the first mapped note
  let next = 0;
  for (let f = frames - 1; f >= 0; f--) {
    if (targets[f] > 0) next = targets[f];
    else if (next > 0) targets[f] = next;
  }

  return {
    targets,
    semitoneShift,
    compressed: wasCompressed,
    noteCount,
    subRange,
  };
}

/* ------------------------------------------------------------------ */
/* Main processor                                                       */
/* ------------------------------------------------------------------ */

export async function processRebass(
  chs: Channels,
  fs: number,
  opts: RebassOptions,
  onProgress?: ProgressFn
): Promise<{ channels: Channels; info: RebassInfo }> {
  const low = Math.max(16, Math.min(opts.rangeLow, 200));
  const high = Math.max(low + 2, Math.min(opts.rangeHigh, 220));
  const N = chs[0].length;

  /* ---------------- 1. analysis (cached) ---------------- */
  const cache = await getFileCache(chs, fs, onProgress);
  const analysis = cache.analysis;
  const frames = analysis.frames;

  /* ---------------- 2. resolve the removal cutoff ---------------- */
  // "auto" clears the entire detected bassline: p90 of the pitch track
  // plus four semitones of transition-band margin (a 48 dB/oct
  // high-pass leaves a note AT the corner only −12 dB, and the previous
  // two-semitone margin left the top of the bassline just −8…−12 dB
  // down — still loud enough to beat against a sub at the same pitch;
  // +4 semitones pushes the p90 note to ~−27 dB), always at least the
  // top of the target band.
  let cutoffHz: number;
  if (opts.removeBelowHz === "auto") {
    const p90 = analysis.rangeF0[1];
    cutoffHz = Math.min(
      160,
      Math.max(high, p90 > 0 ? p90 * 1.26 : 0, 30)
    );
  } else {
    cutoffHz = Math.max(16, Math.min(opts.removeBelowHz, 250));
  }

  /* ---------------- 3. transcribe to notes ---------------- */
  if (onProgress) await onProgress(0.52, "Mapping bassline");
  const { targets, semitoneShift, compressed, noteCount, subRange } = mapBasslineNotes(
    analysis,
    low,
    high,
    cutoffHz,
    opts.removeSlope,
    opts.stability
  );

  // per-frame amplitude target (0..1), normalized so p95 of active = 1.
  // The gate uses hysteresis (5 dB) and bridges single-frame pitch
  // dropouts so the sub never stutters when the level or the pitch
  // confidence hovers around the gate boundary.
  const envLin = new Float32Array(frames);
  const envDb = analysis.envDb;
  const nEnv = Math.min(frames, envDb.length);
  let gateOn = false;
  for (let f = 0; f < frames; f++) {
    const envOk =
      f < nEnv && envDb[f] > (gateOn ? cache.gateDb - 5 : cache.gateDb);
    let pitchOk = analysis.f0[f] > 0;
    if (!pitchOk && f > 0 && f + 1 < frames) {
      pitchOk = analysis.f0[f - 1] > 0 && analysis.f0[f + 1] > 0;
    }
    gateOn = envOk && pitchOk;
    envLin[f] =
      gateOn && f < nEnv
        ? Math.min(1, dbToGain(Math.min(0, envDb[f] - cache.envMax)))
        : 0;
  }
  const activeVals: number[] = [];
  for (let f = 0; f < frames; f++) {
    if (envLin[f] > 0.02) activeVals.push(envLin[f]);
  }
  activeVals.sort((a, b) => a - b);
  const p95 =
    activeVals.length > 0
      ? activeVals[Math.floor(activeVals.length * 0.95)]
      : 1;
  const norm = p95 > 0.001 ? 1 / p95 : 1;
  for (let f = 0; f < frames; f++) {
    envLin[f] = Math.min(1.15, envLin[f] * norm);
  }

  /* ---------------- 4. synthesize the sub ---------------- */
  if (onProgress) await onProgress(0.58, "Forging sub-bass");
  const sub = new Float32Array(N);
  // sub presence 0..1 per sample (pre-gain) — drives the sidechain duck
  const envTrack = new Float32Array(N);
  const hopSamples = analysis.hopSec * fs;
  // frame f's estimates describe the CENTER of its analysis window
  // [f·hop, f·hop + 2·centerOffset]. Driving the synth at the window
  // start instead made every note change and envelope movement land
  // roughly half a window (~128 ms) before the actual note.
  const centerSamples = analysis.centerOffsetSec * fs;
  // Note-confirmation delay. Even window-centered, a frame can report a
  // NEW note before its true onset: the 256 ms window straddles the
  // change, and when the old note's tail is quiet the attack transient
  // alone can dominate the autocorrelation — the detected switch then
  // lands up to ~100 ms early and the sub changed pitch before the
  // original bass did. Consuming every frame ~1.5 hops later holds the
  // sub on the old note until the new one is genuinely there (the
  // portamento glide adds its own few ms on top, so the switch lands
  // on the beat, never ahead of it).
  const confirmSamples = Math.min(0.12, analysis.hopSec * 1.5) * fs;

  const times = FOLLOW_TIMES[opts.follow];
  // attack/release never shorter than a fraction of the sub period —
  // faster envelopes amplitude-modulate deep notes and sound shaky
  const periodSec = 1 / Math.max(1, low);
  const atkSec = Math.max(times.atk, periodSec * 0.5);
  const relSec = Math.max(times.rel, periodSec * 2);
  const atkCoef = Math.exp(-1 / (fs * atkSec));
  const relCoef = Math.exp(-1 / (fs * relSec));
  const glideCoef = Math.exp(-1 / (fs * times.glide));

  let logF = Math.log(low);
  let envState = 0;
  let phase = 0;
  let subActive = 0;
  let lastYield = 0;
  // cached while the frequency is steady — avoids two Math calls per sample
  let fCur = low;
  let inc = (2 * Math.PI * fCur) / fs;

  for (let n = 0; n < N; n++) {
    const fpos = Math.max(0, (n - centerSamples - confirmSamples) / hopSamples);
    const i0 = Math.min(frames - 1, Math.floor(fpos));
    const i1 = Math.min(frames - 1, i0 + 1);
    const fr = fpos - i0;

    // glide toward the current note (log-domain portamento). exp() is only
    // needed while the glide is actually converging
    const ta = targets[i0];
    const tb = targets[i1];
    let hz = 0;
    if (ta > 0 && tb > 0) hz = ta + (tb - ta) * fr;
    else if (ta > 0) hz = ta;
    else if (tb > 0) hz = tb;
    if (hz > 0) {
      const delta = (Math.log(hz) - logF) * (1 - glideCoef);
      if (delta !== 0) {
        logF += delta;
        if (Math.abs(delta) > 1e-10) {
          fCur = Math.min(1000, Math.exp(logF));
          inc = (2 * Math.PI * fCur) / fs;
        }
      }
    }

    // smooth per-sample envelope
    const ampT = envLin[i0] + (envLin[i1] - envLin[i0]) * fr;
    envState =
      ampT > envState
        ? atkCoef * envState + (1 - atkCoef) * ampT
        : relCoef * envState + (1 - relCoef) * ampT;

    phase += inc;
    if (phase >= 2 * Math.PI) phase -= 2 * Math.PI;

    sub[n] = Math.sin(phase) * envState;
    envTrack[n] = envState;
    if (envState > 0.02) subActive++;

    if (onProgress && (n & 0x1fffff) === 0 && n - lastYield > 900000) {
      lastYield = n;
      await onProgress(0.58 + (n / N) * 0.12, "Forging sub-bass");
    }
  }

  // scale sub level relative to the original bass loudness, with a peak
  // cap that keeps the limiter from riding the sub's own cycles
  let subRms = 0;
  for (let n = 0; n < N; n++) subRms += sub[n] * sub[n];
  subRms = Math.sqrt(subRms / Math.max(1, N));
  const targetRms = cache.bassRms * dbToGain(opts.subLevelDb);
  let subGain = subRms > 1e-6 ? targetRms / subRms : 0;
  const subPeakPre = truePeak([sub]);
  const cap = dbToGain(SUB_PEAK_CAP_DB);
  if (subPeakPre * subGain > cap) subGain = cap / Math.max(subPeakPre, 1e-6);
  for (let n = 0; n < N; n++) sub[n] *= subGain;
  const subPeakDb = gainToDb(truePeak([sub]));

  /* ---------------- 5. remove original bass + mix ---------------- */
  if (onProgress) await onProgress(0.72, "Removing original bass");
  const cascades = Math.max(1, Math.round(opts.removeSlope / 12));
  const hpKey = `${Math.round(cutoffHz * 10)}|${opts.removeSlope}`;
  let dry: Channels;
  if (cache.hpKey === hpKey && cache.hpChannels) {
    dry = cache.hpChannels;
  } else {
    dry = await filterChannels(
      chs,
      fs,
      { type: "highpass", freq: cutoffHz },
      cascades
    );
    cache.hpKey = hpKey;
    cache.hpChannels = dry;
  }
  // Sidechain duck: while the sub sounds, the original's low band dips so
  // the layers never fight (deeper dip when the sub is set louder:
  // subLevelDb −12…+12 → 6…12 dB).
  const duckDbAmt =
    6 + 6 * Math.min(1, Math.max(0, (opts.subLevelDb + 12) / 12));
  const duckDepth = 1 - dbToGain(-duckDbAmt);
  const duckHz = Math.min(
    180,
    Math.max(90, Math.max(low, cutoffHz) * 3)
  );
  // Linkwitz-Riley split (2 cascaded biquads per side = LR4): the low and
  // high paths sum back to an allpass — flat magnitude, no phase-boost
  // artefacts — so the gain applied to the low path is exact at every
  // frequency. (Subtracting a lowpassed copy instead would boost
  // frequencies where the filter's phase lag turns subtraction into
  // addition.)
  const lowPath = await filterChannels(
    dry,
    fs,
    { type: "lowpass", freq: duckHz },
    2
  );
  const highPath = await filterChannels(
    dry,
    fs,
    { type: "highpass", freq: duckHz },
    2
  );

  // highPath is a fresh copy we own — accumulate the ducked low band and
  // the sub straight into it
  const out = highPath;
  for (let c = 0; c < out.length; c++) {
    const ch = out[c];
    const lp = lowPath[c];
    for (let n = 0; n < N; n++) {
      const duck = Math.min(1, envTrack[n]);
      ch[n] += lp[n] * (1 - duckDepth * duck) + sub[n];
    }
  }

  /* ---------------- 5b. beat punch ---------------- */
  // Onset-driven transient boost: kicks and drum attacks are what the
  // rebassed mix loses first — the removal high-pass shaves the kick's
  // body and the sidechain duck pulls its level down whenever the sub
  // sounds. Onsets are detected on the ORIGINAL mix (band-passed
  // 30–320 Hz: kick fundamentals + bass attacks, but not hats/vocals)
  // by comparing a fast envelope (~2 ms attack) against a slow average
  // (~200 ms): a drum hit spikes the ratio, silence and steady notes
  // don't. The output then gets a few dB boost with a ~4 ms attack and
  // ~110 ms release per onset, so beats punch THROUGH the sub instead
  // of sitting under it. A 70 ms refractory keeps dense rolls from
  // retriggering every few ms.
  let punchOnsets = 0;
  if (opts.beatPunchDb >= 0.25) {
    const src = mixdown(chs);
    const hpP = designBiquad({ type: "highpass", freq: 30 }, fs);
    applyBiquadInPlace(src, hpP);
    const lpP = designBiquad({ type: "lowpass", freq: 320 }, fs);
    applyBiquadInPlace(src, lpP);
    applyBiquadInPlace(src, lpP);

    const atkF = Math.exp(-1 / (fs * 0.002)); // fast env attack ~2 ms
    const relF = Math.exp(-1 / (fs * 0.06)); // fast env release ~60 ms
    const atkS = Math.exp(-1 / (fs * 0.2)); // slow average ~200 ms
    const atkB = Math.exp(-1 / (fs * 0.004)); // boost attack ~4 ms
    const relB = Math.exp(-1 / (fs * 0.11)); // boost release ~110 ms

    const boostMax = dbToGain(opts.beatPunchDb);
    const refractory = Math.max(1, Math.round(fs * 0.07));
    const hold = Math.max(1, Math.round(fs * 0.03));
    const floor = 1e-4;

    let fast = 0;
    let slow = 0;
    let boost = 1;
    let lastOnset = -refractory;
    const curve = new Float32Array(N);
    for (let n = 0; n < N; n++) {
      const a = Math.abs(src[n]);
      fast =
        a > fast
          ? atkF * fast + (1 - atkF) * a
          : relF * fast + (1 - relF) * a;
      slow = atkS * slow + (1 - atkS) * a;
      if (
        fast > slow * 1.6 &&
        fast > floor &&
        n - lastOnset >= refractory
      ) {
        lastOnset = n;
        punchOnsets++;
      }
      // hold the boost briefly past the onset, then let it ride while
      // the transient energy is still above the slow average
      const target =
        fast > slow * 1.35 || n - lastOnset < hold ? boostMax : 1;
      boost =
        target > boost
          ? atkB * boost + (1 - atkB) * target
          : relB * boost + (1 - relB) * target;
      curve[n] = boost;
    }
    for (let c = 0; c < out.length; c++) {
      const ch = out[c];
      for (let n = 0; n < N; n++) ch[n] *= curve[n];
    }
  }

  /* ---------------- 5. limiter ---------------- */
  // long release + long lookahead: the gain change per sub cycle stays
  // tiny, so the low end never trembles even when the limiter is working
  if (onProgress) await onProgress(0.85, "Limiting");
  const limiter = await limitChannels(out, fs, {
    ceilingDb: -0.3,
    lookaheadMs: 12,
    releaseMs: 300,
    onProgress: async (f) => {
      if (onProgress) await onProgress(0.85 + f * 0.15, "Limiting");
    },
  });

  /* ---------------- 6. stats ---------------- */
  // own copies of the per-frame frequency + level so the info object stays
  // valid no matter what callers do with intermediate buffers
  const subTrack: SubFrequencyTrack = {
    hz: targets.slice(),
    level: envLin.slice(),
    hopSec: analysis.hopSec,
    centerOffsetSec: analysis.centerOffsetSec,
    confirmSec: Math.min(0.12, analysis.hopSec * 1.5),
  };
  const info: RebassInfo = {
    analysis,
    cutoffHz,
    subRangeHz: subRange,
    subActivePct: N > 0 ? (subActive / N) * 100 : 0,
    semitoneShift,
    compressed,
    subPeakDb,
    limiter,
    lowConfidence: cache.lowConfidence,
    noteCount,
    punchOnsets,
    subTrack,
  };
  if (onProgress) await onProgress(1);
  return { channels: out, info };
}

/** helper for tools that just need a mono reference quickly */
export function monoReference(chs: Channels): Float32Array {
  return mixdown(chs);
}

export function rebassDefaults(): RebassOptions {
  return {
    rangeLow: 29,
    rangeHigh: 34,
    removeBelowHz: "auto",
    removeSlope: 48,
    subLevelDb: 10,
    follow: "fast",
    stability: "steady",
    beatPunchDb: 4.5,
  };
}

export { copyChannels };
