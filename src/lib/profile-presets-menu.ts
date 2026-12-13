import { menu, type MenuItem } from './menu.svelte.ts';
import { ui } from './ui.svelte.ts';
import { profilePresets, type ProfilePreset } from './profile-presets.svelte.ts';

// The "Profile presets" entries of the profile card's right-click menu: save your profile under a name, pick a
// saved one, and rename, replace or delete one. Each step is a small menu at the same place, as the other menus do it.

// A dialog says what went wrong. Called after the prompt that started it has closed (a prompt closes itself
// right after its answer, and would take a dialog opened at the same moment with it).
export function problem(text: string): void {
  if (!text) return;
  ui.prompt = { title: 'Profile presets', label: '', confirm: 'OK', input: 'none', text, onsubmit: () => {} };
}

export function saveCurrent(): void {
  ui.prompt = {
    title: 'Save profile preset', label: 'Name', confirm: 'Save', input: 'text', initial: profilePresets.suggestName(),
    text: 'Saves your avatar, banner, profile card background and user card as they are now.',
    onsubmit: async name => problem(await profilePresets.add(name))
  };
}

export function rename(p: ProfilePreset): void {
  ui.prompt = { title: 'Rename profile preset', label: 'Name', confirm: 'Rename', input: 'text', initial: p.name, onsubmit: name => profilePresets.rename(p.id, name) };
}

export function replace(p: ProfilePreset): void {
  ui.prompt = {
    title: 'Replace profile preset', label: '', confirm: 'Replace', input: 'none',
    text: `Replace "${p.name}" with your profile as it is now?`,
    onsubmit: async () => problem(await profilePresets.update(p.id))
  };
}

export function remove(p: ProfilePreset): void {
  ui.prompt = {
    title: 'Delete profile preset', label: '', confirm: 'Delete', danger: true, input: 'none',
    text: `Delete "${p.name}"? Your current profile stays as it is.`,
    onsubmit: () => { void profilePresets.remove(p.id); }
  };
}

// A menu of the saved presets to choose the one an action is for
function choose(header: string, then: (p: ProfilePreset) => void): void {
  menu.showAt(menu.last.x, menu.last.y, [
    { header: true, label: header },
    ...profilePresets.list.map(p => ({ label: p.name, action: () => then(p) }))
  ]);
}

export function profilePresetItems(): MenuItem[] {
  const items: MenuItem[] = [
    { header: true, label: 'Profile presets' },
    { label: 'Save current as preset...', action: saveCurrent }
  ];
  if (!profilePresets.list.length) return [...items, { label: 'No presets yet', disabled: true }];
  items.push({ separator: true, label: '' });
  for (const p of profilePresets.list) items.push({ label: p.name, action: async () => problem(await profilePresets.apply(p.id)) });
  items.push(
    { separator: true, label: '' },
    { label: 'Rename...', action: () => choose('Rename which preset?', rename) },
    { label: 'Replace with current...', action: () => choose('Replace which preset?', replace) },
    { label: 'Delete...', danger: true, action: () => choose('Delete which preset?', remove) }
  );
  return items;
}
