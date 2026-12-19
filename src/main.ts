import './lib/migrate-old-name.ts';
// First, so every WebRTC connection and listener made later is counted by Settings > Developer
import './lib/dev-stats.ts';
import { mount } from 'svelte';
// Inter, bundled: the font files are served by the app itself
import '@fontsource-variable/inter/wght.css';
import '@fontsource-variable/inter/wght-italic.css';
import './app.css';
import App from './App.svelte';
// After the components' styles, so themes override them
import './themes.css';
import './rounded.css';
import './glass.css';
import './stream-lite.css';
import { startTray } from './lib/tray.svelte.ts';
import { startTextMenu } from './lib/text-menu.ts';
import { startShortcuts } from './lib/shortcuts.svelte.ts';
import { startHints } from './lib/hints.ts';
import { youtubeAccount } from './lib/youtube-account.svelte.ts';
import { serverStatus } from './lib/server-status.svelte.ts';
import { startBackground } from './lib/background.ts';
import { p2p } from './lib/p2p.svelte.ts';

mount(App, { target: document.getElementById('app')! });
startTray();
startShortcuts();
startTextMenu();
startHints();
serverStatus.start();
startBackground();
// The account check and the friend network start right after the first frame is on screen, so they do not delay it.
// The timer covers a window that starts hidden and draws no frame.
let later = false;
const afterPaint = () => {
  if (later) return;
  later = true;
  youtubeAccount.refresh();
  p2p.boot();
};
requestAnimationFrame(() => setTimeout(afterPaint));
setTimeout(afterPaint, 500);
