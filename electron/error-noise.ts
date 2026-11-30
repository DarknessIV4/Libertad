// Errors the main process must survive without a dialog. Friends and calls run over UTP/UDP, and torrents talk to strangers: a peer
// that vanishes mid-handshake, or sends something at the moment its torrent is being let go, raises an error on an object nobody owns
// any more. That is routine network noise, not a bug in this app.

export const NETWORK_CODES = /^(UTP_|ECONNRESET|ECONNREFUSED|ECONNABORTED|EPIPE|ETIMEDOUT|EHOSTUNREACH|ENETUNREACH|ENETDOWN|EADDRNOTAVAIL|CHANNEL_CLOSED|STREAM_DESTROYED)/;

const textOf = (err: unknown): { code: string; text: string } => {
  const e = err as { code?: unknown; message?: unknown; stack?: unknown } | null;
  return {
    code: typeof e?.code === 'string' ? e.code : '',
    text: `${typeof e?.message === 'string' ? e.message : ''}\n${typeof e?.stack === 'string' ? e.stack : ''}`
  };
};

export function isNetworkNoise(err: unknown): boolean {
  const { code, text } = textOf(err);
  return NETWORK_CODES.test(code) || /\b(UTP_[A-Z]+|ECONNRESET)\b/.test(text) || /node_modules\/(utp-native|udx-native|hyperdht|@hyperswarm)\b/.test(text) && /ECONN|EPIPE|ETIMEDOUT|reset|closed|destroyed/i.test(text);
}

// A torrent peer's connection that outlived its torrent: its handshake or request is handled after the torrent was destroyed and
// reads a field that is null by then ("Cannot read properties of null (reading 'dht')"). What a peer sends is nobody's bug here.
const TORRENT_PEER = /node_modules[\\/](webtorrent|bittorrent-protocol|bittorrent-dht|bittorrent-tracker|bittorrent-lsd|ut_metadata|ut_pex|torrent-discovery|load-ip-set|simple-peer)[\\/]/;
export function isTorrentPeerNoise(err: unknown): boolean {
  const { text } = textOf(err);
  return TORRENT_PEER.test(text);
}

export const isIgnorable = (err: unknown): boolean => isNetworkNoise(err) || isTorrentPeerNoise(err);
