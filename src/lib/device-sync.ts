// Syncing two linked devices (Settings > Devices > Sync). Both pages do it; the backends only carry the setup lines.
//
// The page that pressed Sync makes a WebRTC offer and sends it through the permanent connection between the two devices
// (electron/devices-core.ts); the other page answers the same way. Then both send each other the same kind of text over the data channel:
//   { v: 1, own: my profile card (avatar, banner, profile card, user card, each with the time it was last changed), friends: the friend bundle of the identity,
//     addons: the torrent providers and the updates provider, each with the time it was last changed, removals included,
//     servers: the saved servers, each with the time it was last saved, removals included, and groups: the saved groups of the identity (lib/servers-sync.ts) }
// and each adds what the other has that it has not (lib/pair.ts: applyOwn 'merge', and the friend bundle, which only adds). So what is new on either
// device ends up on the other, whichever was the older one. Nothing is deleted by a sync, except a profile picture that was removed on purpose
// on the device that changed it last. At the end each says what it did, and both wait for that before the connection goes.
import { native } from './native.ts';
import { rtcConfig, gathered } from './ice.ts';
import { channel, opened, sendText, textPipe, collectOwn, applyOwn, errorText } from './pair.ts';
import type { SyncLine, SyncOptions } from '../core/devices-wire.ts';
import { collectAddons, applyAddons, addonsCount } from './addons-sync.ts';
import { collectServersGroups, applyServersGroups } from './servers-sync.ts';

// What a sync did on one device
// addons: how many torrent providers were added or removed, and the updates provider if it changed
// servers, groups: how many saved servers and saved groups were added, changed or removed
export interface SyncChange { profile: number; friends: number; pictures: number; removed: number; addons: number; servers: number; groups: number }
export interface SyncResult {
  // What this device received and saved
  here: SyncChange & { skipped: string[]; removedKeys: string[] };
  // What the other device said it received and saved
  there: SyncChange;
}
export type SyncProgress = { stage: 'connecting' | 'preparing' | 'exchanging' | 'saving' | 'waiting' | 'done'; done: number; total: number };

export const noChange = (c: SyncChange) => !c.profile && !c.friends && !c.pictures && !c.removed && !c.addons && !c.servers && !c.groups;

// What the other page says through the setup lines, waited for by the sync that is running
export class Mailbox {
  private lines: SyncLine[] = [];
  private wake: (() => void) | null = null;
  private closed = '';
  push(line: SyncLine): void { this.lines.push(line); this.wake?.(); }
  close(why: string): void { this.closed ||= why; this.wake?.(); }
  async answer(ms: number): Promise<string> {
    const end = Date.now() + ms;
    for (;;) {
      const i = this.lines.findIndex(l => l.sync === 'answer' || l.sync === 'busy' || l.sync === 'no');
      if (i >= 0) {
        const l = this.lines.splice(i, 1)[0]!;
        if (l.sync === 'answer') return l.sdp;
        const why = (l as { why?: string }).why;
        throw new Error(l.sync === 'busy' ? 'The other device is syncing with something else right now. Try again in a moment.' : `The other device can not sync this identity${why ? ` (${why})` : ''}.`);
      }
      if (this.closed) throw new Error(this.closed);
      const left = end - Date.now();
      if (left <= 0) throw new Error('The other device did not answer. Is Libertad open on it?');
      await new Promise<void>(resolve => {
        const t = setTimeout(resolve, left);
        this.wake = () => { clearTimeout(t); resolve(); };
      });
      this.wake = null;
    }
  }
}

export interface SyncContext {
  id: string;
  // The identity on this device that the two devices share (matched by certificate fingerprint)
  identityId: string;
  // Sends a setup line to the other device through the permanent connection; false when it is not connected
  send: (line: SyncLine) => Promise<boolean>;
  mailbox: Mailbox;
  progress: (p: SyncProgress) => void;
  // What to call the other device in messages
  name: string;
  // What this device takes part in (what it sends and what it uses)
  options: SyncOptions;
}

// What this device has to give: its profile card, the friends of the identity with their avatars and cards, its add-ons, and its servers and groups
async function collect(identityId: string, o: SyncOptions): Promise<string> {
  return JSON.stringify({
    v: 1,
    ...(o.profile && { own: await collectOwn() }),
    ...(o.friends && { friends: await native!.identities.exportBundle(identityId, o.friendCards, true) }),
    ...(o.addons && { addons: collectAddons() }),
    ...(o.servers && await collectServersGroups(identityId, true))
  });
}

// Adds what came. Friends and friend pictures are only ever added; my own profile, the add-ons and the saved servers are merged by time (the newest
// change of each item wins, a removal included); saved groups are added, and removed when they were removed there later than they were joined here.
async function apply(identityId: string, text: string, o: SyncOptions): Promise<SyncResult['here']> {
  let p: { own?: unknown; friends?: unknown; addons?: unknown; servers?: unknown; groups?: unknown };
  try { p = JSON.parse(text); } catch { throw new Error('What arrived was damaged.'); }
  const here: SyncResult['here'] = { profile: 0, friends: 0, pictures: 0, removed: 0, addons: 0, servers: 0, groups: 0, skipped: [], removedKeys: [] };
  if (o.profile && p?.own) here.profile = await applyOwn(p.own, 'merge');
  if (o.addons && p?.addons) here.addons = addonsCount(await applyAddons(p.addons));
  if (o.servers && (p?.servers !== undefined || typeof p?.groups === 'string')) {
    const r = await applyServersGroups(identityId, p);
    here.servers = r.servers;
    here.groups = r.groups;
  }
  if (o.friends && typeof p?.friends === 'string') {
    let bundle = p.friends;
    if (!o.friendCards) {
      // Only the friends: their pictures and cards are left out of what is used
      try { const b = JSON.parse(bundle); b.profiles = {}; delete b.unsent; bundle = JSON.stringify(b); } catch { throw new Error('What arrived was damaged.'); }
    }
    const r = await native!.identities.importBundle(identityId, bundle);
    here.friends = r.added;
    here.pictures = r.pictures;
    here.removed = r.removed;
    here.removedKeys = r.removedKeys;
    here.skipped = r.skipped;
  }
  return here;
}

const MESSAGE_WAIT = 120_000;

// Both ends, once the data channel is open
async function exchange(ctx: SyncContext, dc: RTCDataChannel, pipe: ReturnType<typeof textPipe>): Promise<SyncResult> {
  ctx.progress({ stage: 'preparing', done: 0, total: 0 });
  const mine = await collect(ctx.identityId, ctx.options);
  let sent = 0, sentTotal = new TextEncoder().encode(mine).length, got = 0, gotTotal = 0;
  const report = () => ctx.progress({ stage: 'exchanging', done: sent + got, total: sentTotal + gotTotal });
  report();
  const sending = sendText(dc, mine, (s, t) => { sent = s; sentTotal = t; report(); });
  const incoming = pipe.next(MESSAGE_WAIT, (g, t) => { got = g; gotTotal = t; report(); });
  // Whichever fails first ends it; the other is not waited for
  sending.catch(() => {});
  incoming.catch(() => {});
  const [theirs] = await Promise.all([incoming, sending]);
  ctx.progress({ stage: 'saving', done: 1, total: 1 });
  let here: SyncResult['here'];
  try {
    here = await apply(ctx.identityId, theirs, ctx.options);
  } catch (e) {
    try { await sendText(dc, JSON.stringify({ error: errorText(e) })); } catch { /* gone already */ }
    throw e;
  }
  await sendText(dc, JSON.stringify({ ok: true, did: { profile: here.profile, friends: here.friends, pictures: here.pictures, removed: here.removed, addons: here.addons, servers: here.servers, groups: here.groups } }));
  ctx.progress({ stage: 'waiting', done: 1, total: 1 });
  const ack = JSON.parse(await pipe.next(MESSAGE_WAIT)) as { ok?: boolean; error?: string; did?: Partial<SyncChange> };
  if (ack.ok !== true) throw new Error(String(ack.error ?? 'The other device could not use the data.').slice(0, 200));
  const n = (v: unknown) => (Number.isInteger(v) && (v as number) >= 0 ? (v as number) : 0);
  ctx.progress({ stage: 'done', done: 1, total: 1 });
  return { here, there: { profile: n(ack.did?.profile), friends: n(ack.did?.friends), pictures: n(ack.did?.pictures), removed: n(ack.did?.removed), addons: n(ack.did?.addons), servers: n(ack.did?.servers), groups: n(ack.did?.groups) } };
}

async function finish(pc: RTCPeerConnection | null, ok: boolean): Promise<void> {
  // Let the last message out before the connection goes
  await new Promise(r => setTimeout(r, ok ? 500 : 100));
  pc?.close();
}

// The device whose Sync button was pressed
export async function syncAsInitiator(ctx: SyncContext): Promise<SyncResult> {
  let pc: RTCPeerConnection | null = null;
  let ok = false;
  try {
    ctx.progress({ stage: 'connecting', done: 0, total: 0 });
    pc = new RTCPeerConnection(await rtcConfig());
    const dc = channel(pc, 'sync');
    const pipe = textPipe(dc);
    await pc.setLocalDescription(await pc.createOffer());
    await gathered(pc);
    if (!(await ctx.send({ sync: 'offer', id: ctx.id, sdp: pc.localDescription!.sdp }))) throw new Error(`${ctx.name} is not connected right now.`);
    const sdp = await ctx.mailbox.answer(30_000);
    await pc.setRemoteDescription({ type: 'answer', sdp });
    await opened(dc, 30_000);
    const result = await exchange(ctx, dc, pipe);
    ok = true;
    return result;
  } catch (e) {
    throw new Error(errorText(e));
  } finally {
    await finish(pc, ok);
  }
}

// The other device: answers an offer that came through the permanent connection
export async function syncAsResponder(ctx: SyncContext, offer: string): Promise<SyncResult> {
  let pc: RTCPeerConnection | null = null;
  let ok = false;
  try {
    ctx.progress({ stage: 'connecting', done: 0, total: 0 });
    pc = new RTCPeerConnection(await rtcConfig());
    const dc = channel(pc, 'sync');
    const pipe = textPipe(dc);
    await pc.setRemoteDescription({ type: 'offer', sdp: offer });
    await pc.setLocalDescription(await pc.createAnswer());
    await gathered(pc);
    if (!(await ctx.send({ sync: 'answer', id: ctx.id, sdp: pc.localDescription!.sdp }))) throw new Error(`${ctx.name} is not connected right now.`);
    await opened(dc, 30_000);
    const result = await exchange(ctx, dc, pipe);
    ok = true;
    return result;
  } catch (e) {
    throw new Error(errorText(e));
  } finally {
    await finish(pc, ok);
  }
}
