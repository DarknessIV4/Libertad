import type { CertDetails } from '../core/transport.ts';

export interface PromptRequest {
  title: string;
  label: string;
  confirm: string;
  // The label of the button that closes without confirming (default "Cancel")
  cancel?: string;
  danger?: boolean;
  // multiline: a box for several lines (Enter is a new line, Ctrl or Cmd with Enter saves)
  input?: 'text' | 'password' | 'multiline' | 'none';
  initial?: string;
  text?: string;
  // The most characters the box takes (multiline)
  maxlength?: number;
  // A checkbox under the text; its state is the second argument of onsubmit
  option?: { label: string; note?: string; initial: boolean };
  onsubmit: (value: string, option?: boolean) => void;
  // Closed without confirming
  oncancel?: () => void;
}

export interface CertRequest {
  title: string;
  chain: CertDetails[];
  status?: { ok: boolean; text: string };
}

// App-wide dialogs that can be opened from anywhere (menus, panels)
class Ui {
  prompt = $state<PromptRequest | null>(null);
  cert = $state<CertRequest | null>(null);
  // Which room to enter, asked when connecting to a server that has several (the server's id)
  roomPicker = $state<{ serverId: string } | null>(null);
  settingsOpen = $state(false);
  wizard = $state<'setup' | 'add' | null>(null);
  // Quick audio popover from right-clicking mute (input) or deafen (output)
  quickAudio = $state<{ kind: 'input' | 'output'; x: number; y: number } | null>(null);
  // Sound of the screen share, from right-clicking (or holding, on a phone) the screen button while sharing
  shareSound = $state<{ x: number; y: number } | null>(null);
  // The soundboard's menu, opened by the Soundboard button in the group's bottom bar (x, y: the top of that button)
  soundboardMenu = $state<{ x: number; y: number } | null>(null);
  // The tab the soundboard's menu shows (kept while a window opens over it and it is put back)
  soundboardTab = $state<'playlist' | 'effects'>('playlist');
  // The soundboard's settings window (opened by the gear in the soundboard menu)
  soundboardSettings = $state(false);
  settingsTab = $state<'quick' | 'voice' | 'groups' | 'sounds' | 'appearance' | 'accessibility' | 'files' | 'addons' | 'system' | 'developer' | 'devices' | 'identities' | 'voice-input' | 'themes' | 'interface' | 'shortcuts' | 'networking' | 'accounts' | 'customization'>('quick');
  publicServers = $state(false);
  // The New group window
  newGroup = $state(false);
  // The choice between Call Everyone and Start Call for a saved group (its id)
  callChoice = $state<string | null>(null);
  // The voice channel that choice is for ('' is the group's own Call)
  callChoiceCh = $state('');
  // The group whose Roles window is open (its id)
  groupRoles = $state<string | null>(null);
  // The settings window of a channel of a group (the group's id, and the channel's id as the group's rules know it)
  channelSettings = $state<{ group: string; channel: string } | null>(null);
  // A group whose Invite picker is to be opened (from the group's menu); the member list takes it and clears it
  groupInvite = $state<string | null>(null);
  serverInfo = $state(false);
  // Image shown large (clicked in the chat or in a description)
  image = $state<string | null>(null);
  // Set by the toolbar to open the own profile with the description editor
  editDescription = $state(false);
  // Add-server dialog, optionally prefilled (from the public list)
  addServer = $state<{ host?: string; port?: number; label?: string } | null>(null);
  // Channel dialog: create a subchannel of `parent`, or edit channel `id`
  channelDialog = $state<{ mode: 'create'; parent: number } | { mode: 'edit'; id: number; tab?: 'general' | 'permissions' | 'groups' } | null>(null);
  // Session whose connection information is shown
  userInfo = $state<number | null>(null);
  // Description preview of a channel in the tree, opened from its menu at that point
  channelPreview = $state<{ id: number; x: number; y: number } | null>(null);
  // Profile card of a person, opened next to the area that was clicked
  // el: what was clicked, followed when the list scrolls; anchor: its box at the time (or a point)
  profile = $state<{ session: number; anchor: { left: number; top: number; right: number; bottom: number }; el?: Element } | null>(null);
  // Set when a panel was opened on a layout where it is an overlay
  panelOpen = $state(false);
  // The window is hidden or minimized and Settings > System > Throttle when hidden is on: the main view is not
  // drawn, files are not fetched by themselves. Voice, chat and profiles carry on (see lib/background.ts)
  hidden = $state(false);
}

export const ui = new Ui();
