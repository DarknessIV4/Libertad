// What the voice stage (ui/VoiceStage.svelte) needs to know to show a saved group's call the way it shows a server's voice channel:
// the stand-in session of the call (lib/group-media.svelte.ts), and how this app knows each person of it. Without one, the stage
// shows the voice channel of the server on screen.
import type { Session } from './session.svelte.ts';
import type { User } from '../core/client.ts';
import type { BannerView } from '../core/banner.ts';

export interface StageView {
  // The call's stand-in session: everybody of the call is in its one room
  session: Session;
  // The name on the stage's bar (the group's name)
  title: string;
  // The name and the picture I know a person by, the person being a user of the stand-in session
  name(u: User): string;
  avatar(session: number): string | null;
  // Whether a person is speaking now
  talking(session: number): boolean;
  // My own card background (the others' are not sent in a group); the key is what pausing it is kept under
  background(session: number): BannerView | null;
  backgroundKey: { hash: string; name: string };
  // Right-click on a person's tile
  menu(e: MouseEvent, u: User): void;
}
