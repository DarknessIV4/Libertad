// Where a new sketch is shared: the group call on screen, else the server
import { groupMedia } from './group-media.svelte.ts';
import { sessions } from './session.svelte.ts';

export const voiceGroup = () => groupMedia.session ?? sessions.active ?? null;
