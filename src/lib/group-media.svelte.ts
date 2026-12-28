// Screen share, camera and Watch Together in a call of a saved group.
//
// The same three that work on a Mumble server and in a friend call (see call-media.svelte.ts). The sharing code runs on a session whose
// client is a stand-in for a server; for a group call that session has everybody of the call in one room, one user for each member
// (Mumble session number = the member's number in the call's roster + 1, so that none is 0). Only the way the setup messages get to
// the other computers differs: they go through the admin of the call over the call's own links (a "sig" frame, see core/group-wire.ts),
// and the pictures and the sound go straight between the computers over WebRTC, as always.
import { MumbleClient, type User, type Channel } from '../core/client.ts';
import { createCodec } from '../core/proto.ts';
import { SHARE_DATA_ID } from '../core/share-signal.ts';
import { DRAW_DATA_ID } from '../core/draw-signal.ts';
import { drawRoom } from './draw-room.svelte.ts';
import { WATCH_DATA_ID } from '../core/watch-together.ts';
import { SIGNAL_CHANNEL, MAX_SIGNAL, type P2pGroupCall, type SignalChannel } from '../core/p2p-wire.ts';
import { Session } from './session.svelte.ts';
import { share } from './share.svelte.ts';
import { watchTogether } from './watch-together.svelte.ts';
import { p2pApi } from './native.ts';

// The one room they are in
const ROOM = 0;
// Plugin data of a 1.5 server, so that nothing in the sharing code declines to run
const VERSION = 0x010500;

const sessionOf = (id: number): number => id + 1;
const idOf = (session: number): number => session - 1;

const user = (session: number, name: string, hash: string): User => ({
  session, name, userId: null, channelId: ROOM, mute: false, deaf: false, suppress: false, selfMute: false, selfDeaf: false,
  prioritySpeaker: false, recording: false, comment: '', commentHash: null, texture: null, textureHash: null, hash
});

const room: Channel = {
  id: ROOM, parent: null, name: 'Call', description: '', descriptionHash: null, position: 0, temporary: false,
  links: new Set(), maxUsers: 0, canEnter: true
};

// A Mumble client that has no server: what it is asked to send as plugin data goes to those members of the call
class GroupClient extends MumbleClient {
  constructor(me: number) {
    super(createCodec());
    this.serverVersionNum = VERSION;
    this.synced = true;
    this.session = me;
    this.channels.set(ROOM, { ...room });
  }

  override sendPluginData(receivers: number[], dataId: string, data: Uint8Array): void {
    // Anything else a server session talks about (picture previews, files) is not part of a call
    const channel: SignalChannel | 0 = dataId === SHARE_DATA_ID ? SIGNAL_CHANNEL.share : dataId === WATCH_DATA_ID ? SIGNAL_CHANNEL.watch : dataId === DRAW_DATA_ID ? SIGNAL_CHANNEL.draw : 0;
    if (!channel || data.length > MAX_SIGNAL) return;
    for (const r of new Set(receivers)) {
      if (r === this.session || !this.users.has(r)) continue;
      void p2pApi?.sendGroupSignal(idOf(r), channel, data).catch(() => {});
    }
  }
}

class GroupMedia {
  // The call's stand-in session while a group call is active, else null
  session = $state.raw<Session | null>(null);
  private client: GroupClient | null = null;
  private callId = '';
  private off: (() => void) | null = null;

  // My session number in it, for the views that look people up
  me = $state(-1);
  sessionOf = sessionOf;

  // Keeps the stand-in session in step with the call: opens it when the call turns active, adds and removes people as the roster
  // changes, closes it when the call is over. nameOf gives the name I know a member by.
  sync(call: P2pGroupCall | null, nameOf: (m: P2pGroupCall['members'][number]) => string): void {
    if (!p2pApi || !call || call.state !== 'active' || call.me < 0) return this.close();
    if (this.session && this.callId !== call.callId) this.close();
    if (!this.session) this.open(call);
    const s = this.session, client = this.client;
    if (!s || !client) return;
    let changed = false;
    const present = new Set<number>();
    for (const m of call.members) {
      const n = sessionOf(m.id);
      present.add(n);
      const name = n === client.session ? 'You' : nameOf(m);
      const u = client.users.get(n);
      if (!u) {
        const fresh = user(n, name, n === client.session ? 'self' : m.key);
        fresh.selfMute = !!m.muted;
        fresh.selfDeaf = !!m.deafened;
        client.users.set(n, fresh);
        changed = true;
        if (n !== client.session) { s.tick++; share.userMoved(s, fresh, false); watchTogether.userMoved(s, fresh, false); }
      } else {
        if (u.name !== name) { u.name = name; changed = true; }
        // The stage shows who is muted or deafened, as the tiles of a server's channel do
        if (u.selfMute !== !!m.muted || u.selfDeaf !== !!m.deafened) { u.selfMute = !!m.muted; u.selfDeaf = !!m.deafened; changed = true; }
      }
    }
    for (const [n, u] of [...client.users]) {
      if (present.has(n)) continue;
      client.users.delete(n);
      changed = true;
      share.userMoved(s, u, true);
      watchTogether.userMoved(s, u, true);
    }
    if (changed) s.tick++;
  }

  private open(call: P2pGroupCall): void {
    if (!p2pApi || this.session) return;
    const client = new GroupClient(sessionOf(call.me));
    client.users.set(client.session!, user(client.session!, 'You', 'self'));
    const s = new Session();
    s.kind = 'group';
    s.client = client;
    s.status = 'connected';
    this.client = client;
    this.callId = call.callId;
    this.me = client.session!;
    this.session = s;
    watchTogether.callSession = s;
    this.off = p2pApi.onGroupSignal((id, channel, packet) => this.receive(id, channel, packet));
    // The others of the call are added by sync (which tells the sharing code about each); then, as on a server: ask who is sharing
    // and who hosts a watch together (those who do answer)
    for (const m of call.members) {
      if (m.id === call.me) continue;
      client.users.set(sessionOf(m.id), user(sessionOf(m.id), 'Member', m.key));
    }
    share.entered(s);
    watchTogether.entered(s);
  }

  // The call ended, or its connection was lost: everything of it goes with it
  close(): void {
    const s = this.session;
    if (!s) return;
    this.off?.();
    this.off = null;
    this.session = null;
    this.client = null;
    this.callId = '';
    this.me = -1;
    share.closed(s);
    watchTogether.closed(s);
    drawRoom.closed(s);
    if (watchTogether.callSession === s) watchTogether.callSession = null;
    s.client = null;
    s.status = 'idle';
    s.sharing = {};
  }

  private receive(id: number, channel: number, packet: Uint8Array): void {
    const s = this.session;
    const from = sessionOf(id);
    if (!s || !this.client?.users.has(from)) return;
    if (channel === SIGNAL_CHANNEL.share) void share.receive(s, from, SHARE_DATA_ID, packet);
    else if (channel === SIGNAL_CHANNEL.draw) { drawRoom.fast.add(s); drawRoom.receive(s, from, DRAW_DATA_ID, packet); }
    else if (channel === SIGNAL_CHANNEL.watch) void watchTogether.receive(s, from, WATCH_DATA_ID, packet);
  }

  // ─── What the call's buttons and stage show and do ──────────────────────────

  get supported(): boolean {
    const s = this.session;
    return !!s && share.supported(s);
  }
  // What I send in this call (a stream of mine that goes to another place does not count)
  get screenOn(): boolean { return !!this.session && share.host === this.session && !!share.stream && share.kind === 'screen'; }
  get cameraOn(): boolean { return !!this.session && share.host === this.session && !!share.stream && share.kind === 'camera'; }
  get watchOn(): boolean {
    const s = this.session;
    // In it (watching, or hosting it: also while the host stepped out). A party someone started that I have not joined yet exists
    // too, but that one is an invitation, not something I am in.
    return !!s && watchTogether.callSession === s && watchTogether.cur() === s && (watchTogether.isWatching || watchTogether.isHostWithParty);
  }

  // Everyone of the call (but me) who shares something now, and who hosts a Watch Together, as session numbers
  get sharers(): number[] {
    const s = this.session;
    if (!s) return [];
    return Object.keys(s.sharing).map(Number).filter(n => n !== this.me && !!s.sharing[n] && !!this.client?.users.has(n));
  }
  get hosts(): number[] {
    const s = this.session;
    if (!s) return [];
    return Object.keys(s.watchTogether).map(Number).filter(n => n !== this.me && !!s.watchTogether[n] && !!this.client?.users.has(n));
  }
  // Someone hosts a Watch Together I am not in: the button joins it
  get hostInvite(): number | null { return this.watchOn ? null : this.hosts[0] ?? null; }
  nameOf(session: number): string { return this.client?.users.get(session)?.name || 'Someone'; }

  toggle(kind: 'screen' | 'camera' | 'watch'): void {
    const s = this.session;
    if (!s) return;
    if (kind === 'watch') {
      if (this.watchOn) {
        if (watchTogether.isHostWithParty) void watchTogether.end();
        else void watchTogether.leave();
      } else if (this.hostInvite !== null) void watchTogether.join(this.hostInvite);
      else void share.start(s, 'watch');
    } else if (kind === 'screen' ? this.screenOn : this.cameraOn) {
      share.stop();
    } else {
      void share.start(s, kind);
    }
  }
}

export const groupMedia = new GroupMedia();
