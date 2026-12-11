// The note a person sees once before starting or accepting a group call: the relay sees your IP address, and members may see each
// other's. The same kind of note as the share and swarm ones (shareNoticeSeen, swarmNoticeSeen). Resolves true to go on.
import { store } from './settings.svelte.ts';
import { ui } from './ui.svelte.ts';
import { GROUP_NOTICE } from './group-ui.ts';

export function groupNotice(): Promise<boolean> {
  if (store.settings.groupNoticeSeen) return Promise.resolve(true);
  return new Promise(resolve => {
    let answered = false;
    ui.prompt = {
      title: 'Group call', label: '', confirm: 'Join', cancel: 'Cancel', input: 'none', text: GROUP_NOTICE,
      onsubmit: () => { answered = true; store.settings.groupNoticeSeen = true; store.saveSettings(); resolve(true); },
      oncancel: () => { if (!answered) resolve(false); }
    };
  });
}
