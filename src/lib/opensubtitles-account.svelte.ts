import { desktop } from './native.ts';

// The OpenSubtitles.com login of the desktop app (see electron/opensubtitles-account.ts). The web build has none.
// The API takes an API key plus the account's username and password; the site's own sign-in is not accepted by it.
class OpensubtitlesAccount {
  signedIn = $state(false);
  username = $state('');
  busy = $state(false);
  error = $state('');
  // The sign-in dialog with its three ways in, and the one with just the three boxes
  dialog = $state(false);
  form = $state(false);
  // API keys the in-app window found on the site's page
  keys = $state<string[]>([]);

  private apply(a: { signedIn: boolean; username: string }) {
    this.signedIn = a.signedIn;
    this.username = a.username;
  }
  async refresh() {
    if (!desktop) return;
    try { this.apply(await desktop.opensubtitles.account()); } catch { /* keeps what it knew */ }
  }
  signIn() { if (!desktop || this.busy) return; this.error = ''; this.keys = []; this.dialog = true; }
  openForm() { if (!desktop || this.busy) return; this.error = ''; this.form = true; }

  // The three boxes. Returns whether the API accepted the login; the error says why not.
  async save(c: { apiKey: string; username: string; password: string }): Promise<boolean> {
    return this.run(() => desktop!.opensubtitles.save(c));
  }
  // Text pasted by the person (opensubtitles.json, "name: value" lines or three lines)
  async paste(text: string): Promise<boolean> {
    return this.run(() => desktop!.opensubtitles.paste(text));
  }
  private async run(f: () => Promise<{ signedIn: boolean; username: string; error?: string }>): Promise<boolean> {
    if (!desktop || this.busy) return false;
    this.busy = true;
    this.error = '';
    let ok = false;
    try {
      const r = await f();
      this.apply(r);
      if (r.error) this.error = r.error;
      else if (this.signedIn) { ok = true; this.dialog = false; this.form = false; }
    } catch (e) { this.error = `Could not sign in: ${(e as Error).message}`; }
    this.busy = false;
    return ok;
  }
  async openSite(which: 'login' | 'consumers') {
    try { await desktop?.opensubtitles.openSite(which); } catch (e) { this.error = `Could not open your browser: ${(e as Error).message}`; }
  }
  // The in-app window: resolves when it closes; `keys` holds what it read on the site's page
  async windowKeys() {
    if (!desktop || this.busy) return;
    this.busy = true;
    this.error = '';
    try {
      this.keys = (await desktop.opensubtitles.window()).keys;
      if (!this.keys.length) this.error = 'No API key was found. Make one on the site (API consumers, New consumer), then paste it into the box below.';
    } catch (e) { this.error = `Could not open the window: ${(e as Error).message}`; }
    this.busy = false;
  }
  async signOut() {
    if (!desktop || this.busy) return;
    this.busy = true;
    this.error = '';
    try { this.apply(await desktop.opensubtitles.signOut()); }
    catch (e) { this.error = `Could not sign out: ${(e as Error).message}`; }
    this.busy = false;
  }
}

export const opensubtitlesAccount = new OpensubtitlesAccount();
