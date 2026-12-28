// The soundboard on a Mumble server, between Libertad clients (plugin data, other clients ignore it)
import { SignalAssembler, encodeSignal } from './share-signal.ts';

export const BOARD_DATA_ID = 'libertad.board';
// on: my track (its name); off: it stopped; listen: send me your sound apart; offer, answer: WebRTC; no: not allowed
export const BOARD = { on: 1, off: 2, listen: 3, offer: 4, answer: 5, no: 6 } as const;
export type BoardType = typeof BOARD[keyof typeof BOARD];
export const encodeBoard = (type: BoardType, text?: string) => encodeSignal(type, text);
export class BoardAssembler extends SignalAssembler<BoardType> {
  constructor() { super(Object.values(BOARD)); }
}

// One Opus packet on the direct link: [kind, last, frame (u32), ...opus]
export const KIND = { voice: 0, music: 1, fx: 2 } as const;
export function packBoard(kind: number, frame: number, last: boolean, opus: Uint8Array): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(6 + opus.length);
  out.set([kind, last ? 1 : 0]);
  new DataView(out.buffer).setUint32(2, frame >>> 0);
  out.set(opus, 6);
  return out;
}
export function unpackBoard(data: Uint8Array): { kind: number; last: boolean; frame: number; opus: Uint8Array } | null {
  if (data.length < 6 || data.length > 4096 || data[0] > KIND.fx) return null;
  return { kind: data[0], last: data[1] === 1, frame: new DataView(data.buffer, data.byteOffset).getUint32(2), opus: data.slice(6) };
}
