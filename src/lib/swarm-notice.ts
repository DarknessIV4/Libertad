// The note a viewer sees once before it connects to other viewers: the same for a shared screen and a streamed file.
import { store } from './settings.svelte.ts';
import { ui } from './ui.svelte.ts';

export function swarmNotice(rateKbps = 0): Promise<boolean> {
  if (store.settings.swarmNoticeSeen) return Promise.resolve(true);
  return new Promise(resolve => {
    let answered = false;
    ui.prompt = {
      title: 'Shared stream', label: '', confirm: 'Allow', cancel: 'Watch directly', input: 'none',
      text: 'This stream is shared between viewers. You will connect to some of the other viewers, and they will see your IP address. You can watch directly from the sharer instead.',
      option: {
        label: rateKbps ? `Pass the stream on at the host's bitrate setting (${Math.round(rateKbps / 100) / 10} Mbit/s)` : "Pass the stream on at the host's bitrate setting",
        note: 'Turning this off uses your own upload limit from Settings instead. A low limit makes you a receive-only viewer, which can lower the quality for part of the swarm.',
        initial: store.settings.swarmMatchHost !== false
      },
      onsubmit: (_v, opt) => { answered = true; store.settings.swarmNoticeSeen = true; if (opt !== undefined) store.settings.swarmMatchHost = opt; store.saveSettings(); resolve(true); },
      oncancel: () => { if (!answered) resolve(false); }
    };
  });
}
