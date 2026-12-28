// The soundboard on a server. Everyone hears it mixed into my voice (see voice.mixBoard). Libertad users are also told the track's name,
// and as soon as a track plays each of them opens a direct link carrying my voice, music and effects apart, played instead of the mix, so the music has its own volume.
// When the link fails or stops, the mix from the server is heard again.
import { BOARD, BOARD_DATA_ID, BoardAssembler, KIND, encodeBoard, packBoard, unpackBoard, type BoardType } from '../core/board-signal.ts';
import { pluginDataSupported, type User } from '../core/client.ts';
import { sessions, type Session } from './session.svelte.ts';
import { soundboard } from './soundboard.svelte.ts';
import { voice } from './audio/voice.svelte.ts';
import { rtcConfig, gathered, logIceFailure } from './ice.ts';
import { p2p } from './p2p.svelte.ts';

const MAX_LISTENERS = 16;
export type LinkState = 'connecting' | 'on' | 'failed';

class ServerBoard {
  // Of the server voice is on: who plays what, and the state of my link to them
  tracks = $state<Record<number, string>>({});
  links = $state<Record<number, LinkState>>({});
  private host: Session | null = null;
  private incoming = new Map<number, RTCPeerConnection>();  // I listen
  private outgoing = new Map<number, { pc: RTCPeerConnection; dc: RTCDataChannel }>(); // they listen to me
  private told = new Map<number, string>();
  private assembler = new BoardAssembler();
  private queue: Promise<void> = Promise.resolve();
  private tapped = false;

  constructor() {
    $effect.root(() => { $effect(() => this.sync()); });
  }

  private mates(s: Session): number[] {
    const self = s.client?.self;
    return self ? [...s.client!.users.values()].filter(u => u.session !== self.session && u.channelId === self.channelId).map(u => u.session) : [];
  }

  // Runs whenever the voice server, the people in my channel or what I play changes
  private sync(): void {
    const s = sessions.voiceSession ?? null;
    void s?.tick;
    const name = soundboard.playing && soundboard.current ? soundboard.current.name.slice(0, 200) : '';
    const host = s?.client && pluginDataSupported(s.client.serverVersionNum) ? s : null;
    if (host !== this.host) { this.reset(); this.host = host; }
    if (!host) return;
    const here = new Set(this.mates(host));
    // Tell the channel what I play, and those who left it that it is over
    for (const [id, was] of this.told) if (!here.has(id) || !name) { if (was) void this.send([id], BOARD.off); this.told.delete(id); }
    if (name) {
      const fresh = [...here].filter(id => this.told.get(id) !== name);
      for (const id of fresh) this.told.set(id, name);
      void this.send(fresh, BOARD.on, name);
    }
    for (const id of [...this.incoming.keys()]) if (!here.has(id)) this.dropIncoming(id);
    for (const id of [...this.outgoing.keys()]) if (!here.has(id)) this.dropOutgoing(id);
    for (const id of Object.keys(this.tracks).map(Number)) if (!here.has(id)) delete this.tracks[id];
    for (const id of Object.keys(this.links).map(Number)) if (!here.has(id)) delete this.links[id];
  }

  private reset(): void {
    for (const id of [...this.incoming.keys()]) this.dropIncoming(id);
    for (const id of [...this.outgoing.keys()]) this.dropOutgoing(id);
    this.told.clear();
    this.tracks = {};
    this.links = {};
  }

  private async send(to: number[], type: BoardType, text?: string): Promise<void> {
    const client = this.host?.client;
    if (!client || !to.length) return;
    for (const p of await encodeBoard(type, text)) client.sendPluginData(to, BOARD_DATA_ID, p, { priority: type >= BOARD.listen });
  }

  receive(s: Session, sender: number, dataId: string, data: Uint8Array): void {
    if (dataId !== BOARD_DATA_ID) return;
    // In order: a bare signal must not overtake one whose text is still being unpacked
    this.queue = this.queue.then(async () => {
      const m = await this.assembler.push(sender, data);
      if (!m || s !== this.host || !this.mates(s).includes(sender)) return;
      if (m.type === BOARD.on && m.text) {
        this.tracks[sender] = m.text.slice(0, 200);
        // At once, so the controls work from the start; one that failed waits for a click
        if (!this.links[sender]) this.ask(sender);
      } else if (m.type === BOARD.off) delete this.tracks[sender];
      else if (m.type === BOARD.listen) void this.offer(sender);
      else if (m.type === BOARD.offer && m.text && this.links[sender] === 'connecting') void this.answer(sender, m.text);
      else if (m.type === BOARD.answer && m.text) void this.outgoing.get(sender)?.pc.setRemoteDescription({ type: 'answer', sdp: m.text }).catch(() => this.dropOutgoing(sender));
      else if (m.type === BOARD.no) { this.dropIncoming(sender); this.links[sender] = 'failed'; }
    }).catch(() => {});
  }

  // ─── Listening ──────────────────────────────────────────────────────────────

  // Another try after a link that failed
  retry(id: number): void { this.ask(id); }

  private ask(id: number): void {
    this.dropIncoming(id);
    this.links[id] = 'connecting';
    void this.send([id], BOARD.listen);
    setTimeout(() => { if (this.links[id] === 'connecting') { this.dropIncoming(id); this.links[id] = 'failed'; } }, 30000);
  }

  private async answer(id: number, sdp: string): Promise<void> {
    const pc = new RTCPeerConnection(await rtcConfig());
    this.incoming.get(id)?.close();
    this.incoming.set(id, pc);
    pc.onconnectionstatechange = () => {
      if (this.incoming.get(id) !== pc || pc.connectionState !== 'failed') return;
      void logIceFailure('[soundboard]', pc);
      this.dropIncoming(id);
      this.links[id] = 'failed';
    };
    pc.ondatachannel = e => {
      e.channel.binaryType = 'arraybuffer';
      e.channel.onopen = () => { if (this.incoming.get(id) === pc) this.links[id] = 'on'; };
      e.channel.onmessage = ev => {
        const p = unpackBoard(new Uint8Array(ev.data as ArrayBuffer));
        const u = this.host?.client?.users.get(id);
        if (p && u && this.incoming.get(id) === pc) voice.receiveBoard(u, p.kind, p.frame, p.last, p.opus);
      };
    };
    try {
      await pc.setRemoteDescription({ type: 'offer', sdp });
      await pc.setLocalDescription(await pc.createAnswer());
      await gathered(pc);
      if (this.incoming.get(id) === pc) void this.send([id], BOARD.answer, pc.localDescription!.sdp);
    } catch { this.dropIncoming(id); this.links[id] = 'failed'; }
  }

  private dropIncoming(id: number): void {
    this.incoming.get(id)?.close();
    this.incoming.delete(id);
    delete this.links[id];
  }

  // ─── Sending ────────────────────────────────────────────────────────────────

  private async offer(id: number): Promise<void> {
    this.dropOutgoing(id);
    if (this.outgoing.size >= MAX_LISTENERS) { void this.send([id], BOARD.no); return; }
    const pc = new RTCPeerConnection(await rtcConfig());
    const dc = pc.createDataChannel('board', { ordered: false, maxRetransmits: 0 });
    this.outgoing.set(id, { pc, dc });
    dc.onopen = () => this.tap();
    pc.onconnectionstatechange = () => { if (this.outgoing.get(id)?.pc === pc && pc.connectionState === 'failed') this.dropOutgoing(id); };
    try {
      await pc.setLocalDescription(await pc.createOffer());
      await gathered(pc);
      if (this.outgoing.get(id)?.pc === pc) void this.send([id], BOARD.offer, pc.localDescription!.sdp);
    } catch { this.dropOutgoing(id); }
  }

  private dropOutgoing(id: number): void {
    const o = this.outgoing.get(id);
    if (!o) return;
    this.outgoing.delete(id);
    o.pc.close();
    this.tap();
  }

  // The three streams are encoded only while somebody has a link
  private tap(): void {
    const on = this.outgoing.size > 0;
    if (on === this.tapped) return;
    this.tapped = on;
    // As on the server itself, nothing goes out while I can not talk
    const out = (kind: number) => (frame: number, last: boolean, opus: Uint8Array) => {
      if (!voice.canTalk() && !last) return;
      const data = packBoard(kind, frame, last, opus);
      for (const { dc } of this.outgoing.values()) if (dc.readyState === 'open' && dc.bufferedAmount < 65536) dc.send(data);
    };
    // A group call that began meanwhile has its own way for these two: it is left alone
    if (p2p.state.group?.state !== 'active') {
      soundboard.setSend(on ? out(KIND.music) : null);
      soundboard.setFxSend(on ? out(KIND.fx) : null);
    }
    voice.setBoardVoice(on ? out(KIND.voice) : null, () => soundboard.playing || soundboard.fxPlaying !== null);
  }
}

export const serverBoard = new ServerBoard();
