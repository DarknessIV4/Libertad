// Stands in for the `electron` module in the Android backend (build-node.mjs aliases it here).
//
// electron/subtitles.ts (shared with the desktop app) fetches through Electron's `net.fetch`, which is the same call as the
// standard `fetch` (redirect: 'manual' and an AbortSignal included). Node 18 has `fetch`, so that is all the backend needs.
// Nothing else of Electron is used by the modules the backend shares.
export const net = {
  fetch: (url: string, init?: RequestInit): Promise<Response> => fetch(url, init)
};
