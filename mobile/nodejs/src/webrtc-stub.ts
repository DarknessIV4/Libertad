// Stands in for `webrtc-polyfill` in the Android backend (build-node.mjs aliases it here).
//
// WebTorrent's WebRTC peers come from `webrtc-polyfill`, which needs `node-datachannel`, a native addon that is not built for
// phones (and uses top-level await, which the bundle format here does not allow). Without these three, WebTorrent reports "no WebRTC
// support" and leaves ws:/wss: trackers and WebRTC peers out; the udp and http trackers and the DHT, which is what torrents
// use, work as on the desktop. (The desktop engine has the same limit: it says its Node can not talk to WebRTC trackers.)
export const RTCPeerConnection = undefined;
export const RTCSessionDescription = undefined;
export const RTCIceCandidate = undefined;
