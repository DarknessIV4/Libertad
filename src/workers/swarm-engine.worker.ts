// The worker of the swarm engine (src/lib/engine-serve.ts, src/lib/swarm-engine.ts). It has nothing of its own: the port is the worker's.
import { serve } from '../lib/engine-serve.ts';

interface Scope {
  postMessage(m: unknown, transfer?: Transferable[]): void;
  addEventListener(type: 'message', fn: (e: MessageEvent) => void): void;
}
const scope = self as unknown as Scope;

serve({
  post: (m, transfer) => scope.postMessage(m, transfer ?? []),
  onMessage: fn => scope.addEventListener('message', e => fn(e.data))
});
