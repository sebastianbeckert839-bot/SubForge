"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import {
  ToolPage,
  ToolGrid,
  ControlsCard,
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
import { crushChannels } from "@/lib/audio/fx";
import { gainToDb, truePeak } from "@/lib/audio/dsp";
import { formatDb, formatHz } from "@/lib/audio/engine";

interface CrushInfo {
  peakDb: number;
  /** effective sample rate of the crushed layer */
  crushedRateHz: number;
}

interface CrushSettings {
  bits: number;
  divisor: number;
  mix: number;
}

export default function BitcrusherTool() {
  const { channels, fs } = useAudioStore();
  const proc = useProcessor<CrushInfo>("bitcrusher");

  const [bits, setBits] = useState(8);
  const [divisor, setDivisor] = useState(6);
  const [mix, setMix] = useState(1);
  const [activePreset, setActivePreset] = useState<string | undefined>();

  const settings: CrushSettings = useMemo(
    () => ({ bits, divisor, mix }),
    [bits, divisor, mix]
  );

  const apply = useCallback(
    (s: CrushSettings) => {
      if (!channels) return;
      void proc.run(async (report) => {
        await report(0.6, "Crushing");
        const out = crushChannels(channels, s);
        const info: CrushInfo = {
          peakDb: gainToDb(truePeak(out)),
          crushedRateHz: fs / Math.max(1, Math.round(s.divisor)),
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
      label: "Gaming console",
      apply: () => {
        setBits(6);
        setDivisor(8);
        setMix(1);
        setActivePreset("Gaming console");
      },
    },
    {
      label: "Subtle dust",
      apply: () => {
        setBits(12);
        setDivisor(2);
        setMix(0.35);
        setActivePreset("Subtle dust");
      },
    },
    {
      label: "Destroyed",
      apply: () => {
        setBits(4);
        setDivisor(16);
        setMix(1);
        setActivePreset("Destroyed");
      },
    },
  ];

  const info = proc.result?.info;

  return (
    <ToolPage toolId="bitcrusher">
      <ToolGrid>
        <div className="flex flex-col gap-6">
        <ControlsCard
          title="Crush settings"
          description="Rough bit depth and sample-rate reduction — the classic lo-fi crunch."
        >
          <PresetChips presets={presets} active={activePreset} />
          <SliderRow
            label="Bit depth"
            value={bits}
            min={4}
            max={16}
            step={1}
            onChange={(v) => {
              setBits(Math.round(v));
              setActivePreset(undefined);
            }}
            format={(v) => `${Math.round(v)} bits`}
            hint="Fewer bits = coarser, grittier steps"
          />
          <SliderRow
            label="Sample rate ÷"
            value={divisor}
            min={1}
            max={32}
            log
            onChange={(v) => {
              setDivisor(Math.max(1, Math.round(v)));
              setActivePreset(undefined);
            }}
            format={(v) => `÷ ${Math.round(v)}`}
            hint="Hold every Nth sample — the aliased retro sound"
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
            hint="Blend the crushed layer under the clean track"
          />
          <LiveStatus
            running={proc.isRunning}
            progress={proc.progress}
            stage={proc.stage}
          />
        </ControlsCard>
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
                label="Crushed layer rate"
                value={formatHz(info.crushedRateHz)}
              />
            </ControlsCard>
          ) : (
            <InfoBanner>
              <strong>Lo-fi in one pass:</strong> fewer bits make the waveform
              chunky and digital, the sample-rate divider adds the aliasing
              that old consoles and samplers were famous for. Everything
              else in your track stays untouched.
            </InfoBanner>
          )}
          {proc.result ? (
            <DownloadPanel
              channels={proc.result.channels}
              fs={fs}
              toolId="bitcrusher"
              stale={proc.isRunning}
            />
          ) : null}
        </div>
      </ToolGrid>
    </ToolPage>
  );
}
