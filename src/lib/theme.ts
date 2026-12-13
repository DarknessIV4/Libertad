// Color schemes: the fixed ones live in themes.css; "custom" is built from the user's own colors,
// written onto the root element as CSS variables.

export const CUSTOM_KEYS = [
  'rail', 'bg-0', 'bg-1', 'bg-2', 'bg-3', 'bg-hover', 'bg-active', 'line',
  'text', 'text-dim', 'text-faint',
  'accent', 'accent-hover', 'accent-text',
  'speaking', 'danger', 'warn', 'link'
] as const;
export type CustomKey = typeof CUSTOM_KEYS[number];
export type CustomColors = Record<CustomKey, string>;

// label: the name shown in Settings. hint: a plain sentence on where the color is used. The "?" beside each color
// shows the hint and a miniature of the app with that spot highlighted (ColorPreview.svelte).
export type ColorItem = { key: CustomKey; label: string; hint: string };
export const CUSTOM_GROUPS: { title: string; items: ColorItem[] }[] = [
  { title: 'Backgrounds', items: [
    { key: 'rail', label: 'Server bar', hint: 'The narrow strip on the far left that holds your server and friend icons.' },
    { key: 'bg-0', label: 'Darkest layer', hint: 'Text boxes and search fields, your own user panel at the bottom left, code blocks, and the footer of dialogs.' },
    { key: 'bg-1', label: 'Side panels', hint: 'The title bar at the top, the channel list on the left, the members panel, and the background of menus and dialogs.' },
    { key: 'bg-2', label: 'Chat background', hint: 'The big middle area where messages and calls are shown. It is also what you see behind everything else.' },
    { key: 'bg-3', label: 'Buttons and cards', hint: 'Normal buttons, the message box, avatars without a picture, server icons that are not selected, and cards.' },
    { key: 'bg-hover', label: 'Mouse over', hint: 'The color an item turns while the mouse is over it, such as a channel, a member or a button.' },
    { key: 'bg-active', label: 'Selected or pressed', hint: 'The color of the channel you are in, the item you are pressing, and the highlighted entry in a menu.' },
    { key: 'line', label: 'Borders and dividers', hint: 'The thin lines between panels and around boxes, buttons and cards.' }
  ] },
  { title: 'Text', items: [
    { key: 'text', label: 'Main text', hint: 'Messages, names, titles and everything you read most.' },
    { key: 'text-dim', label: 'Softer text', hint: 'Less important text: channel names you are not in, descriptions, and the small print under settings.' },
    { key: 'text-faint', label: 'Faintest text', hint: 'Times next to messages, hints inside empty text boxes, and small arrows and icons that stay in the background.' },
    { key: 'link', label: 'Links', hint: 'Web addresses and other clickable links in messages and dialogs.' }
  ] },
  { title: 'Highlight color', items: [
    { key: 'accent', label: 'Highlight', hint: 'The main color of the app: the server you are on, the main buttons (like Send or Connect), selected options, and your own message marks.' },
    { key: 'accent-hover', label: 'Highlight, mouse over', hint: 'What the highlight color turns into while the mouse is over a main button.' },
    { key: 'accent-text', label: 'Text on highlight', hint: 'The text or icon drawn on top of the highlight color, for example the letters on a main button. It must be easy to read on the highlight.' }
  ] },
  { title: 'Status colors', items: [
    { key: 'speaking', label: 'Speaking / online', hint: 'The ring around someone who is talking, the dot beside people in a voice channel, and sharing or watching indicators.' },
    { key: 'danger', label: 'Muted, errors, delete', hint: 'Muted or deafened icons, unread-count badges, error messages and Delete or Leave buttons.' },
    { key: 'warn', label: 'Warnings', hint: 'Notices that need attention, such as a channel with a description to read or a setting that may cause problems.' }
  ] }
];

// The same values as Dark, the starting point of a new custom scheme
export const CUSTOM_DEFAULTS: CustomColors = {
  'rail': '#0e0f11', 'bg-0': '#0e0f11', 'bg-1': '#141518', 'bg-2': '#1a1b1f', 'bg-3': '#222429',
  'bg-hover': '#27292e', 'bg-active': '#2f3238', 'line': '#2a2c32',
  'text': '#e6e7ea', 'text-dim': '#a0a3ab', 'text-faint': '#6c6f78',
  'accent': '#7c6cff', 'accent-hover': '#8f81ff', 'accent-text': '#ffffff',
  'speaking': '#3bd16f', 'danger': '#f0504a', 'warn': '#e8b23c', 'link': '#6fb3ff'
};

const HEX = /^#[0-9a-f]{6}$/i;
export function isHex(v: unknown): v is string { return typeof v === 'string' && HEX.test(v); }

// Keep only valid colors; anything missing falls back to the default
export function cleanColors(raw: unknown): CustomColors {
  const out = { ...CUSTOM_DEFAULTS };
  if (raw && typeof raw === 'object') {
    for (const k of CUSTOM_KEYS) {
      const v = (raw as Record<string, unknown>)[k];
      if (isHex(v)) out[k] = v.toLowerCase();
    }
  }
  return out;
}

// Light backgrounds get light native controls (scroll bars, form widgets)
function isLight(hex: string): boolean {
  const n = parseInt(hex.slice(1), 16);
  const lin = (c: number) => { c /= 255; return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4; };
  const l = 0.2126 * lin((n >> 16) & 255) + 0.7152 * lin((n >> 8) & 255) + 0.0722 * lin(n & 255);
  return l > 0.4;
}

export function applyCustom(el: HTMLElement, colors: CustomColors) {
  for (const k of CUSTOM_KEYS) el.style.setProperty(`--${k}`, colors[k]);
  el.style.setProperty('color-scheme', isLight(colors['bg-2']) ? 'light' : 'dark');
}

export function clearCustom(el: HTMLElement) {
  for (const k of CUSTOM_KEYS) el.style.removeProperty(`--${k}`);
  el.style.removeProperty('color-scheme');
}

// Inline style for a swatch (the miniature in Settings) so it shows the custom colors
export function customStyle(colors: CustomColors): string {
  return CUSTOM_KEYS.map(k => `--${k}:${colors[k]}`).join(';');
}

// The colors a color scheme has right now, read from the page (for starting a custom scheme from the one in use)
export function readThemeColors(id: string): Partial<CustomColors> {
  const probe = document.createElement('div');
  probe.setAttribute('data-theme-preview', id);
  probe.style.display = 'none';
  document.body.appendChild(probe);
  const cs = getComputedStyle(probe);
  const out: Partial<CustomColors> = {};
  for (const k of CUSTOM_KEYS) {
    const v = cs.getPropertyValue(`--${k}`).trim();
    if (isHex(v)) out[k] = v.toLowerCase();
  }
  probe.remove();
  return out;
}
