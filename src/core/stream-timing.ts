// Timings of a screen share that more than one file has to agree on. No imports and no browser objects.

// A screen that shows nothing new for IDLE_AFTER_MS is sent at IDLE_FPS. It is not 1 any more: a still screen costs almost nothing to
// send at 5 frames a second (an unchanged frame is a few hundred bytes), and a change the motion check is too coarse to see (a
// clock, one letter) is on the viewer's screen within 200 ms instead of up to a second later.
export const IDLE_AFTER_MS = 2000;
export const IDLE_FPS = 5;

// When nothing arrives from the capture for this long, the last picture is sent again. Without it a still screen can send nothing
// at all (some captures only deliver a frame when something changed) and the viewers' stall timer takes that for a dead stream.
export const KEEPALIVE_MS = 1000;

// How often the swarm's encoder makes a keyframe on its own. A keyframe of a 1440p screen is many times the size of the frames
// around it, and sending one is what makes a stream hiccup, so while the screen moves nothing is made on a schedule: a viewer that
// needs one asks (SwarmNode.askKey, at most one every 2 seconds for everybody). On a still screen a keyframe is cheap, so the
// shorter interval stays there as a safety net.
export const KEY_EVERY_ACTIVE_MS = 20_000;
export const KEY_EVERY_IDLE_MS = 4_000;

export const keyEvery = (idle: boolean): number => (idle ? KEY_EVERY_IDLE_MS : KEY_EVERY_ACTIVE_MS);
