"use client";

import { useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import { toast } from "sonner";
import {
  Play,
  Pause,
  RotateCcw,
  Clapperboard,
  Square,
  Film,
  ImagePlus,
  Trash2,
  Move,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import {
  Tabs,
  TabsContent,
  TabsList,
  TabsTrigger,
} from "@/components/ui/tabs";
import {
  ToolPage,
  ToolGrid,
  ControlsCard,
  SliderRow,
  SelectRow,
  ToggleRow,
  StatRow,
  InfoBanner,
  PresetChips,
} from "@/components/tool-ui";
import { useAudioStore } from "@/store/audio";
import {
  getAudioContext,
  channelsToAudioBuffer,
  formatTime,
  downloadBlob,
} from "@/lib/audio/engine";
import {
  getBassLiveTrack,
  type BassLiveTrack,
} from "@/lib/visualizer/bass-live";
import {
  drawFrame,
  videoDims,
  DEFAULT_SETTINGS,
  STYLE_PRESETS,
  FONT_OPTIONS,
  defaultVizPos,
  fontFamily,
  makeVizRenderState,
  type VizSettings,
  type VizPreset,
  type ColorMode,
  type VizFormat,
  type TextFont,
  type TextAlign,
  type FreqStyle,
} from "@/lib/visualizer/render";

/* ------------------------------------------------------------------ */
/* Mime detection                                                      */
/* ------------------------------------------------------------------ */

/**
 * Choose a recording format that ACTUALLY plays everywhere.
 *
 * The critical part is the audio codec, not the container: Chrome happily
 * records bare `video/mp4` as VP9 + Opus when it has no system AAC encoder
 * (most Linux boxes, some Chrome builds). That file LOOKS like an MP4 but
 * iPhone Photos, QuickTime, Windows Media Player and CapCut play its audio
 * garbled or not at all — "the export sounds ass". So:
 *   1. MP4 with H.264 + AAC (several profiles probed) — plays literally
 *      everywhere. Available wherever the platform exposes an AAC encoder.
 *   2. MP4 with H.264 + Opus — video decodes universally; audio is fine in
 *      Chrome, Android, VLC and the TikTok/YouTube ingest pipelines, only
 *      Apple's own players choke on it.
 *   3. WebM (VP9 + Opus) — an honest container: everything that can open
 *      it can play its audio.
 * Bare `video/mp4` is deliberately NEVER used.
 */
function pickMime(): { mime: string; ext: string; label: string; opus: boolean } {
  if (typeof MediaRecorder === "undefined")
    return { mime: "", ext: "webm", label: "", opus: true };
  const mp4Aac: [string, string][] = [
    ['video/mp4;codecs="avc1.640028,mp4a.40.2"', "mp4"],
    ['video/mp4;codecs="avc1.4D401E,mp4a.40.2"', "mp4"],
    ['video/mp4;codecs="avc1.42E01E,mp4a.40.2"', "mp4"],
    ["video/mp4;codecs=avc1,mp4a.40.2", "mp4"],
  ];
  for (const [m, ext] of mp4Aac) {
    if (MediaRecorder.isTypeSupported(m))
      return { mime: m, ext, label: "MP4 · H.264 + AAC", opus: false };
  }
  if (MediaRecorder.isTypeSupported('video/mp4;codecs="avc1,opus"')) {
    return {
      mime: 'video/mp4;codecs="avc1,opus"',
      ext: "mp4",
      label: "MP4 · H.264 + Opus",
      opus: true,
    };
  }
  const webm: [string, string][] = [
    ["video/webm;codecs=vp9,opus", "webm"],
    ["video/webm;codecs=vp8,opus", "webm"],
    ["video/webm", "webm"],
  ];
  for (const [m, ext] of webm) {
    if (MediaRecorder.isTypeSupported(m))
      return { mime: m, ext, label: "WebM · VP9 + Opus", opus: true };
  }
  return { mime: "", ext: "webm", label: "", opus: true };
}

/* ------------------------------------------------------------------ */
/* Shared small helpers                                                */
/* ------------------------------------------------------------------ */

function ColorRow({
  label,
  value,
  onChange,
  disabled = false,
}: {
  label: string;
  value: string;
  onChange: (v: string) => void;
  disabled?: boolean;
}) {
  return (
    <div className={`flex items-center justify-between gap-3 ${disabled ? "opacity-50" : ""}`}>
      <label className="text-sm font-medium">{label}</label>
      <div className="flex items-center gap-2">
        <input
          type="text"
          value={value}
          onChange={(e) => {
            const v = e.target.value.startsWith("#") ? e.target.value : `#${e.target.value}`;
            if (/^#[0-9a-fA-F]{0,6}$/.test(v)) onChange(v);
          }}
          className="h-8 w-24 rounded-md border bg-transparent px-2 font-mono text-xs"
          aria-label={`${label} hex value`}
        />
        <input
          type="color"
          value={/^#[0-9a-fA-F]{6}$/.test(value) ? value : "#000000"}
          onChange={(e) => onChange(e.target.value)}
          className="size-8 cursor-pointer rounded-md border bg-transparent p-0.5"
          aria-label={`${label} color picker`}
          disabled={disabled}
        />
      </div>
    </div>
  );
}

/** upload button + hidden file input + optional clear button */
function ImageUploadRow({
  label,
  hasImage,
  onPick,
  onClear,
  hint,
}: {
  label: string;
  hasImage: boolean;
  onPick: (dataUrl: string) => void;
  onClear: () => void;
  hint?: string;
}) {
  const id = useId();
  return (
    <div className="flex flex-col gap-2">
      <div className="flex items-center justify-between gap-3">
        <label className="text-sm font-medium" htmlFor={id}>
          {label}
        </label>
        <div className="flex items-center gap-2">
          <Button variant="outline" size="sm" asChild>
            <label htmlFor={id} className="cursor-pointer">
              <ImagePlus className="size-3.5" />
              Upload
            </label>
          </Button>
          {hasImage ? (
            <Button variant="ghost" size="sm" onClick={onClear}>
              <Trash2 className="size-3.5" />
              Clear
            </Button>
          ) : null}
        </div>
      </div>
      <input
        id={id}
        type="file"
        accept="image/*"
        className="hidden"
        onChange={(e) => {
          const f = e.target.files?.[0];
          e.target.value = "";
          if (!f) return;
          if (f.size > 15 * 1024 * 1024) {
            toast.error("Image too large — keep it under 15 MB.");
            return;
          }
          const r = new FileReader();
          r.onload = () => {
            if (typeof r.result === "string") onPick(r.result);
          };
          r.onerror = () => toast.error("Could not read that image.");
          r.readAsDataURL(f);
        }}
      />
      {hint ? <p className="text-xs text-muted-foreground">{hint}</p> : null}
    </div>
  );
}

const clamp01 = (v: number) => Math.max(0.02, Math.min(0.98, v));

/* ------------------------------------------------------------------ */
/* The tool                                                            */
/* ------------------------------------------------------------------ */

interface ExportState {
  running: boolean;
  progress: number;
}

type DragMode = "off" | "text" | "viz" | "freq";

const BG_CHIPS: { label: string; url: string | null }[] = [
  { label: "None", url: null },
  { label: "Skyline", url: "/viz/bg-skyline.jpg" },
  { label: "Dusk Ridge", url: "/viz/bg-ridge.jpg" },
  { label: "Neon City", url: "/viz/bg-neon.jpg" },
  { label: "Vortex", url: "/viz/bg-vortex.jpg" },
  { label: "Album art (blurred)", url: "use-center" },
];

const TEXT_LAYOUTS: { label: string; apply: (s: VizSettings) => VizSettings }[] = [
  {
    label: "Center",
    apply: (s) => ({ ...s, textPos: { x: 0.5, y: 0.4 }, align: "center" }),
  },
  {
    label: "Lower center",
    apply: (s) => ({ ...s, textPos: { x: 0.5, y: 0.76 }, align: "center" }),
  },
  {
    label: "Lower left",
    apply: (s) => ({ ...s, textPos: { x: 0.08, y: 0.76 }, align: "left" }),
  },
  {
    label: "Top",
    apply: (s) => ({ ...s, textPos: { x: 0.5, y: 0.07 }, align: "center" }),
  },
  {
    label: "Left side",
    apply: (s) => ({ ...s, textPos: { x: 0.08, y: 0.44 }, align: "left" }),
  },
  {
    label: "Auto",
    apply: (s) => ({ ...s, textPos: { x: 0.5, y: -1 }, align: "center" }),
  },
];

const FREQ_LAYOUTS: { label: string; pos: { x: number; y: number } }[] = [
  { label: "Top center", pos: { x: 0.5, y: 0.12 } },
  { label: "Top left", pos: { x: 0.17, y: 0.12 } },
  { label: "Top right", pos: { x: 0.83, y: 0.12 } },
  { label: "Bottom center", pos: { x: 0.5, y: 0.9 } },
  { label: "Bottom left", pos: { x: 0.17, y: 0.9 } },
  { label: "Bottom right", pos: { x: 0.83, y: 0.9 } },
];

export default function VisualizerTool() {
  const { channels, fs, meta, baseName } = useAudioStore();

  const [settings, setSettings] = useState<VizSettings>(() => ({
    ...DEFAULT_SETTINGS,
    titleText: baseName || "",
  }));
  const [playing, setPlaying] = useState(false);
  const [position, setPosition] = useState(0);
  const [exportState, setExportState] = useState<ExportState>({
    running: false,
    progress: 0,
  });
  const [activeStyle, setActiveStyle] = useState<string>("forge");
  const [dragMode, setDragMode] = useState<DragMode>("off");
  const [activeLayout, setActiveLayout] = useState<string | undefined>();
  const [activeBgChip, setActiveBgChip] = useState<string | undefined>();
  const [activeFreqLayout, setActiveFreqLayout] = useState<string | undefined>();
  /** "detecting" while the background bassline analysis runs */
  const [bassDetecting, setBassDetecting] = useState(false);

  const canvasRef = useRef<HTMLCanvasElement>(null);
  const settingsRef = useRef(settings);
  const srcRef = useRef<AudioBufferSourceNode | null>(null);
  const analyserRef = useRef<AnalyserNode | null>(null);
  const startAtRef = useRef(0);
  const offsetRef = useRef(0);
  const rafRef = useRef(0);
  const lastFrameRef = useRef(0);
  const freqRef = useRef<Uint8Array>(new Uint8Array(0));
  const timeRef = useRef<Uint8Array>(new Uint8Array(0));
  const cancelExportRef = useRef(false);
  const posRef = useRef(0);
  const lastPosUiRef = useRef(0);
  const draggingRef = useRef(false);

  // decoded images + per-canvas render state (bass smoothing, particles,
  // ripple rings)
  const bgImgRef = useRef<HTMLImageElement | null>(null);
  const centerImgRef = useRef<HTMLImageElement | null>(null);
  const vizStateRef = useRef(makeVizRenderState());
  // pre-analyzed bassline for the live frequency readout
  const bassTrackRef = useRef<BassLiveTrack | null>(null);

  useEffect(() => {
    settingsRef.current = settings;
  }, [settings]);

  // keep the title in sync when a new file is loaded
  useEffect(() => {
    if (baseName) {
      setSettings((s) => ({ ...s, titleText: baseName }));
    }
  }, [baseName]);

  const dims = useMemo(() => videoDims(settings), [settings]);
  // recording capabilities don't change mid-session — probe once
  const exportFmt = useMemo(() => pickMime(), []);

  // size the preview canvas whenever the format/resolution changes
  useEffect(() => {
    const c = canvasRef.current;
    if (!c) return;
    c.width = dims.w;
    c.height = dims.h;
  }, [dims]);

  const duration = meta?.durationSec ?? 0;

  /* --------------------- image + font loading ---------------------- */

  // display fonts for the text overlays — injected dynamically so nothing
  // render-blocks, and only when the visualizer is actually used. If the
  // font can't load, the canvas quietly falls back to system-ui.
  useEffect(() => {
    if (document.getElementById("subforge-viz-fonts")) return;
    const l = document.createElement("link");
    l.id = "subforge-viz-fonts";
    l.rel = "stylesheet";
    l.href =
      "https://fonts.googleapis.com/css2?family=Bebas+Neue&family=Caveat:wght@700&family=Montserrat:wght@400;700;800&family=Oswald:wght@500;600&family=Playfair+Display:wght@700&family=Space+Grotesk:wght@500;700&display=swap";
    document.head.appendChild(l);
  }, []);

  useEffect(() => {
    const url =
      settings.bgImage && settings.bgImage !== "use-center" ? settings.bgImage : null;
    if (!url) {
      bgImgRef.current = null;
      return;
    }
    let alive = true;
    const img = new Image();
    img.onload = () => {
      if (alive) bgImgRef.current = img;
    };
    img.onerror = () => {
      if (alive) bgImgRef.current = null;
    };
    img.src = url;
    return () => {
      alive = false;
    };
  }, [settings.bgImage]);

  useEffect(() => {
    if (!settings.centerImage) {
      centerImgRef.current = null;
      return;
    }
    let alive = true;
    const img = new Image();
    img.onload = () => {
      if (alive) centerImgRef.current = img;
    };
    img.onerror = () => {
      if (alive) centerImgRef.current = null;
    };
    img.src = settings.centerImage;
    return () => {
      alive = false;
    };
  }, [settings.centerImage]);

  // make sure the selected display font is actually loaded before the
  // canvas tries to draw with it (falls back to system-ui meanwhile)
  useEffect(() => {
    if (typeof document === "undefined" || !document.fonts) return;
    void document.fonts
      .load(`800 32px ${fontFamily(settings.font)}`)
      .catch(() => {});
    void document.fonts
      .load(`700 32px ${fontFamily(settings.font)}`)
      .catch(() => {});
    if (settings.freqFont !== settings.font) {
      void document.fonts
        .load(`800 32px ${fontFamily(settings.freqFont)}`)
        .catch(() => {});
    }
  }, [settings.font, settings.freqFont]);

  // analyze the bassline in the background once per file — this feeds the
  // live bass-frequency readout (same engine the Rebasser uses, so it's
  // vocal-immune and octave-corrected)
  useEffect(() => {
    if (!channels) {
      bassTrackRef.current = null;
      setBassDetecting(false);
      return;
    }
    let alive = true;
    setBassDetecting(true);
    getBassLiveTrack(channels, fs)
      .then((track) => {
        if (!alive) return;
        bassTrackRef.current = track;
        setBassDetecting(false);
      })
      .catch(() => {
        if (!alive) return;
        bassTrackRef.current = null;
        setBassDetecting(false);
      });
    return () => {
      alive = false;
    };
  }, [channels, fs]);

  /* --------------------------- playback ---------------------------- */

  const stopSource = useCallback(() => {
    const ctx = getAudioContext();
    if (srcRef.current) {
      try {
        srcRef.current.stop();
      } catch {
        /* already stopped */
      }
      srcRef.current.disconnect();
      srcRef.current = null;
    }
    void ctx;
  }, []);

  const play = useCallback(
    (fromOffset?: number) => {
      if (!channels) return;
      const ctx = getAudioContext();
      stopSource();
      const offset = Math.max(
        0,
        Math.min(duration - 0.05, fromOffset ?? offsetRef.current)
      );
      if (duration > 0 && offset >= duration - 0.05) offsetRef.current = 0;

      const analyser = ctx.createAnalyser();
      analyser.fftSize = 2048;
      analyser.smoothingTimeConstant = settingsRef.current.smoothing;
      const src = ctx.createBufferSource();
      src.buffer = channelsToAudioBuffer(channels, fs);
      src.connect(analyser);
      analyser.connect(ctx.destination);
      analyserRef.current = analyser;
      freqRef.current = new Uint8Array(analyser.frequencyBinCount);
      timeRef.current = new Uint8Array(analyser.fftSize);
      src.onended = () => {
        if (srcRef.current === src) {
          srcRef.current = null;
          setPlaying(false);
          offsetRef.current = 0;
          posRef.current = 0;
          setPosition(0);
        }
      };
      src.start(0, offset);
      srcRef.current = src;
      startAtRef.current = ctx.currentTime;
      offsetRef.current = offset;
      setPlaying(true);
    },
    [channels, fs, duration, stopSource]
  );

  const pause = useCallback(() => {
    const ctx = getAudioContext();
    if (srcRef.current) {
      offsetRef.current += ctx.currentTime - startAtRef.current;
      stopSource();
    }
    setPlaying(false);
  }, [stopSource]);

  // keep analyser smoothing in sync live
  useEffect(() => {
    if (analyserRef.current) {
      analyserRef.current.smoothingTimeConstant = settings.smoothing;
    }
  }, [settings.smoothing]);

  /* --------------------------- render loop ------------------------- */

  useEffect(() => {
    const loop = (ts: number) => {
      rafRef.current = requestAnimationFrame(loop);
      const c = canvasRef.current;
      const s = settingsRef.current;
      if (!c) return;
      const ctx2d = c.getContext("2d");
      if (!ctx2d) return;
      const dt = lastFrameRef.current ? Math.min(0.1, (ts - lastFrameRef.current) / 1000) : 0.016;
      lastFrameRef.current = ts;

      const analyser = analyserRef.current;
      if (analyser && srcRef.current) {
        analyser.getByteFrequencyData(freqRef.current as Uint8Array<ArrayBuffer>);
        analyser.getByteTimeDomainData(timeRef.current as Uint8Array<ArrayBuffer>);
        const actx = getAudioContext();
        posRef.current =
          offsetRef.current + (actx.currentTime - startAtRef.current);
        if (ts - lastPosUiRef.current > 250) {
          lastPosUiRef.current = ts;
          setPosition(posRef.current);
        }
      }

      drawFrame({
        ctx: ctx2d,
        w: c.width,
        h: c.height,
        freq: freqRef.current,
        time: timeRef.current,
        sampleRate: fs,
        settings: s,
        t: ts / 1000,
        progress: duration > 0 ? posRef.current / duration : 0,
        timeSec: posRef.current,
        dt,
        bgImg: bgImgRef.current,
        centerImg: centerImgRef.current,
        state: vizStateRef.current,
        bass: bassTrackRef.current,
      });
    };
    rafRef.current = requestAnimationFrame(loop);
    return () => cancelAnimationFrame(rafRef.current);
  }, [fs, duration]);

  // cleanup on unmount / file change
  useEffect(() => {
    return () => {
      stopSource();
    };
  }, [stopSource, channels]);

  useEffect(() => {
    stopSource();
    setPlaying(false);
    offsetRef.current = 0;
    posRef.current = 0;
    setPosition(0);
  }, [channels, stopSource]);

  /* --------------------------- helpers ----------------------------- */

  const set = useCallback(<K extends keyof VizSettings>(key: K, v: VizSettings[K]) => {
    setSettings((s) => ({ ...s, [key]: v }));
  }, []);

  const applyStylePreset = useCallback((id: string) => {
    const p = STYLE_PRESETS.find((x) => x.id === id);
    if (!p) return;
    setActiveStyle(id);
    setSettings((s) => ({ ...s, ...p.settings }));
  }, []);

  const togglePlay = () => (playing ? pause() : play());
  const restart = () => {
    offsetRef.current = 0;
    posRef.current = 0;
    play(0);
  };

  const seek = (e: React.MouseEvent<HTMLCanvasElement>) => {
    if (dragMode !== "off") return;
    if (duration <= 0) return;
    const rect = e.currentTarget.getBoundingClientRect();
    const frac = Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width));
    const target = frac * duration;
    if (playing) play(target);
    else {
      offsetRef.current = target;
      posRef.current = target;
      setPosition(target);
    }
  };

  /* ----------------------- drag to position ------------------------ */

  const enableDrag = (mode: DragMode) => {
    setDragMode(mode);
    if (mode === "text") {
      // materialize the auto position so the first drag starts from it
      setSettings((s) =>
        s.textPos.y < 0 ? { ...s, textPos: { x: 0.5, y: 0.76 } } : s
      );
    } else if (mode === "viz") {
      setSettings((s) =>
        s.vizPos.y < 0 ? { ...s, vizPos: defaultVizPos(s.preset) } : s
      );
    }
  };

  const dragTo = (e: React.PointerEvent<HTMLCanvasElement>) => {
    const rect = e.currentTarget.getBoundingClientRect();
    const x = clamp01((e.clientX - rect.left) / rect.width);
    const y = clamp01((e.clientY - rect.top) / rect.height);
    if (dragMode === "text") set("textPos", { x, y });
    else if (dragMode === "viz") set("vizPos", { x, y });
    else if (dragMode === "freq") {
      setActiveFreqLayout(undefined);
      set("freqPos", { x, y });
    }
  };

  /* --------------------------- export ------------------------------ */

  const exportVideo = useCallback(async () => {
    if (!channels || exportState.running) return;
    if (typeof MediaRecorder === "undefined" || !HTMLCanvasElement.prototype.captureStream) {
      toast.error("Your browser can't record video. Try Chrome or Edge.");
      return;
    }
    const { mime, ext, label, opus } = pickMime();
    if (!mime) {
      toast.error("No supported video encoder found in this browser.");
      return;
    }

    pause();
    cancelExportRef.current = false;
    setExportState({ running: true, progress: 0 });

    // keep the tab awake: rAF stops entirely in hidden tabs, which would
    // freeze the video while the audio keeps recording
    const visibilityWarn = () => {
      if (document.hidden)
        toast.warning("Keep this tab visible while exporting — hidden tabs can't render frames.");
    };
    document.addEventListener("visibilitychange", visibilityWarn);

    try {
      const s = settingsRef.current;

      // the bass readout needs the analysis — if it hasn't finished yet,
      // wait for it (cached, so this is instant when the preview already
      // triggered it) rather than exporting a readout stuck on dots
      if (s.showFreq && channels && !bassTrackRef.current) {
        try {
          bassTrackRef.current = await getBassLiveTrack(channels, fs);
        } catch {
          /* readout will simply stay off — export can continue */
        }
      }

      const { w, h } = videoDims(s);
      const canvas = document.createElement("canvas");
      canvas.width = w;
      canvas.height = h;
      const c2d = canvas.getContext("2d");
      if (!c2d) throw new Error("Could not create the render canvas");

      const audioCtx = getAudioContext();
      const dest = audioCtx.createMediaStreamDestination();
      const analyser = audioCtx.createAnalyser();
      analyser.fftSize = 2048;
      analyser.smoothingTimeConstant = s.smoothing;
      const src = audioCtx.createBufferSource();
      src.buffer = channelsToAudioBuffer(channels, fs);
      src.connect(analyser);
      analyser.connect(dest);

      const freq = new Uint8Array(analyser.frequencyBinCount);
      const time = new Uint8Array(analyser.fftSize);
      // fresh render state so particles / bass / ripples don't carry over
      // from the preview
      const state = makeVizRenderState();

      const stream = canvas.captureStream(s.fps);
      for (const track of dest.stream.getAudioTracks()) stream.addTrack(track);

      const rec = new MediaRecorder(stream, {
        ...(mime ? { mimeType: mime } : {}),
        videoBitsPerSecond: s.bitrateMbps * 1_000_000,
        audioBitsPerSecond: 256_000,
      });
      const chunks: BlobPart[] = [];
      rec.ondataavailable = (e) => {
        if (e.data.size > 0) chunks.push(e.data);
      };

      const totalSec =
        s.exportLength === "full"
          ? duration
          : Math.min(duration, s.exportLength as number);

      const done = new Promise<Blob>((resolve) => {
        rec.onstop = () => resolve(new Blob(chunks, { type: mime.split(";")[0] }));
      });

      rec.start(500);
      const t0 = audioCtx.currentTime;
      src.start(0, 0, totalSec);
      // small tail so the encoder never cuts the last audio chunk
      const endAt = totalSec + 0.15;

      let lastUi = 0;
      await new Promise<void>((resolve) => {
        let stopped = false;
        let lastTick = 0;
        const finish = () => {
          if (stopped) return;
          stopped = true;
          clearInterval(iv);
          resolve();
        };
        const tick = () => {
          const now = performance.now();
          // rAF + interval both feed this — skip if we just rendered
          if (now - lastTick < (1000 / s.fps) * 0.5) return;
          lastTick = now;
          const elapsed = audioCtx.currentTime - t0;
          analyser.getByteFrequencyData(freq);
          analyser.getByteTimeDomainData(time);
          const dt = 1 / s.fps;
          drawFrame({
            ctx: c2d,
            w,
            h,
            freq,
            time,
            sampleRate: fs,
            settings: settingsRef.current,
            t: now / 1000,
            progress: totalSec > 0 ? Math.min(1, elapsed / totalSec) : 0,
            timeSec: elapsed,
            dt,
            bgImg: bgImgRef.current,
            centerImg: centerImgRef.current,
            bass: bassTrackRef.current,
            state,
          });
          if (now - lastUi > 250) {
            lastUi = now;
            setExportState({
              running: true,
              progress: Math.min(0.999, elapsed / totalSec),
            });
          }
          if (cancelExportRef.current || elapsed >= endAt) finish();
        };
        const rafLoop = () => {
          if (stopped) return;
          tick();
          if (!stopped) requestAnimationFrame(rafLoop);
        };
        const iv = setInterval(tick, 1000 / s.fps);
        requestAnimationFrame(rafLoop);
      });

      try {
        src.stop();
      } catch {
        /* already stopped */
      }
      rec.stop();
      const blob = await done;
      for (const t of stream.getTracks()) t.stop();
      analyser.disconnect();
      dest.disconnect();
      if (cancelExportRef.current) {
        toast.info("Export cancelled.");
      } else {
        downloadBlob(blob, `${baseName || "track"}-visualizer.${ext}`);
        const hint = opus
          ? " (Opus audio: plays in Chrome, Android, VLC and TikTok/YouTube uploads — iPhone Photos may not play the sound)"
          : "";
        toast.success(
          `Video exported — ${label}, ${w}×${h} @ ${s.fps}fps, ` +
            `${(blob.size / (1024 * 1024)).toFixed(1)} MB${hint}`
        );
        fetch("/api/track", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ tool: "visualizer" }),
        }).catch(() => {});
      }
    } catch (e) {
      console.error(e);
      toast.error(
        e instanceof Error ? e.message : "Export failed — try a shorter clip or 720p."
      );
    } finally {
      document.removeEventListener("visibilitychange", visibilityWarn);
      setExportState({ running: false, progress: 0 });
    }
  }, [channels, fs, duration, exportState.running, pause, baseName]);

  /* --------------------------- render ------------------------------ */

  const barLike = ["bars", "mirror", "radial"].includes(settings.preset);
  const ringStyle =
    settings.preset === "halo" ||
    settings.preset === "vinyl" ||
    settings.preset === "ripple";
  const hasCenterArt = ringStyle || settings.preset === "radial";

  return (
    <ToolPage toolId="visualizer" wide>
      <ToolGrid>
        <div className="flex flex-col gap-6">
          <Card>
            <CardHeader>
              <CardTitle className="text-base">Customize</CardTitle>
              <p className="text-sm text-muted-foreground">
                Thirteen full looks, one click each — everything else lives
                in these tabs.
              </p>
            </CardHeader>
            <CardContent>
              <Tabs defaultValue="style">
                <TabsList className="h-auto w-full grid grid-cols-3 gap-1 sm:grid-cols-5">
                  <TabsTrigger value="style">Style</TabsTrigger>
                  <TabsTrigger value="background">Background</TabsTrigger>
                  <TabsTrigger value="text">Text</TabsTrigger>
                  <TabsTrigger value="bass">Bass</TabsTrigger>
                  <TabsTrigger value="shape">Shape</TabsTrigger>
                </TabsList>

                {/* ---------------- style ---------------- */}
                <TabsContent value="style" className="mt-5 flex flex-col gap-5">
            <PresetChips
              presets={STYLE_PRESETS.map((p) => ({
                label: p.label,
                apply: () => applyStylePreset(p.id),
              }))}
              active={STYLE_PRESETS.find((p) => p.id === activeStyle)?.label}
            />
            <SelectRow<VizPreset>
              label="Visualizer type"
              value={settings.preset}
              onChange={(v) => set("preset", v)}
              options={[
                { value: "bars", label: "Frequency bars" },
                { value: "mirror", label: "Mirror bars" },
                { value: "radial", label: "Radial ring — your photo in the middle" },
                { value: "freq-wave", label: "Frequency wave (spectrum curve)" },
                { value: "wave", label: "Waveform (oscilloscope)" },
                { value: "halo", label: "Halo ring — smooth circle around your photo" },
                { value: "vinyl", label: "Spinning vinyl — your art on a record" },
                { value: "ripple", label: "Bass ripples — rings pulse out on the bass" },
              ]}
            />
            <SelectRow<ColorMode>
              label="Color mode"
              value={settings.colorMode}
              onChange={(v) => set("colorMode", v)}
              options={[
                { value: "solid", label: "Solid" },
                { value: "gradient", label: "Gradient (two colors)" },
                { value: "rainbow", label: "Rainbow (animated)" },
              ]}
            />
            <ColorRow
              label={settings.colorMode === "solid" ? "Bar / line color" : "Color 1"}
              value={settings.color1}
              onChange={(v) => set("color1", v)}
              disabled={settings.colorMode === "rainbow"}
            />
            <ColorRow
              label="Color 2"
              value={settings.color2}
              onChange={(v) => set("color2", v)}
              disabled={settings.colorMode === "solid" || settings.colorMode === "rainbow"}
            />
            <SliderRow
              label="Glow"
              value={settings.glow}
              min={0}
              max={100}
              step={1}
              onChange={(v) => set("glow", Math.round(v))}
              format={(v) => `${Math.round(v)}%`}
            />
                </TabsContent>

                {/* ---------------- background & atmosphere ---------------- */}
                <TabsContent value="background" className="mt-5 flex flex-col gap-5">
            <ColorRow label="Fallback color" value={settings.bg} onChange={(v) => set("bg", v)} />
            <div className="flex flex-col gap-2">
              <label className="text-sm font-medium">Background image</label>
              <PresetChips
                presets={BG_CHIPS.map((c) => ({
                  label: c.label,
                  apply: () => {
                    setActiveBgChip(c.label);
                    set("bgImage", c.url);
                  },
                }))}
                active={activeBgChip}
              />
            </div>
            <ImageUploadRow
              label="Your own image"
              hasImage={
                !!settings.bgImage &&
                settings.bgImage !== "use-center" &&
                !settings.bgImage.startsWith("/viz/")
              }
              onPick={(url) => {
                setActiveBgChip(undefined);
                set("bgImage", url);
              }}
              onClear={() => {
                setActiveBgChip("None");
                set("bgImage", null);
              }}
              hint="JPG / PNG / WebP — stays on your device"
            />
            <SliderRow
              label="Blur"
              value={settings.bgBlur}
              min={0}
              max={60}
              step={1}
              onChange={(v) => set("bgBlur", Math.round(v))}
              format={(v) => `${Math.round(v)} px`}
            />
            <SliderRow
              label="Darken"
              value={settings.bgDark}
              min={0}
              max={0.9}
              step={0.02}
              onChange={(v) => set("bgDark", v)}
              format={(v) => `${Math.round(v * 100)}%`}
            />
            <SliderRow
              label="Bass pulse"
              value={settings.bgBass}
              min={0}
              max={1}
              step={0.05}
              onChange={(v) => set("bgBass", v)}
              format={(v) => `${Math.round(v * 100)}%`}
              hint="On heavy bass the background gets darker and blurrier for a beat"
            />
            <SliderRow
              label="Vignette"
              value={settings.vignette}
              min={0}
              max={1}
              step={0.05}
              onChange={(v) => set("vignette", v)}
              format={(v) => `${Math.round(v * 100)}%`}
              hint="Cinematic dark edges"
            />
            <SliderRow
              label="Floating particles"
              value={settings.particles}
              min={0}
              max={140}
              step={5}
              onChange={(v) => set("particles", Math.round(v))}
              format={(v) => `${Math.round(v)}`}
            />
            <SliderRow
              label="Particle speed"
              value={settings.particleSpeed}
              min={0.2}
              max={3}
              step={0.1}
              onChange={(v) => set("particleSpeed", v)}
              format={(v) => `${v.toFixed(1)}×`}
              disabled={settings.particles === 0}
            />
                </TabsContent>

                {/* ---------------- text & layout ---------------- */}
                <TabsContent value="text" className="mt-5 flex flex-col gap-5">
            <ToggleRow
              label="Show title"
              checked={settings.showTitle}
              onChange={(v) => set("showTitle", v)}
            />
            <div className="flex flex-col gap-2">
              <label className="text-sm font-medium">Title text</label>
              <Input
                value={settings.titleText}
                onChange={(e) => set("titleText", e.target.value)}
                placeholder={baseName || "Track title"}
                maxLength={80}
                aria-label="Title text"
                disabled={!settings.showTitle}
              />
            </div>
            <ToggleRow
              label="Show artist"
              description="Turn off for just one big song-name box"
              checked={settings.showArtist}
              onChange={(v) => set("showArtist", v)}
            />
            <div className="flex flex-col gap-2">
              <label className="text-sm font-medium">Artist text</label>
              <Input
                value={settings.artistText}
                onChange={(e) => set("artistText", e.target.value)}
                placeholder="Artist name"
                maxLength={80}
                aria-label="Artist text"
                disabled={!settings.showArtist}
              />
            </div>
            <SelectRow<TextFont>
              label="Font"
              value={settings.font}
              onChange={(v) => set("font", v)}
              options={FONT_OPTIONS.map((f) => ({ value: f.value, label: f.label }))}
            />
            <SliderRow
              label="Title size"
              value={settings.titleScale}
              min={0.4}
              max={3}
              step={0.05}
              onChange={(v) => set("titleScale", v)}
              format={(v) => `${v.toFixed(2)}×`}
            />
            <SliderRow
              label="Artist size"
              value={settings.artistScale}
              min={0.4}
              max={3}
              step={0.05}
              onChange={(v) => set("artistScale", v)}
              format={(v) => `${v.toFixed(2)}×`}
              disabled={!settings.showArtist}
            />
            <ToggleRow
              label="ALL CAPS"
              checked={settings.textUppercase}
              onChange={(v) => set("textUppercase", v)}
            />
            <ColorRow label="Text color" value={settings.textColor} onChange={(v) => set("textColor", v)} />
            <SelectRow<TextAlign>
              label="Text alignment"
              value={settings.align}
              onChange={(v) => set("align", v)}
              options={[
                { value: "center", label: "Center" },
                { value: "left", label: "Left" },
                { value: "right", label: "Right" },
              ]}
            />
            <div className="flex flex-col gap-2">
              <label className="text-sm font-medium">Text position</label>
              <PresetChips
                presets={TEXT_LAYOUTS.map((l) => ({
                  label: l.label,
                  apply: () => {
                    setActiveLayout(l.label);
                    setSettings((s) => l.apply(s));
                  },
                }))}
                active={activeLayout}
              />
            </div>
            <div className="flex flex-col gap-2">
              <label className="text-sm font-medium">Drag on the preview</label>
              <div className="flex flex-wrap gap-2">
                {(
                  [
                    { v: "off", label: "Off" },
                    { v: "text", label: "Move text" },
                    { v: "viz", label: "Move visualizer" },
                    { v: "freq", label: "Move bass readout" },
                  ] as { v: DragMode; label: string }[]
                ).map((o) => (
                  <Button
                    key={o.v}
                    size="sm"
                    variant={dragMode === o.v ? "default" : "outline"}
                    onClick={() => enableDrag(o.v)}
                    aria-pressed={dragMode === o.v}
                  >
                    {o.v !== "off" ? <Move className="size-3.5" /> : null}
                    {o.label}
                  </Button>
                ))}
              </div>
              <p className="text-xs text-muted-foreground">
                While a move mode is on, drag anywhere on the canvas — click-to-seek
                comes back when you switch it off.
              </p>
            </div>
            <ToggleRow
              label="Show progress bar"
              description="Thin bar at the bottom that fills with the track"
              checked={settings.showProgress}
              onChange={(v) => set("showProgress", v)}
            />
                </TabsContent>

                {/* ---------------- live bass readout ---------------- */}
                <TabsContent value="bass" className="mt-5 flex flex-col gap-5">
            <ToggleRow
              label="Show live bass frequency"
              description="Just the number — the exact Hz your bass is playing, live"
              checked={settings.showFreq}
              onChange={(v) => set("showFreq", v)}
            />
            {bassDetecting ? (
              <p className="text-xs text-muted-foreground animate-pulse">
                Detecting your track's bassline… the readout starts once it's
                ready.
              </p>
            ) : null}
            <SelectRow<FreqStyle>
              label="Readout style"
              value={settings.freqStyle}
              onChange={(v) => set("freqStyle", v)}
              options={[
                { value: "plain", label: "Plain text" },
                { value: "glow", label: "Glowing — pulses with the bass" },
                { value: "box", label: "Boxed — glass panel" },
                { value: "bar", label: "Boxed + level bar" },
              ]}
            />
            <SelectRow<TextFont>
              label="Readout font"
              value={settings.freqFont}
              onChange={(v) => set("freqFont", v)}
              options={FONT_OPTIONS.map((f) => ({ value: f.value, label: f.label }))}
            />
            <SelectRow<string>
              label="Decimals"
              value={String(settings.freqDecimals)}
              onChange={(v) =>
                set("freqDecimals", (Number(v) || 0) as 0 | 1 | 2)
              }
              options={[
                { value: "0", label: "Whole number — 31" },
                { value: "1", label: "One decimal — 31.2" },
                { value: "2", label: "Two decimals — 31.24" },
              ]}
            />
            <SliderRow
              label="Readout size"
              value={settings.freqScale}
              min={0.4}
              max={3}
              step={0.05}
              onChange={(v) => set("freqScale", v)}
              format={(v) => `${v.toFixed(2)}×`}
              disabled={!settings.showFreq}
            />
            <ColorRow
              label="Readout color"
              value={settings.freqColor}
              onChange={(v) => set("freqColor", v)}
              disabled={!settings.showFreq}
            />
            <div className="flex flex-col gap-2">
              <label className="text-sm font-medium">Readout position</label>
              <PresetChips
                presets={FREQ_LAYOUTS.map((l) => ({
                  label: l.label,
                  apply: () => {
                    setActiveFreqLayout(l.label);
                    set("freqPos", l.pos);
                  },
                }))}
                active={activeFreqLayout}
              />
              <p className="text-xs text-muted-foreground">
                Or pick “Move bass readout" in the drag controls and drop it
                anywhere on the preview.
              </p>
            </div>
                </TabsContent>

                {/* ---------------- shape, motion & center art ---------------- */}
                <TabsContent value="shape" className="mt-5 flex flex-col gap-5">
            {barLike ? (
              <>
                <SliderRow
                  label={
                    settings.preset === "radial" ? "Bars in the ring" : "Number of bars"
                  }
                  value={settings.barCount}
                  min={8}
                  max={settings.preset === "radial" ? 240 : 200}
                  step={1}
                  onChange={(v) => set("barCount", Math.round(v))}
                  format={(v) => `${Math.round(v)}`}
                />
                <SliderRow
                  label="Bar gap"
                  value={settings.barGap}
                  min={0}
                  max={0.8}
                  step={0.01}
                  onChange={(v) => set("barGap", v)}
                  format={(v) => `${Math.round(v * 100)}%`}
                />
                <ToggleRow
                  label="Rounded bars"
                  checked={settings.roundedBars}
                  onChange={(v) => set("roundedBars", v)}
                />
              </>
            ) : ringStyle ? (
              <>
                {settings.preset === "halo" ? (
                  <SliderRow
                    label="Ring detail"
                    value={settings.barCount}
                    min={24}
                    max={160}
                    step={4}
                    onChange={(v) => set("barCount", Math.round(v))}
                    format={(v) => `${Math.round(v)} points`}
                    hint="More points = smoother ring"
                  />
                ) : null}
                <SliderRow
                  label={settings.preset === "ripple" ? "Halo spread" : "Ring spread"}
                  value={settings.haloSpread}
                  min={0.04}
                  max={0.3}
                  step={0.01}
                  onChange={(v) => set("haloSpread", v)}
                  format={(v) => `${Math.round(v * 100)}%`}
                  hint="How thick the reacting ring can get"
                />
                {settings.preset === "halo" || settings.preset === "vinyl" ? (
                  <SliderRow
                    label="Edge line"
                    value={settings.lineWidth}
                    min={0}
                    max={8}
                    step={0.5}
                    onChange={(v) => set("lineWidth", v)}
                    format={(v) => (v < 0.05 ? "Off" : `${v.toFixed(1)} px`)}
                    hint="Stroke along the outer edge of the ring"
                  />
                ) : null}
              </>
            ) : settings.preset === "freq-wave" || settings.preset === "wave" ? (
              <SliderRow
                label="Line width"
                value={settings.lineWidth}
                min={1}
                max={14}
                step={0.5}
                onChange={(v) => set("lineWidth", v)}
                format={(v) => `${v.toFixed(1)} px`}
              />
            ) : null}
            {settings.preset === "freq-wave" ? (
              <ToggleRow
                label="Fill the wave"
                description="Semi-transparent fill under both curves"
                checked={settings.fillWave}
                onChange={(v) => set("fillWave", v)}
              />
            ) : null}
            {settings.preset === "radial" ? (
              <SliderRow
                label="Rotation speed"
                value={settings.rotateSpeed}
                min={0}
                max={2}
                step={0.05}
                onChange={(v) => set("rotateSpeed", v)}
                format={(v) => `${v.toFixed(2)}×`}
              />
            ) : null}
            {ringStyle ? (
              <SliderRow
                label={
                  settings.preset === "vinyl"
                    ? "Spin speed"
                    : settings.preset === "ripple"
                      ? "Ripple speed"
                      : "Spin"
                }
                value={settings.rotateSpeed}
                min={settings.preset === "ripple" ? 0.2 : 0}
                max={settings.preset === "ripple" ? 3 : 2}
                step={0.05}
                onChange={(v) => set("rotateSpeed", v)}
                format={(v) => `${v.toFixed(2)}×`}
                hint={
                  settings.preset === "ripple"
                    ? "How fast the rings expand outward"
                    : undefined
                }
              />
            ) : null}
            <SliderRow
              label="Sensitivity"
              value={settings.sensitivity}
              min={0.4}
              max={3}
              step={0.05}
              onChange={(v) => set("sensitivity", v)}
              format={(v) => `${v.toFixed(2)}×`}
              hint="How hard the music drives the visuals"
            />
            <SliderRow
              label="Smoothing"
              value={settings.smoothing}
              min={0}
              max={0.95}
              step={0.05}
              onChange={(v) => set("smoothing", v)}
              format={(v) => `${Math.round(v * 100)}%`}
              hint="Higher = calmer, more fluid motion"
            />

            <div className="flex flex-col gap-5 border-t pt-5">
              <div>
                <p className="text-sm font-semibold">Center art</p>
                <p className="mt-0.5 text-xs text-muted-foreground">
                  {hasCenterArt
                    ? "Your photo right in the middle — inside the ring, the halo or on the record."
                    : "Used by the circular styles (Ring, Halo, Vinyl, Ripples) and the “Album art (blurred)” background."}
                </p>
              </div>
              <ImageUploadRow
              label="Artwork image"
              hasImage={!!settings.centerImage}
              onPick={(url) => set("centerImage", url)}
              onClear={() => set("centerImage", null)}
              hint="Album cover, logo, photo — anything"
            />
            <SliderRow
              label="Art size"
              value={settings.centerSize}
              min={0.08}
              max={0.45}
              step={0.01}
              onChange={(v) => set("centerSize", v)}
              format={(v) => `${Math.round(v * 100)}%`}
            />
            <SliderRow
              label="Corner roundness"
              value={settings.centerRound}
              min={0}
              max={1}
              step={0.05}
              onChange={(v) => set("centerRound", v)}
              format={(v) => (v < 0.05 ? "Square" : v > 0.95 ? "Circle" : `${Math.round(v * 100)}%`)}
            />
            </div>
                </TabsContent>
              </Tabs>
            </CardContent>
          </Card>
        </div>

        {/* ------------------ right column ------------------ */}
        <div className="flex flex-col gap-6">
          <ControlsCard
            title="Live preview"
            description={
              dragMode === "off"
                ? "Click the canvas to seek. Every setting applies instantly."
                : `Drag mode: ${
                    dragMode === "text"
                      ? "text"
                      : dragMode === "viz"
                        ? "visualizer"
                        : "bass readout"
                  } — drag anywhere on the canvas to place it.`
            }
          >
            <div className="overflow-hidden rounded-lg border bg-black">
              <canvas
                ref={canvasRef}
                onClick={seek}
                onPointerDown={(e) => {
                  if (dragMode === "off") return;
                  draggingRef.current = true;
                  e.currentTarget.setPointerCapture(e.pointerId);
                  dragTo(e);
                }}
                onPointerMove={(e) => {
                  if (draggingRef.current) dragTo(e);
                }}
                onPointerUp={(e) => {
                  draggingRef.current = false;
                  try {
                    e.currentTarget.releasePointerCapture(e.pointerId);
                  } catch {
                    /* pointer already released */
                  }
                }}
                onPointerCancel={() => {
                  draggingRef.current = false;
                }}
                className="block w-full"
                style={{
                  aspectRatio: `${dims.w} / ${dims.h}`,
                  touchAction: dragMode === "off" ? "auto" : "none",
                  cursor: dragMode === "off" ? "pointer" : "grab",
                }}
                aria-label="Visualizer live preview"
              />
            </div>
            <div className="flex items-center gap-3">
              <Button onClick={togglePlay} size="icon" aria-label={playing ? "Pause" : "Play"}>
                {playing ? <Pause className="size-4" /> : <Play className="size-4" />}
              </Button>
              <Button
                onClick={restart}
                size="icon"
                variant="outline"
                aria-label="Restart from the beginning"
              >
                <RotateCcw className="size-4" />
              </Button>
              <span className="font-mono text-sm tabular-nums text-muted-foreground">
                {formatTime(position)} / {formatTime(duration)}
              </span>
              <span className="ml-auto rounded-md bg-muted px-2 py-0.5 font-mono text-xs text-muted-foreground">
                {dims.w}×{dims.h}
              </span>
            </div>
          </ControlsCard>

          <ControlsCard
            title="Video export"
            description="Rendered in real time with the music — keep this tab visible while it records."
          >
            <SelectRow<VizFormat>
              label="Format"
              value={settings.format}
              onChange={(v) => set("format", v)}
              options={[
                { value: "16:9", label: "16:9 — YouTube" },
                { value: "9:16", label: "9:16 — TikTok / Shorts / Reels" },
                { value: "1:1", label: "1:1 — Square post" },
                { value: "4:5", label: "4:5 — Instagram feed" },
              ]}
            />
            <SelectRow<string>
              label="Resolution"
              value={settings.res720 ? "720" : "1080"}
              onChange={(v) => set("res720", v === "720")}
              options={[
                { value: "1080", label: "1080p (Full HD)" },
                { value: "720", label: "720p (faster, smaller file)" },
              ]}
            />
            <SelectRow<string>
              label="Frame rate"
              value={String(settings.fps)}
              onChange={(v) => set("fps", v === "60" ? 60 : 30)}
              options={[
                { value: "60", label: "60 fps" },
                { value: "30", label: "30 fps" },
              ]}
            />
            <SelectRow<string>
              label="Export length"
              value={String(settings.exportLength)}
              onChange={(v) =>
                set(
                  "exportLength",
                  v === "full" ? "full" : (Number(v) as 15 | 30 | 60)
                )
              }
              options={[
                { value: "full", label: "Full track" },
                { value: "15", label: "First 15 seconds" },
                { value: "30", label: "First 30 seconds" },
                { value: "60", label: "First 60 seconds" },
              ]}
            />
            <SliderRow
              label="Video quality"
              value={settings.bitrateMbps}
              min={4}
              max={32}
              step={2}
              onChange={(v) => set("bitrateMbps", Math.round(v))}
              format={(v) => `${Math.round(v)} Mbps`}
              hint="Higher = better quality, bigger file"
            />

            {exportState.running ? (
              <div className="flex flex-col gap-3">
                <div className="flex items-center justify-between text-sm text-muted-foreground">
                  <span className="flex items-center gap-2">
                    <Film className="size-4 animate-pulse text-primary" />
                    Rendering… {Math.round(exportState.progress * 100)}%
                  </span>
                  <Button
                    variant="outline"
                    size="sm"
                    onClick={() => {
                      cancelExportRef.current = true;
                    }}
                  >
                    <Square className="size-3.5" />
                    Cancel
                  </Button>
                </div>
                <div className="h-2 overflow-hidden rounded-full bg-muted">
                  <div
                    className="h-full rounded-full bg-primary transition-[width]"
                    style={{ width: `${exportState.progress * 100}%` }}
                  />
                </div>
              </div>
            ) : (
              <Button onClick={() => void exportVideo()} className="w-full" size="lg">
                <Clapperboard className="size-4" />
                Export video
              </Button>
            )}
          </ControlsCard>

          <ControlsCard title="Output summary">
            <StatRow label="Resolution" value={`${dims.w} × ${dims.h}`} />
            <StatRow label="Frame rate" value={`${settings.fps} fps`} />
            <StatRow
              label="Length"
              value={
                settings.exportLength === "full"
                  ? formatTime(duration)
                  : formatTime(Math.min(duration, Number(settings.exportLength)))
              }
            />
            <StatRow
              label="Format"
              value={exportFmt.label || "—"}
              accent
            />
          </ControlsCard>

          <InfoBanner>
            Export records in real time, so a 3-minute song takes 3 minutes —
            and the tab needs to stay visible while it renders. Your browser
            records {exportFmt.label || "WebM"}{exportFmt.opus
              ? " — audio plays in Chrome, Android, VLC and on YouTube/TikTok uploads; some Apple players may not play Opus sound"
              : " — universal compatibility, plays and edits everywhere"}.
          </InfoBanner>
        </div>
      </ToolGrid>
    </ToolPage>
  );
}
