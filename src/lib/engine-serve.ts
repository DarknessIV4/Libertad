// What runs inside the engine: the swarm node (core/node-bridge.ts) and, for a sharer, the encoder (frame-hub.ts). It runs in a
// worker (src/workers/swarm-engine.worker.ts) or, where no worker can be had, on the page itself (swarm-engine.ts); this is the same
// code either way, and it only knows its port.
import { NodeEngine, type Init, type Port, type ToEngine } from '../core/node-bridge.ts';
import { FrameHub, probeHub, probeReason, type HubShape, type HubStats } from './frame-hub.ts';
import type { Encoding } from '../core/swarm-caps.ts';

// What the sharer's engine says about its encoder once it is up
export interface HostInfo { enc: Encoding; hw: boolean; layers: boolean; why: string; codec: string; stats?: HubStats }

// The first message from the page
export interface Start {
  t: 'start';
  init: Init;
  // the sharer: the capture (a clone of the page's track, moved here; the page's own track when the engine runs on the page), the
  // codecs to try, and the page's clock origin (performance.timeOrigin) to stamp frames on the page's clock
  host?: { order: Encoding[]; shape: HubShape; track: MediaStreamTrack; origin: number };
}

export function serve(port: Port): void {
  let engine: NodeEngine | null = null;
  let starting = false;
  // what arrives while the engine is being made (the probe of the encoders takes a moment), in order
  const waiting: ToEngine[] = [];
  port.onMessage(async raw => {
    const m = raw as Start | ToEngine;
    if (engine) { engine.handle(m as ToEngine); return; }
    if (m.t !== 'start') { waiting.push(m); return; }
    if (starting) return;
    starting = true;
    try {
      let hub: FrameHub | null = null;
      let info: HostInfo | undefined;
      const h = m.host;
      if (m.init.role === 'host') {
        if (!h) throw new Error('no capture to encode');
        const probe = await probeHub(h.order, h.shape);
        if (!probe) { port.post({ t: 'failed', why: probeReason() || 'no encoder' }); return; }
        info = { enc: probe.enc, hw: probe.hw, layers: probe.layers, why: probe.why, codec: probe.config.codec };
        const clock = h.origin === performance.timeOrigin ? () => performance.now() : () => performance.now() + (performance.timeOrigin - h.origin);
        const e = await NodeEngine.create(port, m.init, {
          requestEncoderKey: () => hub?.keyFrame(),
          extra: () => hub?.stats(),
          idle: v => hub?.setIdle(v),
          closed: () => { hub?.close(); hub = null; }
        }, info);
        engine = e;
        hub = new FrameHub(probe, h.shape, h.track, f => { void e.node.publish(f); }, null, {}, clock);
        hub.alloc = () => e.alloc();
        hub.onOverload = why => e.overload(why ?? 'the encoder cannot keep up');
      } else {
        engine = await NodeEngine.create(port, m.init);
      }
      // what the page sent before the engine was up
      for (const w of waiting.splice(0)) engine.handle(w);
    } catch (e) {
      port.post({ t: 'failed', why: (e as Error).message || 'the engine could not start' });
    }
  });
}
