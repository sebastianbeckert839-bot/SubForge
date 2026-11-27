"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import {
  ToolPage,
  ToolGrid,
  ControlsCard,
  AdvancedCard,
  SliderRow,
  SelectRow,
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
import { driveChannels, type DriveCharacter } from "@/lib/audio/fx";
import { gainToDb, limitChannels, truePeak } from "@/lib/audio/dsp";
import { formatDb } from "@/lib/audio/engine";

interface DriveInfo {
  peakDb: number;
  maxReductionDb: number;
}

interface DriveSettings {
  driveDb: number;
  character: DriveCharacter;
  toneHz: number;
  mix: number;
}

export default function DistortionTool() {
  const { channels, fs } = useAudioStore();
  const proc = useProcessor<DriveInfo>("distortion");

  const [driveDb, setDriveDb] = useState(12);
  const [character, setCharacter] = useState<DriveCharacter>("soft");
  const [toneHz, setToneHz] = useState(9000);
  const [mix, setMix] = useState(1);
  const [activePreset, setActivePreset] = useState<string | undefined>();

  const settings: DriveSettings = useMemo(
    () => ({ driveDb, character, toneHz, mix }),
    [driveDb, character, toneHz, mix]
  );

  const apply = useCallback(
    (s: DriveSettings) => {
      if (!channels) return;
      void proc.run(async (report) => {
        await report(0.4, "Shaping");
        const out = driveChannels(channels, fs, s);
        // shaped audio can get hot — keep the export clean
        await report(0.6, "Limiting");
        const stats = await limitChannels(out, fs, {
          ceilingDb: -0.3,
          lookaheadMs: 5,
          releaseMs: 90,
        });
        const info: DriveInfo = {
          peakDb: gainToDb(truePeak(out)),
          maxReductionDb: stats.maxReductionDb,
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
      label: "Warm saturation",
      apply: () => {
        setDriveDb(8);
        setCharacter("soft");
        setToneHz(8000);
        setMix(0.6);
        setActivePreset("Warm saturation");
      },
    },
    {
      label: "Crunch",
      apply: () => {
        setDriveDb(18);
        setCharacter("hard");
        setToneHz(12000);
        setMix(1);
        setActivePreset("Crunch");
      },
    },
    {
      label: "Mangled",
      apply: () => {
        setDriveDb(30);
        setCharacter("fold");
        setToneHz(9000);
        setMix(1);
        setActivePreset("Mangled");
      },
    },
  ];

  const info = proc.result?.info;

  return (
    <ToolPage toolId="distortion">
      <ToolGrid>
        <div className="flex flex-col gap-6">
        <ControlsCard
          title="Drive settings"
          description="Push the track into a waveshaper — from warm tape-style saturation to full foldback destruction."
        >
          <PresetChips presets={presets} active={activePreset} />
          <SliderRow
            label="Drive"
            value={driveDb}
            min={0}
            max={36}
            step={0.5}
            onChange={(v) => {
              setDriveDb(Math.round(v * 2) / 2);
              setActivePreset(undefined);
            }}
            format={(v) => `+${v.toFixed(1)} dB`}
            hint="How hard the signal hits the shaper"
          />
          <SelectRow<DriveCharacter>
            label="Character"
            value={character}
            onChange={(v) => {
              setCharacter(v);
              setActivePreset(undefined);
            }}
            options={[
              { value: "soft", label: "Soft — warm saturation" },
              { value: "hard", label: "Hard — square-wave clip" },
              { value: "fold", label: "Foldback — mangled reflections" },
            ]}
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
            hint="Blend the driven layer under the clean track"
          />
          <LiveStatus
            running={proc.isRunning}
            progress={proc.progress}
            stage={proc.stage}
          />
        </ControlsCard>

        <AdvancedCard title="Advanced" description="Tone of the driven layer">
          <SliderRow
            label="Tone"
            value={toneHz}
            min={500}
            max={20000}
            log
            onChange={(v) => {
              setToneHz(Math.round(v));
              setActivePreset(undefined);
            }}
            format={(v) =>
              v >= 19900 ? "Wide open" : `${(v / 1000).toFixed(1)} kHz`
            }
            hint="Rolls the harsh highs off the distortion"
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
              <StatRow
                label="Limiter max reduction"
                value={formatDb(-info.maxReductionDb)}
              />
            </ControlsCard>
          ) : (
            <InfoBanner>
              <strong>Three flavors of dirt:</strong> Soft rounds the peaks
              off like analog tape, Hard chops them flat for that classic
              crunch, Foldback reflects overshots back inward for glitchy,
              mangled textures. A look-ahead limiter keeps the export clean.
            </InfoBanner>
          )}
          {proc.result ? (
            <DownloadPanel
              channels={proc.result.channels}
              fs={fs}
              toolId="distortion"
              stale={proc.isRunning}
            />
          ) : null}
        </div>
      </ToolGrid>
    </ToolPage>
  );
}
