// "Simplify the look while streaming": whether the app is in that state right now (the decision is src/core/stream-lite.ts). While it
// is, the root element carries data-stream-lite (App.svelte), src/stream-lite.css turns the blur off, and CustomBg.svelte stops the
// moving backgrounds.
import { share } from './share.svelte.ts';
import { watchFileStreamState } from './watch-file-stream.svelte.ts';
import { store } from './settings.svelte.ts';
import { streamLiteActive, type StreamFacts } from '../core/stream-lite.ts';

class StreamLite {
  // What is streaming right now, read from the share and Watch Together state (both reactive)
  get facts(): StreamFacts {
    const w = [...watchFileStreamState.watchers.values()].flat();
    return {
      sharingScreen: !!share.stream && share.kind === 'screen',
      watching: share.watches.filter(x => x.kind === 'screen').map(x => x.state),
      watchTogether: watchFileStreamState.streamers.size > 0 || w.some(x => x.state !== 'failed')
    };
  }

  get active(): boolean {
    return streamLiteActive(store.settings.streamLite !== false, this.facts);
  }
}

export const streamLite = new StreamLite();
