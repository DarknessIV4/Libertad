// When the app simplifies its look: while a screen is shared or watched, or a Watch Together stream runs. No imports and no browser
// objects, so it runs in Node (test/stream-lite.test.ts).
//
// A decoded stream is a picture that changes 60 times a second, and everything blurred or animated near it is drawn again each time:
// a panel with a blurred see-through background over a moving picture (the stream, or a GIF or video behind the panel) is blurred
// again for every frame, on the same graphics chip that decodes the stream. So while a stream runs the blur is off and the moving
// backgrounds stand still (src/stream-lite.css, src/ui/CustomBg.svelte); everything comes back when it ends.

export type StreamState = 'connecting' | 'live' | 'failed';

export interface StreamFacts {
  // this computer shares its screen
  sharingScreen: boolean;
  // the states of the screens being watched
  watching: StreamState[];
  // a Watch Together stream is sent from here, or watched here
  watchTogether: boolean;
}

// A stream that failed is no reason; one that is still connecting is, so the look does not change twice
export const isStreaming = (f: StreamFacts): boolean => f.sharingScreen || f.watchTogether || f.watching.some(s => s !== 'failed');

export const streamLiteActive = (enabled: boolean, f: StreamFacts): boolean => enabled && isStreaming(f);
