// The page side of test/e2e/devices-sync.e2e.mjs: runs the real sync code (src/lib/device-sync.ts) in a browser, with the backend calls stubbed.
import { syncAsInitiator, syncAsResponder, Mailbox, type SyncContext } from '../../src/lib/device-sync.ts';
import { collectOwn } from '../../src/lib/pair.ts';
import { OWN } from '../../src/lib/banner.svelte.ts';
import { parseSyncLine } from '../../src/core/devices-wire.ts';

declare global { interface Window { __signal: (line: string) => Promise<boolean>; h: unknown } }

let mailbox: Mailbox | null = null;
const progress: string[] = [];
let options = { enabled: true, profile: true, friends: true, friendCards: true, addons: true, servers: false };
const ctxFor = (id: string): SyncContext => ({
  options, id, identityId: 'id1', name: 'Other', mailbox: (mailbox = new Mailbox()),
  send: line => window.__signal(JSON.stringify(line)),
  progress: p => { if (progress.at(-1) !== p.stage) progress.push(p.stage); }
});

let result: unknown = null, failure = '';
const h = {
  progress,
  async setSlot(slot: 'avatar' | 'banner' | 'card' | 'profile', kind: 'color' | 'png', value: string, at: number) {
    await OWN[slot].loaded;
    if (kind === 'color') await OWN[slot].set({ kind: 'color', color: value }, at);
    else { const blob = await (await fetch(value)).blob(); await OWN[slot].set({ kind: 'file', blob, mime: 'image/png' }, at); }
  },
  async clearSlot(slot: 'avatar' | 'banner' | 'card' | 'profile', at: number) { await OWN[slot].loaded; await OWN[slot].set(null, at); },
  async slot(slot: 'avatar' | 'banner' | 'card' | 'profile') {
    await OWN[slot].loaded;
    const v = OWN[slot].value;
    return { at: OWN[slot].updatedAt, kind: v?.kind ?? 'none', color: v?.kind === 'color' ? v.color : '', size: v?.kind === 'file' ? v.blob.size : 0 };
  },
  async own() { return collectOwn(); },
  start(role: 'initiator' | 'responder', id: string, offer?: string) {
    result = null; failure = '';
    const run = role === 'initiator' ? syncAsInitiator(ctxFor(id)) : syncAsResponder(ctxFor(id), offer!);
    run.then(r => { result = r; }, e => { failure = (e as Error).message; });
  },
  // A setup line from the other page
  deliver(raw: string) {
    const line = parseSyncLine(raw);
    if (!line) return;
    if (line.sync === 'offer') h.start('responder', line.id, line.sdp);
    else mailbox?.push(line);
  },
  setOptions(o: typeof options) { options = o; },
  reset() { result = null; failure = ''; },
  outcome: () => ({ result, failure })
};
(window as unknown as { h: typeof h }).h = h;
document.title = 'ready';
