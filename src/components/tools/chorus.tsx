"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import {
  ToolPage,
  ToolGrid,
  ControlsCard,
  AdvancedCard,
  SliderRow,
  PresetChips,
  StatRow,
  InfoBanner,
  LiveStatus,
  useLivePreview,
} from "@/components/tool-ui";
import { ABPlayer } from "@/components/ab-player";
import { DownloadPanel } from "@/components/download-panel";
import { useAudioStore } from "@/store/audio";
import { useProcessor } from "@/hooks/use-processor";
import { chorusChannels } from "@/lib/audio/fx";
import { gainToDb, truePeak } from "@/lib/audio/dsp";
import { formatDb } from "@/lib/audio/engine";

interface ChorusInfo {
  peakDb: number;
  stereoized: boolean;
}

interface ChorusSettings {
  rateHz: number;
  depthMs: number;
  delayMs: number;
  spread: number;
  mix: number;
}

export default function ChorusTool() {
  const { channels, fs } = useAudioStore();
  const proc = useProcessor<ChorusInfo>("chorus");

  const [rateHz, setRateHz] = useState(1.2);
  const [depthMs, setDepthMs] = useState(5);
  const [delayMs, setDelayMs] = useState(14);
  const [spread, setSpread] = useState(1);
  const [mix, setMix] = useState(0.7);
  const [activePreset, setActivePreset] = useState<string | undefined>();

  const settings: ChorusSettings = useMemo(
    () => ({ rateHz, depthMs, delayMs, spread, mix }),
    [rateHz, depthMs, delayMs, spread, mix]
  );

  const apply = useCallback(
    (s: ChorusSettings) => {
      if (!channels) return;
      void proc.run(async (report) => {
        await report(0.6, "Layering the chorus");
        const out = chorusChannels(channels, fs, s);
        const info: ChorusInfo = {
          peakDb: gainToDb(truePeak(out)),
          stereoized: channels.length < 2,
        };
        await report(1);
        return { channels: out, info };
      });
    },
    [channels, fs, proc]
  );

  useEffect(() => {
    proc.reset();
  }, [channels, proc.reset]);

  useLivePreview(channels, settings, apply, 250);

  const presets = [
    {
      label: "Subtle widen",
      apply: () => {
        setRateHz(0.4);
        setDepthMs(2.5);
        setDelayMs(10);
        setSpread(1);
        setMix(0.4);
        setActivePreset("Subtle widen");
      },
    },
    {
      label: "Classic 80s",
      apply: () => {
        setRateHz(1.2);
        setDepthMs(5);
        setDelayMs(14);
        setSpread(1);
        setMix(0.7);
        setActivePreset("Classic 80s");
      },
    },
    {
      label: "Deep sea",
      apply: () => {
        setRateHz(0.25);
        setDepthMs(10);
        setDelayMs(24);
        setSpread(0.7);
        setMix(0.85);
        setActivePreset("Deep sea");
      },
    },
  ];

  const info = proc.result?.info;

  return (
    <ToolPage toolId="chorus">
      <ToolGrid>
        <div className="flex flex-col gap-6">
        <ControlsCard
          title="Chorus settings"
          description="A modulated delay layer — thick, swirling, wider-than-speakers chorus."
        >
          <PresetChips presets={presets} active={activePreset} />
          <SliderRow
            label="Rate"
            value={rateHz}
            min={0.1}
            max={6}
            step={0.05}
            onChange={(v) => {
              setRateHz(Math.round(v * 20) / 20);
              setActivePreset(undefined);
            }}
            format={(v) => `${v.toFixed(2)} Hz`}
            hint="How fast the swirl moves"
          />
          <SliderRow
            label="Depth"
            value={depthMs}
            min={0.5}
            max={12}
            step={0.1}
            onChange={(v) => {
              setDepthMs(Math.round(v * 10) / 10);
              setActivePreset(undefined);
            }}
            format={(v) => `${v.toFixed(1)} ms`}
            hint="How far the delay sweeps"
          />
          <SliderRow
            label="Mix"
            value={mix}
            min={0}
            max={1}
            step={0.05}
            onChange={(v) => {
              setMix(v);
              setActivePreset(undefined);
            }}
            format={(v) => `${Math.round(v * 100)}% wet`}
            hint="Blend the chorus layer under the clean track"
          />
          <LiveStatus
            running={proc.isRunning}
            progress={proc.progress}
            stage={proc.stage}
          />
        </ControlsCard>

        <AdvancedCard title="Advanced" description="Base delay and stereo spread">
          <SliderRow
            label="Base delay"
            value={delayMs}
            min={3}
            max={30}
            log
            onChange={(v) => {
              setDelayMs(Math.round(v));
              setActivePreset(undefined);
            }}
            format={(v) => `${Math.round(v)} ms`}
            hint="Shorter = tighter, longer = dreamier"
          />
          <SliderRow
            label="Stereo spread"
            value={spread}
            min={0}
            max={1}
            step={0.05}
            onChange={(v) => {
              setSpread(v);
              setActivePreset(undefined);
            }}
            format={(v) =>
              v < 0.05 ? "Mono" : `${Math.round(v * 100)}%`
            }
            hint="Offsets the sweep between left and right"
          />
        </AdvancedCard>
        </div>

        <div className="flex flex-col gap-6">
          <ABPlayer
            original={channels!}
            processed={proc.result?.channels ?? null}
            fs={fs}
            hint="Live preview — keep it playing while you tweak, the track updates itself"
          />
          {proc.error ? (
            <InfoBanner variant="warn">{proc.error}</InfoBanner>
          ) : null}
          {info ? (
            <ControlsCard title="Output analysis">
              <StatRow label="Output peak" value={formatDb(info.peakDb)} accent />
              {info.stereoized ? (
                <StatRow
                  label="Channels"
                  value="Mono in → stereo out"
                />
              ) : null}
            </ControlsCard>
          ) : (
            <InfoBanner>
              <strong>Instant width:</strong> the chorus layers a copy of
              your track on a short, constantly sweeping delay — the pitch
              wobble between the copies is the classic 80s shimmer. Mono
              files come out full stereo automatically.
            </InfoBanner>
          )}
          {proc.result ? (
            <DownloadPanel
              channels={proc.result.channels}
              fs={fs}
              toolId="chorus"
              stale={proc.isRunning}
            />
          ) : null}
        </div>
      </ToolGrid>
    </ToolPage>
  );
}
