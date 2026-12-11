// The seam between the swarm and whatever carries its signals (spec R14). The swarm core is written against this
// interface and never imports Mumble types, so a friend call, a group call or another transport can supply its own.
// Only the Mumble profile is built now (it is wrapped by src/lib/, next to the Mumble client).

export interface TransportProfile {
  // largest packet the transport carries, bytes
  maxPacket: number;
  // packets that may go out at once, then perSecond per second; 0 perSecond means no known limit
  burst: number;
  perSecond: number;
  // does one packet to many receivers count once against the limit
  multiReceiver: boolean;
}

export interface SignalTransport {
  readonly profile: TransportProfile;
  // `to` is an opaque peer id of the transport. urgent packets (offers and answers) go before the rest.
  send(to: number[], bytes: Uint8Array, opts?: { urgent?: boolean }): void;
  // The sender of a received message has been authenticated by the transport (Mumble: the server verified the
  // certificate; a call: the Noise link). Never call this with an unauthenticated source.
  onReceive(handler: (from: number, bytes: Uint8Array) => void): () => void;
}

// Murmur drops plugin data over 1000 bytes and rate-limits it (burst 15, then 4 per second, per sender).
// multiReceiver stays false until a test on a real server shows one packet to many receivers counts once.
export const MUMBLE_PROFILE: TransportProfile = { maxPacket: 1000, burst: 15, perSecond: 4, multiReceiver: false };
// The stand-in session of a friend call: one other person, 8 KiB frames, no known rate limit
export const CALL_PROFILE: TransportProfile = { maxPacket: 8192, burst: 64, perSecond: 0, multiReceiver: false };
