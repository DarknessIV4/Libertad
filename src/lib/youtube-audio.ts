// YouTube videos as sounds of the soundboard's playlist: a video is a track whose path is "yt:<video id>" and whose name is its title. Its audio
// is fetched by the desktop app (electron/youtube-audio.ts) and played like a file; the phone has no way to fetch it, so it is not offered there.
import { desktop } from './native.ts';
import type { YoutubeResult } from '../core/youtube-search.ts';

export const YT_PREFIX = 'yt:';
export const isYoutubeTrack = (path: string): boolean => path.startsWith(YT_PREFIX);
export const youtubeTrack = (r: YoutubeResult) => ({ path: `${YT_PREFIX}${r.id}`, name: r.title });

// Once fetched, a video is a file of the app's data and plays under that path; this tells whether a path is the file of that video
export const isSavedVideo = (path: string, id: string): boolean => path.includes(` [${id}].`) && !path.startsWith(YT_PREFIX);

export const youtubeAudio = desktop?.youtube?.audio ?? null;
export const youtubeAudioProgress = desktop?.youtube?.onAudioProgress ?? null;
// The music kept in the app's data (desktop only)
export const youtubeLibrary = desktop?.youtube?.library ?? null;
export const youtubeSearch = desktop?.youtube?.search ?? null;
