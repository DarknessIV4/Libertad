// Watch Together "stream from host" (mode 2) via WebRTC media tracks, like screen sharing.
// The host plays the file and sends what the player shows, live; viewers start playing within
// a second instead of waiting for the whole file. Only the setup messages travel through Mumble.
import { WATCH, WATCH_DATA_ID, encodeWatchSignal, WatchAssembler, type WatchType } from './watch-together.ts';
import type { Session } from '../lib/session.svelte.ts';
import { rtcConfig, gathered, logIceFailure } from '../lib/ice.ts';
import { shareSettings } from '../lib/share.svelte.ts';
import { parseCap, capFps, capScale, isCapped, type ViewerCap } from '../lib/stream-quality.ts';
import { store } from '../lib/settings.svelte.ts';
import { limits } from './seats.ts';
import { preferHardwareVideo } from '../lib/hw-codec.ts';
import { swarmOrderFor, type CodecPref } from './codec-pref.ts';
import { watchFileStreamState } from '../lib/watch-file-stream.svelte.ts';
import { isAndroid } from '../lib/platform.ts';
import { SWARM_LABEL } from './swarm-frames.ts';
import { encodeCaps, parseCaps, pathFor, type Encoding } from './swarm-caps.ts';
import { decodeRoster, type Roster } from './swarm-roster.ts';
import { SwarmHost } from '../lib/swarm-host.ts';
import { SwarmViewer } from '../lib/swarm-viewer.ts';
import { decodableEncodings } from '../lib/swarm-decoder.ts';
import { swarmNotice } from '../lib/swarm-notice.ts';
import { mayRelay, swarmForwardKbps, swarmKilled } from '../lib/relay-eligibility.ts';

// Opus is negotiated as mono speech by default; a film's sound is stereo
const stereo = (sdp: string) => sdp.replace(/a=fmtp:(\d+) ([^\r\n]*useinbandfec=1[^\r\n]*)/g,
  (line, pt, rest) => rest.includes('stereo=1') ? line : `a=fmtp:${pt} ${rest};stereo=1;sprop-stereo=1;maxaveragebitrate=192000`);

// Direct connections to viewers (core/seats.ts): 8 (one in a friend call) with the swarm off, and fewer legacy seats when seats
// are kept for the seeds of a swarm. The swarm is the same one a shared screen uses (src/lib/swarm-host.ts, swarm-viewer.ts).
const seatLimits = (s: Session, streamer: FileStreamer) => limits({
  kind: s.kind, swarmOn: !!streamer.swarm, n: Math.max(1, (streamer.swarm?.count ?? 0) + 1), rate: shareSettings().rate * 1_000_000,
  uplink: streamer.uplink, configured: store.settings.shareMaxViewers
});

// A streamed file's swarm as one viewer sees it
interface ViewSwarm {
  view: SwarmViewer | null;
  out: MediaStream;               // the picture and the sound of the swarm; what the player shows
  choice: 'allow' | 'direct' | null;
  off: boolean;                   // the swarm did not work: this stream stays direct
  seedPc: RTCPeerConnection | null;  // the direct connection to the host that feeds us when we are a seed
  seedAt: number;
  retries: ReturnType<typeof setInterval> | null;
  quiet: ReturnType<typeof setTimeout> | null;  // no answer from the host: the old host has no swarm, go direct
  tries: number;
}

// The host's {swarm:0}: there is no swarm to join
function parseSwarmOff(text: string | undefined): boolean {
  try { return (JSON.parse(text || '{}') as { swarm?: unknown })?.swarm === 0; } catch { return false; }
}

interface FileWatcher {
  host: Session;
  session: number;        // host's session id
  state: 'connecting' | 'live' | 'failed';
  expectedSize: number;
  mimeType: string;
  stream: MediaStream | null;  // live picture and sound from the host; plays as soon as it arrives
  pc: RTCPeerConnection | null;
  gatherTimer?: ReturnType<typeof setTimeout>;  // ICE gathering timeout
  iceCheckTimer?: ReturnType<typeof setTimeout>;  // ICE check timer
}

interface FileStreamer {
  host: Session;
  file: File;
  getVideo: () => HTMLVideoElement | null;  // the host's own player; what it shows is what is sent
  stream: MediaStream | null;
  peers: Map<number, { pc: RTCPeerConnection; senders: RTCRtpSender[] }>;
  caps: Map<number, ViewerCap>;  // what each viewer asked to receive at most
  swarm: SwarmHost | null;       // encode once and let viewers pass the picture on (when it is on and the player is ready)
  swarmReady: Promise<void>;     // resolves when the swarm is up, or it turned out not to be possible
  swarmTimer: ReturnType<typeof setInterval> | null;
  uplink: number | null;         // what the connections to viewers say the uplink can carry, bit/s
}

export type { FileWatcher, FileStreamer };

class WatchFileStream {
  private streamers = new Map<Session, FileStreamer>();
  private assemblers = new Map<Session, WatchAssembler>();
  private enteredAt = new Map<Session, number>();
  private swarms = new Map<Session, Map<number, ViewSwarm>>();

  // RTC config for the stream: the same servers as screen sharing and file sharing
  private rtcConfig(): Promise<RTCConfiguration> {
    return rtcConfig();
  }

  private watchersOf(s: Session): FileWatcher[] {
    return watchFileStreamState.watchersOf(s);
  }

  private setWatchers(s: Session, ws: FileWatcher[]): void {
    watchFileStreamState.setWatchers(s, ws);
  }

  private streamerOf(s: Session): FileStreamer | undefined {
    return watchFileStreamState.streamerOf(s);
  }

  private watchOf(s: Session, session: number): FileWatcher | undefined {
    return this.watchersOf(s).find(w => w.session === session);
  }

  private inMyChannel(s: Session, session: number): boolean {
    if (!s.client?.self) return false;
    if (session === s.client.session) return true;
    const u = s.client.users.get(session);
    return !!u && u.channelId === s.client.self.channelId;
  }

  // The stream goes between a host and the members of its party, who may sit in other rooms. Each
  // signal is only heard from the side it belongs to; people of our own room are heard as before.
  private accepts(s: Session, sender: number, type: number): boolean {
    if (this.inMyChannel(s, sender)) return true;
    const streamer = this.streamerOf(s);
    switch (type) {
      case WATCH.fileRequest: return !!streamer && store.settings.shareCrossRoom !== false;
      case WATCH.swarmWatch: if (streamer) return store.settings.shareCrossRoom !== false; return !!this.watchOf(s, sender);                                  // a viewer asks the host for the picture
      case WATCH.leave:
      case WATCH.quality: return !!streamer?.peers.has(sender);                   // a viewer we are sending to
      case WATCH.fileChunk:
      case WATCH.end:
      case WATCH.swarmRoster: return !!this.watchOf(s, sender);                   // the host we are watching
      case WATCH.swarmReport: return !!streamer?.swarm?.isMember(sender);           // a viewer of our swarm
      case WATCH.swarmOffer:
      case WATCH.swarmAnswer: return (this.swarms.get(s)?.size ?? 0) > 0;         // another viewer (checked against the roster by the swarm view)
      default: return false;
    }
  }

  private others(s: Session): number[] {
    const users = Array.from(s.client!.users.values());
    return users
      .filter(u => u.session !== s.client!.session && u.channelId === s.client!.self?.channelId)
      .map(u => u.session);
  }

  // Send signal through Mumble plugin data
  private async send(s: Session, targets: number[], type: WatchType, body: unknown, priority = true): Promise<void> {
    if (!targets.length) return;
    const packets = await encodeWatchSignal(type, body);
    const client = s.client;
    if (!client) return;
    // One packet to all receivers counts once against the server's limit on plugin data
    for (const p of packets) client.sendPluginData(targets, WATCH_DATA_ID, p, { priority });
  }

  // ─── Host side: play the file locally and send what the player shows ──────

  async startStream(s: Session, file: File, getVideo: () => HTMLVideoElement | null): Promise<void> {
    const streamer: FileStreamer = { host: s, file, getVideo, stream: null, peers: new Map(), caps: new Map(), swarm: null, swarmReady: Promise.resolve(), swarmTimer: null, uplink: null };
    watchFileStreamState.setStreamer(s, streamer);
    streamer.swarmReady = this.startSwarm(s, streamer);
    // Note: WATCH.start is sent by watchTogether.start() to avoid duplicate signals
  }

  async stopStream(s: Session): Promise<void> {
    const streamer = watchFileStreamState.streamerOf(s);
    if (!streamer) return;
    // Those who watch from other rooms are told too
    const viewers = [...streamer.peers.keys()];
    for (const [, peer] of streamer.peers) peer.pc.close();
    streamer.peers.clear();
    this.stopSwarm(streamer);
    streamer.stream?.getTracks().forEach(t => t.stop());
    await this.send(s, [...new Set([...this.others(s), ...viewers])], WATCH.end, {});
    watchFileStreamState.setStreamer(s, undefined);
  }

  // The Share dialog's bitrate, quality, FPS and mode choices, applied to the video we send
  // (lowered for a viewer who asked for less)
  private async applyQuality(sender: RTCRtpSender, cap?: ViewerCap): Promise<void> {
    const track = sender.track;
    if (track?.kind !== 'video') return;
    const c = shareSettings();
    const params = sender.getParameters();
    if (!params.encodings?.length) params.encodings = [{}];
    params.degradationPreference = c.mode === 'fps' ? 'maintain-framerate' : 'maintain-resolution';
    // The picture is never enlarged: a source smaller than the chosen height is sent as it is
    const scale = capScale(track.getSettings().height ?? c.height, c.height, cap);
    for (const enc of params.encodings) {
      enc.maxBitrate = c.bitrate * 1_000_000;
      enc.maxFramerate = capFps(c.fps, cap);
      enc.scaleResolutionDownBy = scale;
    }
    await sender.setParameters(params).catch(() => {});
  }

  // The player's picture and sound as a MediaStream. Waits until the player has something to show.
  private async hostStream(streamer: FileStreamer): Promise<MediaStream | null> {
    const alive = (st: MediaStream | null) => !!st && st.getVideoTracks().some(t => t.readyState === 'live');
    if (alive(streamer.stream)) return streamer.stream;
    for (let i = 0; i < 100; i++) { // up to 10 s
      const video = streamer.getVideo();
      if (video && video.readyState >= 2) {
        const capture = (video as HTMLVideoElement & { captureStream?: () => MediaStream; mozCaptureStream?: () => MediaStream });
        const st = capture.captureStream?.() ?? capture.mozCaptureStream?.() ?? null;
        if (alive(st)) {
          st!.getVideoTracks().forEach(t => { t.contentHint = 'motion'; });
          streamer.stream = st;
          return st;
        }
      }
      await new Promise(r => setTimeout(r, 100));
    }
    return null;
  }

  // Handle incoming offer from viewer
  private async handleFileOffer(s: Session, sender: number, sdp: string): Promise<void> {
    const streamer = this.streamerOf(s);
    if (!streamer) return;
    // An offer with a data channel and no media is a swarm seed's link: only for a viewer the swarm made a seed
    const seed = /^m=application /m.test(sdp) && !/^m=(video|audio) /m.test(sdp);
    if (seed && !streamer.swarm?.isSeed(sender)) return;
    // Seats (core/seats.ts): a seed has its own; the rest share what is left, which is every seat when the swarm is off
    const lim = seatLimits(s, streamer);
    const direct = streamer.swarm?.directCount ?? 0;
    if (!streamer.peers.has(sender) && (seed ? streamer.peers.size >= Math.max(lim.directMax, 8) : streamer.peers.size - direct >= lim.legacy)) return;
    // A viewer that asks for the ordinary stream leaves the swarm; a seed's link stays a member
    this.dropPeer(s, sender, seed);

    const config = await this.rtcConfig();
    const pc = new RTCPeerConnection(config);
    const peer = { pc, senders: [] as RTCRtpSender[] };
    streamer.peers.set(sender, peer);
    if (seed) {
      this.acceptSeed(s, streamer, sender, pc, sdp);
      return;
    }

    pc.addEventListener('connectionstatechange', () => {
      if (streamer.peers.get(sender)?.pc !== pc) return;
      if (pc.connectionState === 'failed') void logIceFailure('[WatchStream]', pc, `viewer ${sender}`);
      if (pc.connectionState === 'failed' || pc.connectionState === 'closed') this.dropPeer(s, sender);
    });

    try {
      await pc.setRemoteDescription({ type: 'offer', sdp });
      const stream = await this.hostStream(streamer);
      if (streamer.peers.get(sender)?.pc !== pc) return;
      if (!stream) throw new Error('The player has nothing to send yet');
      for (const track of stream.getTracks()) {
        const rtpSender = pc.addTrack(track, stream);
        peer.senders.push(rtpSender);
        await this.applyQuality(rtpSender, streamer.caps.get(sender));
      }
      // Encode on the graphics card when this computer has one (otherwise the processor does 1080p of film)
      await preferHardwareVideo(pc, stream.getVideoTracks()[0], 8, store.settings.shareCodec as CodecPref);
      await pc.setLocalDescription({ type: 'answer', sdp: stereo((await pc.createAnswer()).sdp ?? '') });
      await this.gathered(pc);
      if (streamer.peers.get(sender)?.pc === pc && pc.localDescription) {
        await this.send(s, [sender], WATCH.fileChunk, pc.localDescription.sdp); // reuse fileChunk for the answer
      }
    } catch (e) {
      console.error('[WatchStream] Error in handleFileOffer:', e);
      this.dropPeer(s, sender);
    }
  }

  // Handle answer from host (viewer side)
  private async handleFileAnswer(s: Session, sender: number, sdp: string): Promise<void> {
    const watcher = this.watchOf(s, sender);
    if (!watcher || watcher.host !== s || !watcher.pc) return;
    try {
      await watcher.pc.setRemoteDescription({ type: 'answer', sdp });
    } catch (e) {
      console.error('[WatchStream] Error in handleFileAnswer:', e);
      // A seed's link that failed leaves the picture to the other viewers; only a direct stream is lost with its connection
      if (!this.swarmOf(s, sender)?.view) this.setWatchState(s, sender, 'failed');
    }
  }

  // A viewer the host sent out of the session (cross-room watching was turned off)
  dropViewer(s: Session, viewer: number): void {
    this.streamerOf(s)?.caps.delete(viewer);
    this.streamerOf(s)?.swarm?.remove(viewer);
    this.dropPeer(s, viewer);
  }

  private dropPeer(s: Session, viewer: number, keepSwarm = false): void {
    const streamer = this.streamerOf(s);
    if (!streamer) return;
    // A connection that went away takes its viewer out of the swarm (a seed that failed is replaced by needSeed)
    if (!keepSwarm) streamer.swarm?.remove(viewer);
    const peer = streamer.peers.get(viewer);
    if (peer) {
      peer.pc.close();
      streamer.peers.delete(viewer);
    }
  }

  private dropPeers(s: Session): void {
    const streamer = this.streamerOf(s);
    if (!streamer) return;
    for (const [, peer] of streamer.peers) peer.pc.close();
    streamer.peers.clear();
  }

  // ─── Viewer side: watch a file stream ──────────────────────────────────

  async startWatching(s: Session, hostSession: number, fileMeta: { size: number; mimeType: string }): Promise<void> {
    // A repeated announcement must not leave an old connection behind
    this.watchOf(s, hostSession)?.pc?.close();
    this.endViewSwarm(s, hostSession);
    const watcher: FileWatcher = {
      host: s,
      session: hostSession,
      state: 'connecting',
      expectedSize: fileMeta.size,
      mimeType: fileMeta.mimeType,
      stream: null,
      pc: null,
    };
    this.setWatchers(s, [...this.watchersOf(s).filter(w => w.session !== hostSession), watcher]);

    // A streamed file can also come through the swarm (the same one a shared screen uses). Viewers that cannot decode it, that
    // do not accept the notice, ask for a smaller picture, or whose host has no swarm get the direct stream, as before.
    if (!swarmKilled() && s.kind === 'server' && !isCapped(watchFileStreamState.qualityOf(hostSession)) && (await decodableEncodings()).length) {
      if (this.watchOf(s, hostSession) !== watcher) return;
      this.viewSwarms(s).set(hostSession, { view: null, out: new MediaStream(), choice: null, off: false, seedPc: null, seedAt: 0, retries: null, quiet: null, tries: 0 });
      void this.askSwarm(s, hostSession);
      return;
    }
    await this.direct(s, hostSession);
  }

  // The ordinary stream: we offer to receive picture and sound, the host answers with its player's tracks
  private async direct(s: Session, hostSession: number): Promise<void> {
    const watcher = this.watchOf(s, hostSession);
    if (!watcher) return;
    watcher.pc?.close();
    // Back from a swarm that did not work: the old picture is gone
    this.setWatchers(s, this.watchersOf(s).map(w => w.session === hostSession ? { ...w, state: 'connecting', stream: null } : w));
    const config = await this.rtcConfig();
    const live = this.watchOf(s, hostSession);
    if (!live) return;
    const pc = new RTCPeerConnection(config);
    live.pc = pc;
    // We only receive: picture and sound come from the host's player
    pc.addTransceiver('video', { direction: 'recvonly' });
    pc.addTransceiver('audio', { direction: 'recvonly' });

    const current = () => this.watchOf(s, hostSession)?.pc === pc;
    const incoming = new MediaStream();
    pc.addEventListener('track', e => {
      if (!current()) return;
      incoming.addTrack(e.track);
      const ws = this.watchersOf(s);
      const i = ws.findIndex(w => w.session === hostSession);
      if (i !== -1) {
        ws[i] = { ...ws[i], stream: incoming };
        this.setWatchers(s, [...ws]);
      }
    });
    pc.addEventListener('connectionstatechange', () => {
      if (!current()) return;
      if (pc.connectionState === 'connected') this.setWatchState(s, hostSession, 'live');
      else if (pc.connectionState === 'failed' || pc.connectionState === 'closed') {
        if (pc.connectionState === 'failed') void logIceFailure('[WatchStream]', pc, `host ${hostSession}`);
        this.setWatchState(s, hostSession, 'failed');
      }
    });

    try {
      await pc.setLocalDescription({ type: 'offer', sdp: (await pc.createOffer()).sdp ?? '' });
      await this.gathered(pc);
      if (current() && pc.localDescription) {
        await this.send(s, [hostSession], WATCH.fileRequest, pc.localDescription.sdp); // reuse fileRequest for the offer
      }
    } catch (e) {
      console.error('[WatchStream] Error in startWatching:', e);
      this.setWatchState(s, hostSession, 'failed');
    }
  }

  private setWatchState(s: Session, session: number, state: FileWatcher['state']): void {
    const ws = this.watchersOf(s);
    const i = ws.findIndex(w => w.session === session);
    if (i === -1) return;
    ws[i] = { ...ws[i], state };
    this.setWatchers(s, [...ws]);
  }

  private endWatch(s: Session, session: number): void {
    watchFileStreamState.setQuality(session, null);
    this.endViewSwarm(s, session);
    const ws = this.watchersOf(s);
    const watcher = ws.find(w => w.session === session);
    if (watcher) {
      if (watcher.gatherTimer) clearTimeout(watcher.gatherTimer);
      if (watcher.iceCheckTimer) clearTimeout(watcher.iceCheckTimer);
      watcher.pc?.close();
    }
    const filtered = ws.filter(w => w.session !== session);
    this.setWatchers(s, filtered);
  }

  // Ask the host to send us at most this much (for us alone: it also lowers what he uploads)
  setQuality(s: Session, hostSession: number, cap: ViewerCap): void {
    if (!this.watchOf(s, hostSession)) return;
    watchFileStreamState.setQuality(hostSession, cap);
    // A picture cut to a size or frame rate is made for one viewer, which the shared encode cannot do: it goes back to the direct stream
    if (isCapped(cap)) this.swarmGiveUp(s, hostSession, 'capped');
    void this.send(s, [hostSession], WATCH.quality, cap);
  }

  async stopWatching(s: Session, hostSession: number): Promise<void> {
    const watcher = this.watchOf(s, hostSession);
    if (!watcher) return;
    await this.send(s, [hostSession], WATCH.leave, {});
    watcher.pc?.close();
    this.endWatch(s, hostSession);
  }

  // ─── Host side: the swarm ───────────────────────────────────────────────
  // The player's picture and sound are encoded once (src/lib/frame-hub.ts) and given to a few viewers (seeds) that pass them on.
  // It is the swarm of a shared screen (spec: AV1 and peer-assisted streaming), fed from the player instead of the screen.
  // Off unless the person turned it on in the Share dialog; every viewer that cannot or does not want to take part gets the direct stream.
  // NOT TESTED in a running app.

  private async startSwarm(s: Session, streamer: FileStreamer): Promise<void> {
    if (!store.settings.shareSwarm || swarmKilled() || s.kind !== 'server' || isAndroid()) return;
    const stream = await this.hostStream(streamer);
    const track = stream?.getVideoTracks()[0];
    if (!stream || !track || this.streamerOf(s) !== streamer) return;
    const c = shareSettings();
    const st = track.getSettings();
    const h = Math.min(st.height ?? c.height, c.height);
    const w = Math.round(h * (st.width && st.height ? st.width / st.height : 16 / 9));
    const order: Encoding[] = swarmOrderFor(store.settings.shareCodec as CodecPref);
    try {
      // A film: no screen content tools, and the last picture is sent again while it is paused
      const host = await SwarmHost.start(track, { width: w, height: h, fps: c.fps, bitrate: c.rate * 1_000_000, screen: false, mode: c.mode }, order, {
        uplinkBps: () => streamer.uplink,
        legacySeats: () => streamer.peers.size - (streamer.swarm?.directCount ?? 0),
        maxViewers: () => store.settings.shareMaxViewers,
        sendRoster: (to, text) => { void this.send(s, to, WATCH.swarmRoster, text, false); },
        onOverload: () => { console.warn('[WatchStream] the encoder cannot keep up, the swarm ends'); this.stopSwarm(streamer); },
        name: id => s.client?.users.get(id)?.name ?? ''
      });
      // The party may have ended while the encoder was being set up
      if (!host || this.streamerOf(s) !== streamer) { host?.stop(); return; }
      streamer.swarm = host;
      host.setAudio(stream.getAudioTracks()[0] ?? null);
      streamer.swarmTimer = setInterval(() => void this.swarmTick(s, streamer), 2000);
    } catch (e) {
      console.warn('[WatchStream] the swarm could not start:', e);
    }
  }

  private stopSwarm(streamer: FileStreamer): void {
    if (streamer.swarmTimer) clearInterval(streamer.swarmTimer);
    streamer.swarmTimer = null;
    streamer.swarm?.stop();
    streamer.swarm = null;
    streamer.uplink = null;
  }

  // The uplink is not known directly: the sending side's own estimate on the connections to viewers is the best lower bound there
  // is; until there is one, nobody beyond the seeds is admitted (as for a shared screen).
  private async swarmTick(s: Session, streamer: FileStreamer): Promise<void> {
    const host = streamer.swarm;
    if (!host || this.streamerOf(s) !== streamer) return;
    let best = 0;
    for (const { pc } of streamer.peers.values()) {
      try {
        for (const r of (await pc.getStats()).values()) {
          const rep = r as { type: string; nominated?: boolean; selected?: boolean; availableOutgoingBitrate?: number };
          if (rep.type === 'candidate-pair' && (rep.nominated || rep.selected) && rep.availableOutgoingBitrate) best = Math.max(best, rep.availableOutgoingBitrate);
        }
      } catch { /* closing */ }
    }
    streamer.uplink = best >= 1_000_000 ? best : null;
    // A seed left: the strongest forwarder takes its place. The roster says so, and that viewer makes the link (see ensureSeed).
    host.needSeed();
  }

  // A viewer asked to watch through the swarm, and said what it can do
  private async swarmWatch(s: Session, viewer: number, text: string | undefined): Promise<void> {
    const streamer = this.streamerOf(s);
    if (!streamer) return;
    // The player may still be getting ready: the answer waits for it
    await streamer.swarmReady;
    const host = streamer.swarm;
    const caps = parseCaps(text);
    if (!host || this.streamerOf(s) !== streamer || !caps.swarm || s.kind !== 'server') {
      host?.remove(viewer);
      void this.send(s, [viewer], WATCH.swarmWatch, { swarm: 0 });
      return;
    }
    switch (pathFor(caps, { swarm: true, enc: host.enc, small: host.small }, isCapped(streamer.caps.get(viewer)))) {
      case 'hello':
        // Told privately, and not in the roster until it accepted the notice
        void this.send(s, [viewer], WATCH.swarmRoster, host.hello(), false);
        return;
      case 'swarm':
        // Being in the roster is the answer (it goes out within a second). When there is no room the viewer asks again later.
        host.admit(viewer, 0);
        return;
      default:
        host.remove(viewer);
        void this.send(s, [viewer], WATCH.swarmWatch, { swarm: 0 });
    }
  }

  // A seed's connection: a data channel the swarm's node of the host sends on, and no media
  private acceptSeed(s: Session, streamer: FileStreamer, viewer: number, pc: RTCPeerConnection, sdp: string): void {
    pc.addEventListener('datachannel', e => {
      const dc = e.channel;
      if (dc.label !== SWARM_LABEL || streamer.peers.get(viewer)?.pc !== pc || !streamer.swarm?.isSeed(viewer)) { if (dc.label !== SWARM_LABEL) dc.close(); return; }
      const host = streamer.swarm;
      dc.binaryType = 'arraybuffer';
      const up = () => host.linkSeed(viewer, {
        send: b => dc.send(b as Uint8Array<ArrayBuffer>), buffered: () => dc.bufferedAmount,
        onLow: cb => { dc.bufferedAmountLowThreshold = 200_000; dc.addEventListener('bufferedamountlow', cb); }
      });
      dc.addEventListener('open', up);
      dc.addEventListener('message', ev => { if (ev.data instanceof ArrayBuffer) host.engine.client.receive(viewer, ev.data); });
      dc.addEventListener('close', () => host.engine.client.removeLink(viewer));
      if (dc.readyState === 'open') up();
    });
    pc.addEventListener('connectionstatechange', () => {
      if (streamer.peers.get(viewer)?.pc === pc && (pc.connectionState === 'failed' || pc.connectionState === 'closed')) this.seedLost(s, streamer, viewer);
    });
    // A seed that does not connect in time stays in the swarm as an ordinary member (fed by other viewers)
    setTimeout(() => { if (streamer.peers.get(viewer)?.pc === pc && pc.connectionState !== 'connected') this.seedLost(s, streamer, viewer); }, 7000);
    void (async () => {
      try {
        await pc.setRemoteDescription({ type: 'offer', sdp });
        await pc.setLocalDescription({ type: 'answer', sdp: (await pc.createAnswer()).sdp ?? '' });
        await this.gathered(pc);
        if (streamer.peers.get(viewer)?.pc === pc && pc.localDescription) await this.send(s, [viewer], WATCH.fileChunk, pc.localDescription.sdp);
      } catch (e) {
        console.warn('[WatchStream] a seed link could not be answered:', e);
        this.seedLost(s, streamer, viewer);
      }
    })();
  }

  private seedLost(s: Session, streamer: FileStreamer, viewer: number): void {
    if (streamer.swarm?.isSeed(viewer)) { this.dropPeer(s, viewer, true); streamer.swarm.demote(viewer); }
    else this.dropPeer(s, viewer);
  }

  // ─── Viewer side: the swarm ─────────────────────────────────────────────

  private viewSwarms(s: Session): Map<number, ViewSwarm> {
    let m = this.swarms.get(s);
    if (!m) this.swarms.set(s, m = new Map());
    return m;
  }

  private swarmOf(s: Session, host: number): ViewSwarm | undefined {
    return this.swarms.get(s)?.get(host);
  }

  private stopView(sw: ViewSwarm): void {
    sw.view?.close();
    sw.view = null;
    try { sw.seedPc?.close(); } catch { /* closed */ }
    sw.seedPc = null;
    if (sw.retries) clearInterval(sw.retries);
    if (sw.quiet) clearTimeout(sw.quiet);
    sw.retries = null;
    sw.quiet = null;
  }

  private endViewSwarm(s: Session, host: number): void {
    const sw = this.swarmOf(s, host);
    if (!sw) return;
    this.stopView(sw);
    this.swarms.get(s)?.delete(host);
  }

  // Say what this device can decode, and whether the person accepted the notice. The host answers with the private hello, with the
  // roster (being in it is the admission), or with {swarm:0}; an old host does not answer, and then we go direct.
  private async askSwarm(s: Session, host: number): Promise<void> {
    const sw = this.swarmOf(s, host);
    if (!sw || sw.off) return;
    const encs = await decodableEncodings();
    if (this.swarmOf(s, host) !== sw || sw.off) return;
    if (!sw.quiet) sw.quiet = setTimeout(() => { sw.quiet = null; if (!sw.view?.liveNow) this.swarmGiveUp(s, host, 'the host did not answer'); }, 8000);
    void this.send(s, [host], WATCH.swarmWatch, encodeCaps({ enc: encs, swarm: true, consent: sw.choice === 'allow', small: true }));
  }

  // The swarm does not work for this viewer (no decoder, no keyframe in time, a stalled picture, a capped picture, a host
  // without a swarm, "Watch directly"): the same stream again from the host alone, which is exactly today's behavior
  private swarmGiveUp(s: Session, host: number, why: string): void {
    const sw = this.swarmOf(s, host);
    if (!sw || sw.off) return;
    console.warn('[WatchStream] the swarm is not used here, watching directly:', why);
    this.stopView(sw);
    sw.off = true;
    if (this.watchOf(s, host)) void this.direct(s, host);
  }

  private async swarmRoster(s: Session, host: number, r: Roster): Promise<void> {
    const sw = this.swarmOf(s, host);
    const w = this.watchOf(s, host);
    if (!sw || !w || w.host !== s || sw.off || swarmKilled()) return;
    if (sw.view) { if (!r.hello) { sw.view.onRoster(r); void this.ensureSeed(s, host, sw, r); } return; }
    if (r.hello) {
      if (sw.choice) return;
      // The host answered: nothing to wait for while the note is read
      if (sw.quiet) { clearTimeout(sw.quiet); sw.quiet = null; }
      const ok = await swarmNotice(r.rate ?? 0);
      if (this.swarmOf(s, host) !== sw || sw.off) return;
      sw.choice = ok ? 'allow' : 'direct';
      // "Watch directly" is exactly today's stream: no link to any viewer, and not in the roster
      if (!ok) { this.swarmGiveUp(s, host, 'declined'); return; }
      // Waiting for room is possible: ask again now and then, and allow more time before going direct
      sw.quiet = setTimeout(() => { sw.quiet = null; if (!sw.view?.liveNow) this.swarmGiveUp(s, host, 'no room or no picture in time'); }, 60_000);
      sw.tries = 0;
      sw.retries = setInterval(() => {
        if (this.swarmOf(s, host) !== sw || sw.view?.liveNow || ++sw.tries > 5) { if (sw.retries) clearInterval(sw.retries); sw.retries = null; return; }
        if (!sw.view) void this.askSwarm(s, host);
      }, 10_000 + Math.random() * 2000);
      void this.askSwarm(s, host);
      return;
    }
    if (sw.choice !== 'allow') return;
    const self = s.client?.session;
    if (self == null) return;
    const v = new SwarmViewer({
      self, sharer: host,
      signal: (to, kind, text) => { void this.send(s, [to], kind === 'offer' ? WATCH.swarmOffer : WATCH.swarmAnswer, text); },
      report: text => { void this.send(s, [host], WATCH.swarmReport, text, false); },
      rtcConfig: () => rtcConfig({ relay: false }),
      forwardKbps: rate => {
        const stream = rate || 4000;
        // With the checkbox from the notice on, what this device passes on follows the host's bitrate setting
        if (store.settings.swarmMatchHost !== false) return mayRelay() ? Math.round(1.5 * stream) : 0;
        return swarmForwardKbps(stream, Math.round(0.5 * stream));
      },
      onLive: () => {
        if (sw.retries) clearInterval(sw.retries);
        if (sw.quiet) clearTimeout(sw.quiet);
        sw.retries = null; sw.quiet = null;
        this.setWatchers(s, this.watchersOf(s).map(x => x.session === host ? { ...x, state: 'live', stream: sw.out } : x));
      },
      onFail: why => this.swarmGiveUp(s, host, why),
      name: id => s.client?.users.get(id)?.name ?? ''
    }, r, sw.out);
    sw.view = v;
    if (!store.settings.stunServer.trim()) console.info('[WatchStream] no STUN server is set: links to other viewers only form on the same network');
    void this.ensureSeed(s, host, sw, r);
  }

  // When the roster makes this viewer a seed, it connects to the host directly and the host's swarm node feeds it on that link.
  // (A viewer makes the offer, as in the ordinary stream; the connection has a data channel and no media.)
  private async ensureSeed(s: Session, host: number, sw: ViewSwarm, r: Roster): Promise<void> {
    const self = s.client?.session;
    const view = sw.view;
    if (!view || self == null || !r.seeds.includes(self) || sw.seedPc || Date.now() - sw.seedAt < 20_000) return;
    sw.seedAt = Date.now();
    try {
      const config = await this.rtcConfig();
      const w = this.watchOf(s, host);
      if (sw.view !== view || !w || sw.off) return;
      const pc = new RTCPeerConnection(config);
      sw.seedPc = pc;
      // The host's answer arrives as an ordinary one (handleFileAnswer reads it from this connection)
      w.pc = pc;
      view.attachSeed(pc.createDataChannel(SWARM_LABEL, { ordered: false, maxRetransmits: 0 }));
      pc.addEventListener('connectionstatechange', () => {
        if (sw.seedPc !== pc) return;
        if (pc.connectionState === 'failed' || pc.connectionState === 'closed') { sw.seedPc = null; try { pc.close(); } catch { /* closed */ } }
      });
      await pc.setLocalDescription({ type: 'offer', sdp: (await pc.createOffer()).sdp ?? '' });
      await this.gathered(pc);
      if (sw.seedPc === pc && pc.localDescription) await this.send(s, [host], WATCH.fileRequest, pc.localDescription.sdp);
    } catch (e) {
      console.warn('[WatchStream] the link to the host could not be made:', e);
      try { sw.seedPc?.close(); } catch { /* closed */ }
      sw.seedPc = null;
    }
  }

  // What the swarm shows one viewer (for an overlay)
  swarmRows(s: Session, host: number): [string, string][] {
    return this.swarmOf(s, host)?.view?.rows() ?? [];
  }

  // ─── Signal handling ────────────────────────────────────────────────────

  private gathered(pc: RTCPeerConnection): Promise<void> {
    return gathered(pc);
  }

  async receive(s: Session, sender: number, dataId: string, data: Uint8Array): Promise<void> {
    if (dataId !== WATCH_DATA_ID) return;
    let assembler = this.assemblers.get(s);
    if (!assembler) this.assemblers.set(s, assembler = new WatchAssembler());
    const msg = await assembler.push(sender, data);
    if (!msg || !s.client || !this.accepts(s, sender, msg.type)) return;

    console.log('[WatchStream] receive - type:', msg.type, 'from:', sender, 'hasText:', !!msg.text);
    // Check if this is a file streaming signal (using fileRequest/fileChunk for WebRTC setup)
    switch (msg.type) {
      case WATCH.fileRequest: // Viewer sends offer (via fileRequest)
        if (msg.text) await this.handleFileOffer(s, sender, msg.text);
        break;
      case WATCH.fileChunk: // Host sends answer (via fileChunk)
        if (msg.text) await this.handleFileAnswer(s, sender, msg.text);
        break;
      case WATCH.leave:
        // A viewer stopped watching our stream. When the host sends it, it only means they left
        // the party: their player goes on and the stream with it, so ours stays.
        console.log('[WatchStream] Received leave from:', sender);
        this.streamerOf(s)?.caps.delete(sender);
        this.dropPeer(s, sender);
        break;
      case WATCH.quality: {
        // A viewer wants to receive less: only his stream is shaped
        const streamer = this.streamerOf(s);
        const peer = streamer?.peers.get(sender);
        if (!streamer) break;
        const cap = parseCap(msg.text);
        streamer.caps.set(sender, cap);
        for (const rtpSender of peer?.senders ?? []) await this.applyQuality(rtpSender, cap);
        break;
      }
      case WATCH.swarmWatch:
        // From the host we watch: no swarm here, go direct. From a viewer of ours: what it can decode and whether it accepted the notice.
        if (this.watchOf(s, sender)) { if (parseSwarmOff(msg.text)) this.swarmGiveUp(s, sender, 'the host has no swarm'); }
        else if (this.streamerOf(s)) await this.swarmWatch(s, sender, msg.text);
        break;
      case WATCH.swarmRoster: {
        const r = decodeRoster(msg.text);
        if (r) void this.swarmRoster(s, sender, r);
        break;
      }
      case WATCH.swarmReport: this.streamerOf(s)?.swarm?.report(sender, msg.text); break;
      // Offers and answers between viewers are checked against the roster inside the swarm view
      case WATCH.swarmOffer: if (msg.text) for (const sw of this.swarms.get(s)?.values() ?? []) void sw.view?.onOffer(sender, msg.text); break;
      case WATCH.swarmAnswer: if (msg.text) for (const sw of this.swarms.get(s)?.values() ?? []) void sw.view?.onAnswer(sender, msg.text); break;
      case WATCH.end:
        // Host ended the party - stop watching
        this.endWatch(s, sender);
        break;
    }
  }

  // ─── Accessors for UI ──────────────────────────────────────────────────

  getWatcher(s: Session, hostSession: number): FileWatcher | undefined {
    return this.watchOf(s, hostSession);
  }

  getStreamer(s: Session): FileStreamer | undefined {
    return this.streamerOf(s);
  }

  // moved: we changed rooms while connected. A stream we send does not depend on rooms, so it carries on.
  entered(s: Session, moved = false): void {
    if (!s.client) return;
    const self = s.client.session!;
    this.enteredAt.set(s, Date.now());
    if (this.streamerOf(s) && !moved) {
      this.dropPeers(s);
      const st = this.streamerOf(s)!;
      this.stopSwarm(st);
      st.swarmReady = this.startSwarm(s, st);
      this.send(s, this.others(s), WATCH.start, { mode: 2 }); // re-announce
    }
    // Ask who is streaming
    this.send(s, this.others(s), WATCH.who, {});
  }

  userMoved(s: Session, user: { session: number }, gone = false): void {
    if (!s.client?.self || user.session === s.client.session) return;
    // Viewers and the host are not tied to a room (a viewer can watch from another one), so only
    // someone who disconnected ends a stream. A host who moved takes the party, and the stream, along.
    if (!gone) return;
    // Viewer left (a swarm member has no connection to us, only a place in the roster)
    this.streamerOf(s)?.swarm?.remove(user.session);
    if (this.streamerOf(s)?.peers.has(user.session)) { this.streamerOf(s)?.caps.delete(user.session); this.dropPeer(s, user.session); }
    // Host left
    if (this.watchOf(s, user.session)?.host === s) this.endWatch(s, user.session);
  }

  closed(s: Session): void {
    if (this.streamerOf(s)) this.stopStream(s);
    for (const w of this.watchersOf(s)) if (w.host === s) this.endWatch(s, w.session);
  }
}

export const watchFileStream = new WatchFileStream();