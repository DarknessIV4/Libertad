// Starts the engine (core/node-bridge.ts, lib/engine-serve.ts) in a worker, or on the page when a worker cannot be had, and gives
// the page's side of it (a NodeClient). The page's glue code does not know which of the two it got.
//
// What a worker could fail at, and what is done:
//   - the worker file does not load (a policy of the page, a build without it): an error event before it said it is ready; the
//     engine is started on the page and told again what it was told;
//   - the worker has not got what the sharer's encoder needs (no MediaStreamTrackProcessor or WebCodecs encoder in workers): it
//     says so, and the engine is started on the page, where this was always done;
//   - the track cannot be moved to a worker: the same;
//   - it stops after it was up: the sharer's swarm ends (onOverload) and the viewers go to the direct stream, as for an encoder
//     that broke.
import { NodeClient, type ClientHooks, type Init, type Port, type Ready } from '../core/node-bridge.ts';
import { serve, type HostInfo, type Start } from './engine-serve.ts';
import type { HubShape, HubStats } from './frame-hub.ts';
import type { Encoding } from '../core/swarm-caps.ts';

export interface HostStart { order: Encoding[]; shape: HubShape; track: MediaStreamTrack }

// The worker is not tried again once it failed to load (nothing changes until the app is started again)
let workerBroken = false;
// What the stats overlay says about where the engine runs
export type Where = 'worker' | 'page';

function newWorker(): Worker | null {
  try { return new Worker(new URL('../workers/swarm-engine.worker.ts', import.meta.url), { type: 'module' }); } catch { return null; }
}

function workerPort(w: Worker): Port {
  return { post: (m, t) => w.postMessage(m, t ?? []), onMessage: fn => w.addEventListener('message', e => fn(e.data)) };
}

// Two ports in one thread: what is posted on one arrives on the other in a later turn, as with a worker
function pair(): [Port, Port] {
  const h: [((m: unknown) => void) | null, ((m: unknown) => void) | null] = [null, null];
  const mk = (me: 0 | 1): Port => ({
    post: m => { queueMicrotask(() => h[1 - me]?.(m)); },
    onMessage: fn => { h[me] = fn; }
  });
  return [mk(0), mk(1)];
}

export class EngineHandle {
  readonly client: NodeClient;
  where: Where = 'worker';
  private worker: Worker | null = null;
  private clone: MediaStreamTrack | null = null;
  private init: Init;
  private host: HostStart | null;
  private hooks: ClientHooks;
  private closed = false;

  private constructor(init: Init, host: HostStart | null, hooks: ClientHooks) {
    this.init = init; this.host = host; this.hooks = hooks;
    // The client is made on a port that is replaced when the engine moves to the page
    const dead: Port = { post: () => {}, onMessage: () => {} };
    this.client = new NodeClient(dead, {
      ...hooks,
      // A sharer's engine that the worker cannot run (it says so) is started on the page; any other reason is the answer
      onFailed: why => {
        if (this.where === 'worker' && this.host && /WebCodecs|MediaStreamTrackProcessor|OffscreenCanvas|track/i.test(why)) this.workerFailed(why, true);
        else hooks.onFailed?.(why);
      }
    });
    if (workerBroken || !this.bootWorker()) this.bootPage();
  }

  // Starts an engine; `client.whenReady()` says when it is up (null: it could not be, `client.failed` says why)
  static start(init: Init, host: HostStart | null, hooks: ClientHooks = {}): EngineHandle { return new EngineHandle(init, host, hooks); }

  // The sharer's encoder: what it chose (known when ready), and its numbers
  get info(): HostInfo | undefined { return this.client.ready?.info as HostInfo | undefined; }
  hubStats(): HubStats | undefined { return (this.client.extra as HubStats | undefined) ?? this.info?.stats; }

  private message(track: MediaStreamTrack | null): Start {
    return { t: 'start', init: this.init, host: this.host && track ? { order: this.host.order, shape: this.host.shape, track, origin: performance.timeOrigin } : undefined };
  }

  private bootWorker(): boolean {
    const w = newWorker();
    if (!w) return false;
    let clone: MediaStreamTrack | null = null;
    try {
      const port = workerPort(w);
      this.client.setPort(port);
      clone = this.host ? this.host.track.clone() : null;
      port.post(this.message(clone), clone ? [clone as unknown as Transferable] : []);
    } catch {
      // the track cannot be moved, or the message could not be sent
      try { clone?.stop(); } catch { /* stopped */ }
      w.terminate();
      return false;
    }
    this.worker = w;
    this.clone = clone;
    this.where = 'worker';
    w.addEventListener('error', e => this.workerFailed(e.message || 'the worker failed'));
    w.addEventListener('messageerror', () => this.workerFailed('a message to the worker could not be read'));
    return true;
  }

  private bootPage(): void {
    this.where = 'page';
    const [a, b] = pair();
    serve(b);
    this.client.setPort(a);
    a.post(this.message(this.host?.track ?? null));
  }

  // The worker could not do it. Before it was up: the engine starts on the page, with what the client was told so far. After: ends.
  private workerFailed(why: string, saidSo = false): void {
    if (this.closed || this.where !== 'worker') return;
    const up = !!this.client.ready && !saidSo;
    this.dispose();
    if (up) { this.hooks.onOverload?.(`the engine's worker stopped: ${why}`); return; }
    // a worker that could not load is not tried again; one that only lacked the encoder's APIs is (viewers can use it)
    if (!saidSo) workerBroken = true;
    console.warn('[share] the engine runs on the page, not in a worker:', why);
    this.client.reset();
    this.bootPage();
    this.client.replay();
  }

  private dispose(): void {
    try { this.clone?.stop(); } catch { /* stopped */ }
    this.clone = null;
    this.worker?.terminate();
    this.worker = null;
  }

  setIdle(v: boolean): void { this.client.setIdle(v); }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.client.close();
    // the engine closes its encoder on the message; the worker is ended after it had time to
    const w = this.worker, clone = this.clone;
    this.worker = null; this.clone = null;
    if (w) setTimeout(() => { try { clone?.stop(); } catch { /* stopped */ } w.terminate(); }, 300);
  }
}

export type { Ready };
