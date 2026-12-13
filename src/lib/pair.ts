// Handing more than an identity to another device over WebRTC (desktop: ui/IdentityQr, phone: ui/IdentityWizard).
//
// Code 5 of the QR window holds a one-time meeting point on HyperDHT. The phone joins it and starts the WebRTC connection (offer);
// the desktop answers. Only these two descriptions go through the meeting point. Everything else goes over the WebRTC data channel:
//   desktop -> phone: {"size": N}, then N bytes of JSON in pieces; phone -> desktop: the same way, with {"ok": true} or {"error": "..."}
// The JSON is { v: 1, own?: my profile card pictures and colors, friends?: the friend bundle of the identity (electron/pair-core.ts), addons?: lib/addons-sync.ts, servers? and groups?: the saved servers and saved groups (lib/servers-sync.ts),
// device?: the sending device (its device key and name) }. The phone answers {"ok": true, "device": ...} with its own, and both devices link
// each other from that (Settings > Devices, electron/devices-core.ts): the QR code that was scanned is what makes the link trustworthy.
// The same pieces (channel, sendText, collectOwn...) carry the later syncs between linked devices (lib/device-sync.ts).
import { native } from './native.ts';
import { rtcConfig, gathered } from './ice.ts';
import { OWN } from './banner.svelte.ts';
import { SLOTS, MEDIA_MIME, isBannerColor, dataMime, type Slot, type CardScope } from '../core/banner.ts';
import { takesRemote, type DeviceInfo } from '../core/devices-wire.ts';
import { textPipe, MAX_TEXT_BYTES } from '../core/text-pipe.ts';
import { collectAddons, applyAddons } from './addons-sync.ts';
import { collectServersGroups, applyServersGroups } from './servers-sync.ts';
import type { AddonsChange } from '../core/addons.ts';

export { textPipe };

// What the desktop was asked to share: my own profile card (avatar, banner, profile card and the user card shown in servers), the
// friend list of the identity, and the friends' avatars and profile cards (not their user cards), and the add-ons (torrent providers and the
// updates provider, each with the time it was last changed, so later syncs can tell which change is newest)
export interface ExtraChoice { profile: boolean; friends: boolean; cards: boolean; addons: boolean; servers: boolean }
// What the phone ended up with
export interface ExtraResult { profile: boolean; friends: number | null; pictures: number; skipped: string[]; linked: string | null; addons: AddonsChange | null; servers: number | null; groups: number | null }

const CHUNK = 16 * 1024;
const HIGH = 1024 * 1024;
const MAX_BYTES = MAX_TEXT_BYTES;
const NO_CONNECTION = 'The devices could not connect to each other. Both need to be online; on different networks a relay server (Settings) may be needed.';

// ─── Small helpers ────────────────────────────────────────────────────────────

export const toB64 = (b: Uint8Array): string => {
  let s = '';
  for (let i = 0; i < b.length; i += 0x8000) s += String.fromCharCode(...b.subarray(i, i + 0x8000));
  return btoa(s);
};
export const fromB64 = (s: string): Uint8Array => Uint8Array.from(atob(s), c => c.charCodeAt(0));
export const errorText = (e: unknown): string => (e as Error)?.message?.replace(/^Error invoking remote method '[^']+': (Error: )?/, '') || 'Something went wrong.';

type Line = Record<string, unknown>;

// What the other device says through the meeting point, as a queue that can be waited on
// onNote (the phone only): the backend says which way it is trying to reach the other device ({"status": "..."} lines)
function listen(onNote?: (text: string) => void) {
  const queue: Line[] = [];
  let closed = false;
  let wake: (() => void) | null = null;
  const off = native!.identities.onPairLine(raw => {
    if (raw === null) closed = true;
    else {
      try {
        const v = JSON.parse(raw);
        if (v && typeof v === 'object' && !Array.isArray(v)) {
          if (onNote && typeof v.status === 'string') onNote(v.status.slice(0, 120));
          else if (!('status' in v)) queue.push(v as Line);
        }
      } catch { /* not ours */ }
    }
    wake?.();
  });
  return {
    off,
    cancel() { closed = true; wake?.(); },
    async take(key: string, ms: number): Promise<Line> {
      const end = Date.now() + ms;
      for (;;) {
        const i = queue.findIndex(l => key in l);
        if (i >= 0) return queue.splice(i, 1)[0];
        if (closed) throw new Error('The other device closed the link.');
        const left = end - Date.now();
        if (left <= 0) throw new Error('The other device did not answer in time.');
        await new Promise<void>(resolve => {
          const t = setTimeout(resolve, left);
          wake = () => { clearTimeout(t); resolve(); };
        });
        wake = null;
      }
    }
  };
}

// Both sides make the same channel (negotiated), so neither has to wait for the other to announce it
export function channel(pc: RTCPeerConnection, label = 'identity'): RTCDataChannel {
  const dc = pc.createDataChannel(label, { negotiated: true, id: 0, ordered: true });
  dc.binaryType = 'arraybuffer';
  return dc;
}

export const opened = (dc: RTCDataChannel, ms: number) => new Promise<void>((resolve, reject) => {
  if (dc.readyState === 'open') return resolve();
  const t = setTimeout(() => reject(new Error(NO_CONNECTION)), ms);
  dc.addEventListener('open', () => { clearTimeout(t); resolve(); }, { once: true });
  dc.addEventListener('close', () => { clearTimeout(t); reject(new Error(NO_CONNECTION)); }, { once: true });
});

// The JSON text sent as {"size"} and then pieces. Waits when the channel's buffer is full.
export async function sendText(dc: RTCDataChannel, text: string, onProgress?: (sent: number, total: number) => void): Promise<void> {
  const bytes = new TextEncoder().encode(text);
  if (bytes.length > MAX_BYTES) throw new Error('There is too much to send. Try again without the friends\' avatars and cards.');
  dc.bufferedAmountLowThreshold = HIGH / 2;
  dc.send(JSON.stringify({ size: bytes.length }));
  for (let at = 0; at < bytes.length; at += CHUNK) {
    if (dc.bufferedAmount > HIGH) {
      await new Promise<void>((resolve, reject) => {
        dc.addEventListener('bufferedamountlow', () => resolve(), { once: true });
        dc.addEventListener('close', () => reject(new Error('The connection was lost.')), { once: true });
      });
    }
    if (dc.readyState !== 'open') throw new Error('The connection was lost.');
    dc.send(bytes.subarray(at, at + CHUNK));
    // What has left this device is what was handed to the channel minus what it still holds
    onProgress?.(Math.max(0, Math.min(bytes.length, at + CHUNK - dc.bufferedAmount)), bytes.length);
  }
  // The end is reached when the channel's buffer is empty, not when the last piece was handed over
  while (dc.bufferedAmount > 0) {
    if (dc.readyState !== 'open') throw new Error('The connection was lost.');
    await new Promise(r => setTimeout(r, 50));
    onProgress?.(Math.max(0, bytes.length - dc.bufferedAmount), bytes.length);
  }
  onProgress?.(bytes.length, bytes.length);
}

// The text that the other side sends with sendText; started as soon as the channel exists, so nothing is missed
function readText(dc: RTCDataChannel, idleMs: number, onProgress?: (got: number, size: number) => void): Promise<string> {
  return new Promise((resolve, reject) => {
    let size = -1, got = 0;
    const parts: Uint8Array[] = [];
    let timer = setTimeout(() => fail('Nothing arrived from the other device.'), idleMs);
    const fail = (why: string) => { clearTimeout(timer); dc.onmessage = null; reject(new Error(why)); };
    dc.addEventListener('close', () => fail('The connection was lost.'), { once: true });
    dc.onmessage = ev => {
      clearTimeout(timer);
      timer = setTimeout(() => fail('The transfer stopped.'), idleMs);
      if (typeof ev.data === 'string') {
        try { size = Number(JSON.parse(ev.data).size); } catch { size = -1; }
        if (!Number.isInteger(size) || size < 0 || size > MAX_BYTES) fail('What arrived was not right.');
        else onProgress?.(0, size);
        return;
      }
      if (size < 0) return fail('What arrived was not right.');
      const b = new Uint8Array(ev.data as ArrayBuffer);
      got += b.length;
      if (got > size) return fail('What arrived was not right.');
      parts.push(b);
      onProgress?.(got, size);
      if (got === size) {
        clearTimeout(timer);
        dc.onmessage = null;
        const all = new Uint8Array(size);
        let at = 0;
        for (const p of parts) { all.set(p, at); at += p.length; }
        resolve(new TextDecoder().decode(all));
      }
    };
  });
}

// ─── My own profile card ──────────────────────────────────────────────────────

// at: when the slot was last changed on the sending device. 'none' (with a time) is a slot that was removed on purpose; a sync passes that on.
type OwnItem = ({ kind: 'color'; color: string; scope?: CardScope } | { kind: 'file'; mime: string; data: string; scope?: CardScope } | { kind: 'none' }) & { at?: number };
type OwnPack = { slots: Partial<Record<Slot, OwnItem>> };

export async function collectOwn(): Promise<OwnPack> {
  const slots: OwnPack['slots'] = {};
  for (const slot of SLOTS) {
    await OWN[slot].loaded;
    const v = OWN[slot].value;
    const at = OWN[slot].updatedAt;
    if (!v) { if (at > 0) slots[slot] = { kind: 'none', at }; continue; }
    const scope = slot === 'profile' && v.scope ? { scope: v.scope } : {};
    if (v.kind === 'color') slots[slot] = { kind: 'color', color: v.color, at, ...scope };
    else if (v.kind === 'file') slots[slot] = { kind: 'file', mime: v.mime, data: toB64(new Uint8Array(await v.blob.arrayBuffer())), at, ...scope };
    else slots[slot] = { kind: 'file', mime: dataMime(v.src), data: v.src.slice(v.src.indexOf(',') + 1), at, ...scope };
  }
  return { slots };
}

// Only what is exactly a color or a picture of an allowed type is taken; a slot that did not come is left as it is.
// 'replace' (the first transfer, from a QR code): what came is put in, whatever is here. 'merge' (a sync between linked devices): a slot is
// only taken when the other device changed it later than this one did (a slot that neither ever changed is taken when this one is empty).
// Answers how many slots were changed.
export async function applyOwn(own: unknown, mode: 'replace' | 'merge' = 'replace'): Promise<number> {
  const given = (own as OwnPack | null)?.slots;
  if (!given || typeof given !== 'object') throw new Error('The profile did not arrive correctly.');
  let changed = 0;
  for (const slot of SLOTS) {
    const item = given[slot];
    if (!item || typeof item !== 'object') continue;
    await OWN[slot].loaded;
    const at = Number.isFinite(item.at) && (item.at as number) > 0 ? Math.floor(item.at as number) : 0;
    const mine = OWN[slot];
    if (mode === 'merge' && !takesRemote(at, mine.updatedAt, !!mine.value, item.kind === 'none')) continue;
    const scope = slot === 'profile' && (item as { scope?: unknown }).scope && ((item as { scope?: unknown }).scope === 'under' || (item as { scope?: unknown }).scope === 'whole') ? { scope: (item as { scope: CardScope }).scope } : {};
    // The time comes along as it is (0: never changed), so that after this both devices agree on which of them changed it last
    const when = at;
    if (item.kind === 'none') {
      // Only a sync passes a removal on; the first transfer never empties anything
      if (mode !== 'merge') continue;
      if (mine.value) changed++;
      await mine.set(null, when);
    } else if (item.kind === 'color' && slot !== 'avatar' && isBannerColor(item.color)) { await mine.set({ kind: 'color', color: item.color.toLowerCase(), ...scope }, when); changed++; }
    else if (item.kind === 'file' && typeof item.data === 'string' && typeof item.mime === 'string' && MEDIA_MIME.test(item.mime)) {
      await mine.set({ kind: 'file', blob: new Blob([fromB64(item.data) as BlobPart], { type: item.mime }), mime: item.mime, ...scope }, when);
      changed++;
    }
  }
  return changed;
}

// ─── The two ends ─────────────────────────────────────────────────────────────

// Desktop. Opens the meeting point and gives the text of code 5; `done` settles when the phone has the data (or it failed).
// The data is collected while waiting. stop() closes everything; call it when the window closes.
// What the desktop shows once both devices are connected: preparing the data, sending it (sent of total bytes), the phone saving it
export type PairProgress = { stage: 'preparing' | 'sending' | 'saving' | 'done'; sent: number; total: number };

// Who this device is, for the one it is linking with: its device key (from the devices backend) and name
async function myDevice(): Promise<DeviceInfo> {
  const self = (await native!.devices.state()).self;
  if (!self) throw new Error('This device has no device key yet.');
  return self;
}
async function fingerprintOf(identityId: string): Promise<string> {
  const found = (await native!.identities.list()).identities.find(i => i.id === identityId);
  if (!found) throw new Error('Identity not found.');
  return found.fingerprint;
}
const okDevice = (v: unknown): DeviceInfo => {
  const d = v as Partial<DeviceInfo> | null;
  if (!d || typeof d.key !== 'string' || !/^[0-9a-f]{64}$/.test(d.key)) throw new Error('The other device did not say who it is. Update Libertad on both devices and try again.');
  return { key: d.key, name: typeof d.name === 'string' ? d.name : '', platform: typeof d.platform === 'string' ? d.platform : '' };
};

export async function hostExtra(identityId: string, choice: ExtraChoice, onStatus: (text: string) => void, onProgress?: (p: PairProgress) => void): Promise<{ code: string; done: Promise<void>; stop: () => void }> {
  const ids = native!.identities;
  // The backend's notes say how far the phone got (it reached this computer, or the internet way is not available here)
  const inbox = listen(text => onStatus(text));
  let code: string;
  try { code = await ids.pairOpen(); } catch (e) { inbox.off(); throw new Error(errorText(e)); }
  let pc: RTCPeerConnection | null = null;
  const stop = () => { inbox.cancel(); inbox.off(); pc?.close(); void ids.pairClose().catch(() => {}); };
  const done = (async () => {
    try {
      const payload = (async () => {
        const out: Line = { v: 1, device: await myDevice() };
        if (choice.profile) out.own = await collectOwn();
        if (choice.friends) out.friends = await ids.exportBundle(identityId, choice.cards);
        if (choice.addons) out.addons = collectAddons();
        // The saved servers and the saved groups go together; removals are only passed on by a sync, not by the first transfer
        if (choice.servers) Object.assign(out, await collectServersGroups(identityId, false));
        return JSON.stringify(out);
      })();
      payload.catch(() => {});
      onStatus('Waiting for the phone to connect...');
      const { offer } = await inbox.take('offer', 5 * 60_000);
      onStatus('Connecting...');
      pc = new RTCPeerConnection(await rtcConfig());
      const dc = channel(pc);
      const reply = readText(dc, 120_000);
      reply.catch(() => {});
      await pc.setRemoteDescription({ type: 'offer', sdp: String(offer) });
      await pc.setLocalDescription(await pc.createAnswer());
      await gathered(pc);
      await ids.pairSend(JSON.stringify({ answer: pc.localDescription!.sdp }));
      await opened(dc, 30_000);
      onStatus('Sending...');
      onProgress?.({ stage: 'preparing', sent: 0, total: 0 });
      const text = await payload;
      const total = new TextEncoder().encode(text).length;
      onProgress?.({ stage: 'sending', sent: 0, total });
      await sendText(dc, text, (sent, all) => onProgress?.({ stage: 'sending', sent, total: all }));
      onProgress?.({ stage: 'saving', sent: total, total });
      const r = JSON.parse(await reply) as { ok?: boolean; error?: string; device?: unknown };
      if (r.ok !== true) throw new Error(String(r.error ?? 'The phone could not use the data.'));
      // The phone has linked this computer; this computer links the phone, so the two keep finding each other
      await native!.devices.add(okDevice(r.device), await fingerprintOf(identityId));
      onProgress?.({ stage: 'done', sent: total, total });
    } finally {
      stop();
    }
  })().catch(e => { throw new Error(errorText(e)); });
  return { code, done, stop };
}

// Phone: reads the data the desktop sends and adds it (the identity has been imported already). Starts the WebRTC connection.
export async function receiveExtra(code: string, identityId: string, onStatus: (text: string) => void, onProgress?: (p: PairProgress) => void): Promise<ExtraResult> {
  const ids = native!.identities;
  const inbox = listen(onStatus);
  let pc: RTCPeerConnection | null = null;
  let dc: RTCDataChannel | null = null;
  let ok = false;
  let linkedKey = '';
  try {
    onStatus('Reaching the other device...');
    await ids.pairJoin(code);
    pc = new RTCPeerConnection(await rtcConfig());
    dc = channel(pc);
    const incoming = readText(dc, 120_000, (got, size) => onProgress?.({ stage: 'sending', sent: got, total: size }));
    incoming.catch(() => {});
    await pc.setLocalDescription(await pc.createOffer());
    await gathered(pc);
    await ids.pairSend(JSON.stringify({ offer: pc.localDescription!.sdp }));
    onStatus('Connecting...');
    const { answer } = await inbox.take('answer', 30_000);
    await pc.setRemoteDescription({ type: 'answer', sdp: String(answer) });
    await opened(dc, 30_000);
    onStatus('Receiving...');
    onProgress?.({ stage: 'preparing', sent: 0, total: 0 });
    const text = await incoming;
    const total = new TextEncoder().encode(text).length;
    onProgress?.({ stage: 'saving', sent: total, total });
    let p: { own?: unknown; friends?: unknown; device?: unknown; addons?: unknown; servers?: unknown; groups?: unknown };
    try { p = JSON.parse(text); } catch { throw new Error('What arrived was damaged.'); }
    const result: ExtraResult = { profile: false, friends: null, pictures: 0, skipped: [], linked: null, addons: null, servers: null, groups: null };
    // Linked first: when the computer's answer is "ok", both devices have each other
    const other = okDevice(p?.device);
    const linked = await native!.devices.add(other, await fingerprintOf(identityId));
    result.linked = linked.name;
    linkedKey = linked.key;
    if (p?.own) { await applyOwn(p.own); result.profile = true; }
    if (typeof p?.friends === 'string') {
      const r = await ids.importBundle(identityId, p.friends);
      result.friends = r.added;
      result.pictures = r.pictures;
      result.skipped = r.skipped;
    }
    if (p?.addons) result.addons = await applyAddons(p.addons);
    if (p?.servers !== undefined || typeof p?.groups === 'string') {
      const r = await applyServersGroups(identityId, p);
      result.servers = r.servers;
      result.groups = r.groups;
    }
    await sendText(dc, JSON.stringify({ ok: true, device: await myDevice() }));
    ok = true;
    onProgress?.({ stage: 'done', sent: total, total });
    return result;
  } catch (e) {
    // The computer is told it failed and does not link this phone, so this phone does not keep a link the other end does not have
    if (linkedKey) await native!.devices.remove(linkedKey).catch(() => {});
    try { if (dc?.readyState === 'open') await sendText(dc, JSON.stringify({ error: errorText(e) })); } catch { /* gone already */ }
    throw new Error(errorText(e));
  } finally {
    inbox.cancel();
    inbox.off();
    // Let the last message out before the connection goes
    await new Promise(r => setTimeout(r, ok ? 500 : 100));
    pc?.close();
    void ids.pairClose().catch(() => {});
  }
}
