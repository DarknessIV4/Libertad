// Message times. Every message carries the moment it was sent in UTC (milliseconds since 1970-01-01T00:00:00Z, what Date.now() gives on any
// machine whatever its time zone). Each machine turns that one instant into its own clock and calendar when it shows it, so two people in
// different time zones see the same message at their own local times.

// "14:05" in the viewer's time zone
export const clockOf = (at: number): string => new Date(at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });

// The viewer's calendar day, as a number that changes at their local midnight (to tell when a new day starts in a log)
export const dayOf = (at: number): number => { const d = new Date(at); return d.getFullYear() * 10000 + (d.getMonth() + 1) * 100 + d.getDate(); };

// "Today", "Yesterday", or the date in the viewer's own format
export function dayLabel(at: number, now = Date.now()): string {
  const d = dayOf(at);
  if (d === dayOf(now)) return 'Today';
  if (d === dayOf(now - 86400000)) return 'Yesterday';
  return new Date(at).toLocaleDateString([], { weekday: 'short', year: 'numeric', month: 'short', day: 'numeric' });
}

// Full date and time in the viewer's zone, with the zone named, and the UTC instant it comes from (for a tooltip)
export function fullTime(at: number): string {
  const local = new Date(at).toLocaleString([], { weekday: 'long', year: 'numeric', month: 'long', day: 'numeric', hour: 'numeric', minute: '2-digit', second: '2-digit', timeZoneName: 'short' });
  return `${local}\nUTC ${new Date(at).toISOString().replace('T', ' ').replace(/\.\d+Z$/, '')}`;
}

// How long something has been going on: 0:07, 12:45, 1:02:03
export function elapsedOf(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000)), h = Math.floor(s / 3600), m = Math.floor(s / 60) % 60;
  const two = (n: number) => String(n).padStart(2, '0');
  return h ? `${h}:${two(m)}:${two(s % 60)}` : `${m}:${two(s % 60)}`;
}
