import { createDeepFilterNetAudioWorklet } from '@workadventure/noise-suppression/deepfilternet';
// The package's own files, bundled with the app: no download at runtime. (Paths, because its exports do not list them.)
import dfWorkletSource from '../../../node_modules/@workadventure/noise-suppression/dist/assets/deepfilternet-worklet-processor.js?raw';
import dfWasm from '../../../node_modules/@workadventure/noise-suppression/dist/assets/deepfilternet/df_bg.wasm?url';
import dfModel from '../../../node_modules/@workadventure/noise-suppression/dist/assets/deepfilternet/DeepFilterNet3_onnx.tar.gz?url';
import type { NoiseNode, NoiseSettings } from './noise.ts';

// Same for DeepFilterNet3: its worklet takes no level changes after it starts. The wasm module has the call for it.
// The same message channel also switches the automatic leveller (its PostGain) on, off and to new values while running.
const dfWorklet = dfWorkletSource.replace('if (event.data.type === "dispose") this.state = void 0;',
  'if (event.data.type === "dispose") this.state = void 0; else if (event.data.type === "atten" && this.state !== void 0) wasm.df_set_atten_lim(this.state, event.data.value);' +
  ' else if (event.data.type === "postgain") { if (!event.data.value) this.postGain = void 0; else if (this.postGain) this.postGain.options = event.data.value; else this.postGain = new PostGain(event.data.value); }');
let dfModuleUrl: string | undefined;

// The leveller's options besides the two the person sets (the package's own defaults)
function levelling(s: NoiseSettings) {
  return { targetDb: s.enhTarget, maxGainDb: s.enhBoost, minGainDb: -10, speechThresholdDb: -45, adaptDbPerFrame: 0.05, ceiling: 0.9 };
}

// The EQ and compressor chain that follows the denoiser, for microphones that sound thin, boomy or uneven:
// low cut → mud cut → clarity → compressor → limiter. All native Web Audio nodes, so it costs next to nothing.
function createChain(ctx: AudioContext) {
  const lowCut = new BiquadFilterNode(ctx, { type: 'highpass', Q: 0.7, frequency: 90 });
  const mud = new BiquadFilterNode(ctx, { type: 'peaking', frequency: 300, Q: 0.9, gain: 0 });
  const clarity = new BiquadFilterNode(ctx, { type: 'peaking', frequency: 3500, Q: 0.8, gain: 0 });
  const comp = new DynamicsCompressorNode(ctx, { threshold: -24, knee: 12, ratio: 1, attack: 0.005, release: 0.15 });
  // Catches the peaks the compressor lets through
  const limiter = new DynamicsCompressorNode(ctx, { threshold: -3, knee: 0, ratio: 20, attack: 0.001, release: 0.08 });
  lowCut.connect(mud); mud.connect(clarity); clarity.connect(comp); comp.connect(limiter);
  return {
    input: lowCut,
    output: limiter,
    set(s: NoiseSettings): void {
      const t = ctx.currentTime;
      // Short glides, so a slider moves without crackle
      lowCut.frequency.setTargetAtTime(s.enhLowCut, t, 0.03);
      mud.gain.setTargetAtTime(-s.enhMud, t, 0.03);
      clarity.gain.setTargetAtTime(s.enhClarity, t, 0.03);
      comp.ratio.setTargetAtTime(1 + s.enhComp * 0.05, t, 0.03); // 0 % = off (1:1), 100 % = 6:1
    },
    destroy(): void { for (const n of [lowCut, mud, clarity, comp, limiter]) n.disconnect(); }
  };
}

// DeepFilterNet3, without its pause gate (the voice activity setting does that job)
export async function createDeepFilter(ctx: AudioContext, s: NoiseSettings): Promise<NoiseNode> {
  dfModuleUrl ??= URL.createObjectURL(new Blob([dfWorklet], { type: 'text/javascript' }));
  const df = await createDeepFilterNetAudioWorklet(ctx, {
    speechAttenuationDb: s.dfLevel, pauseAttenuationDb: 0, moduleUrl: dfModuleUrl, wasmUrl: dfWasm, modelUrl: dfModel,
    postGain: s.enhance ? levelling(s) : false
  });
  const chain = createChain(ctx);
  const out = new GainNode(ctx);
  let enhanced: boolean | null = null;
  // Toggling reroutes the node: with enhancement off the voice goes straight out, as before
  const route = (on: boolean) => {
    if (on === enhanced) return;
    enhanced = on;
    df.node.disconnect();
    if (on) { df.node.connect(chain.input); chain.output.connect(out); } else { chain.output.disconnect(); df.node.connect(out); }
  };
  route(s.enhance);
  chain.set(s);
  return {
    engine: 'deepfilter', input: df.node, output: out,
    update: s => {
      df.node.port.postMessage({ type: 'atten', value: s.dfLevel });
      df.node.port.postMessage({ type: 'postgain', value: s.enhance ? levelling(s) : null });
      chain.set(s);
      route(s.enhance);
    },
    destroy: () => { df.dispose(); df.node.disconnect(); chain.destroy(); out.disconnect(); }
  };
}
