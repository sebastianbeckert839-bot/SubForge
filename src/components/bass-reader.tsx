"use client";

import { useEffect, useRef } from "react";
import { Waves } from "lucide-react";
import { cn } from "@/lib/utils";
import type { SubFrequencyTrack } from "@/lib/audio/rebass";
import type { BassLiveTrack } from "@/lib/visualizer/bass-live";

/* ------------------------------------------------------------------ */
/* Track + playback bridge types                                       */
/* ------------------------------------------------------------------ */

/**
 * Per-frame bass track in the shape the big reader consumes: what the
 * bass (or the synthesized sub) is doing at any playback time.
 */
export interface BassReaderTrack {
  /** Hz per frame; 0 = no bass that frame */
  hz: Float32Array;
  /** audibility 0..1 per frame (null = always audible) */
  level: Float32Array | null;
  /** hop duration in seconds */
  hopSec: number;
  /** window-center offset in seconds */
  centerOffsetSec: number;
  /** extra synth confirmation delay in seconds */
  confirmSec: number;
}

/** mutable playback state written by the ABPlayer on every draw */
export interface PlaybackState {
  /** current playback position in seconds */
  pos: number;
  /** which side of the A/B player is audible */
  side: "a" | "b";
}

export type PlaybackRef = { current: PlaybackState | null };

/* ------------------------------------------------------------------ */
/* Track adapters                                                      */
/* ------------------------------------------------------------------ */

/** Rebasser output — the exact sub the synth is playing, sample-mapped */
export function subTrackToReader(st: SubFrequencyTrack): BassReaderTrack {
  return {
    hz: st.hz,
    level: st.level,
    hopSec: st.hopSec,
    centerOffsetSec: st.centerOffsetSec,
    confirmSec: st.confirmSec,
  };
}

/** background bassline analysis of any file (vocal-immune) */
export function bassLiveToReader(a: BassLiveTrack): BassReaderTrack {
  const level = new Float32Array(a.envDb.length);
  for (let i = 0; i < a.envDb.length; i++) {
    level[i] = Math.max(0, Math.min(1, (a.envDb[i] - a.envMaxDb + 42) / 42));
  }
  return {
    hz: a.f0,
    level,
    hopSec: a.hopSec,
    centerOffsetSec: a.centerOffsetSec,
    confirmSec: 0,
  };
}

/* ------------------------------------------------------------------ */
/* The big live reader                                                 */
/* ------------------------------------------------------------------ */

/**
 * A big, always-visible bass frequency number for the top of a tool page.
 * Shows a single number — the exact frequency playing right now — and
 * nothing else. Updates from a rAF loop reading the player's playback
 * bridge, mutating the DOM directly so nothing re-renders at 60 fps.
 */
export function BassReader({
  track,
  playbackRef,
  caption = "Live bass frequency",
  hint,
  /** dim while the ORIGINAL side is audible (the sub isn't in it) */
  dimOnOriginal = false,
  className,
}: {
  track: BassReaderTrack | null;
  playbackRef: PlaybackRef;
  caption?: string;
  hint?: string;
  dimOnOriginal?: boolean;
  className?: string;
}) {
  const numRef = useRef<HTMLSpanElement>(null);
  const barRef = useRef<HTMLDivElement>(null);
  const dotRef = useRef<HTMLSpanElement>(null);

  useEffect(() => {
    let raf = 0;
    let lastText = 0;
    const tick = () => {
      raf = requestAnimationFrame(tick);
      const num = numRef.current;
      if (!num) return;
      const pb = playbackRef.current;

      let hz = 0;
      let lv = 0;
      if (track && pb && track.hz.length > 0) {
        const frames = track.hz.length;
        const fpos =
          (pb.pos - track.centerOffsetSec - track.confirmSec) /
          Math.max(1e-4, track.hopSec);
        const i0 = Math.max(0, Math.min(frames - 1, Math.floor(fpos)));
        const i1 = Math.max(0, Math.min(frames - 1, i0 + 1));
        const fr = Math.max(0, Math.min(1, fpos - i0));
        const a0 = track.hz[i0];
        const a1 = track.hz[i1];
        hz =
          a0 > 0 && a1 > 0 ? a0 + (a1 - a0) * fr : a0 > 0 ? a0 : a1;
        if (track.level) {
          const l0 = track.level[i0];
          const l1 = track.level[Math.min(track.level.length - 1, i1)];
          lv = Math.max(0, Math.min(1, l0 + (l1 - l0) * fr));
        } else {
          lv = hz > 0 ? 1 : 0;
        }
      }

      const audible = hz > 0 && lv > 0.03;
      const dimmed = dimOnOriginal && pb?.side === "a";

      const now = performance.now();
      if (now - lastText > 66) {
        lastText = now;
        const txt = audible ? hz.toFixed(1) : "—";
        if (num.textContent !== txt) num.textContent = txt;
        num.style.opacity = audible
          ? dimmed
            ? "0.38"
            : "1"
          : "0.35";
        if (dotRef.current) {
          dotRef.current.style.opacity = audible && !dimmed ? "1" : "0.25";
        }
      }
      if (barRef.current) {
        barRef.current.style.transform = `scaleX(${audible && !dimmed ? lv : 0})`;
      }
    };
    raf = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(raf);
  }, [track, playbackRef, dimOnOriginal]);

  return (
    <div
      className={cn(
        "relative overflow-hidden rounded-xl border bg-card",
        className
      )}
      role="status"
      aria-label={`${caption} — live bass frequency in hertz`}
    >
      <div className="flex items-center gap-3 px-5 pb-1 pt-4">
        <span className="flex size-8 shrink-0 items-center justify-center rounded-lg bg-primary/10 text-primary">
          <Waves className="size-4" />
        </span>
        <div className="min-w-0">
          <p className="text-[11px] font-medium uppercase tracking-[0.14em] text-muted-foreground">
            {caption}
          </p>
          {hint ? (
            <p className="truncate text-xs text-muted-foreground/70">{hint}</p>
          ) : null}
        </div>
        <span
          ref={dotRef}
          className="sf-pulse-dot ml-auto size-2 shrink-0 rounded-full bg-primary"
          style={{ opacity: 0.25 }}
          aria-hidden
        />
      </div>
      <div className="flex items-baseline justify-center px-5 pb-2 pt-0">
        <span
          ref={numRef}
          className="font-mono text-6xl font-bold leading-none tabular-nums tracking-tight text-primary transition-opacity sm:text-7xl"
        >
          —
        </span>
      </div>
      {/* level accent along the bottom — breathes with the bass */}
      <div className="absolute inset-x-0 bottom-0 h-[3px] bg-muted/60" aria-hidden>
        <div
          ref={barRef}
          className="h-full origin-left bg-primary"
          style={{ transform: "scaleX(0)" }}
        />
      </div>
    </div>
  );
}
