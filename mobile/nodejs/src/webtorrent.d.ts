// WebTorrent 2.x (installed under this name by package.json: "npm:webtorrent@^2.8.5") ships no types
declare module 'webtorrent-node18' {
  const WebTorrent: new (opts?: object) => unknown;
  export default WebTorrent;
}
