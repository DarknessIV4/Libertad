// The OpenSubtitles.com API wants three things together: an API key (made on the site, under API consumers), and the account's
// username and password. The site's own sign-in (its cookies) is not accepted by the API, so unlike YouTube there is nothing a
// browser can hand over: the three ways in all end with these three values, checked against the API before they are kept.

export interface OsLogin { apiKey: string; username: string; password: string }

export const OS_SITE = 'https://www.opensubtitles.com/en/login';
export const OS_CONSUMERS = 'https://www.opensubtitles.com/en/consumers';

const KEY = /^[A-Za-z0-9]{20,64}$/;

export function cleanLogin(c: Partial<OsLogin> | null | undefined): OsLogin | null {
  const apiKey = String(c?.apiKey ?? '').trim();
  const username = String(c?.username ?? '').trim();
  const password = String(c?.password ?? '');
  if (!KEY.test(apiKey) || !username || username.length > 100 || !password.trim() || password.length > 200) return null;
  return { apiKey, username, password };
}

// Text pasted by the person: the JSON of opensubtitles.json, "name: value" lines, or just three lines (key, username, password)
export function parseLogin(text: string): OsLogin | null {
  const t = text.trim();
  if (!t || t.length > 2000) return null;
  try {
    const j = JSON.parse(t) as Record<string, unknown>;
    if (j && typeof j === 'object') return cleanLogin({ apiKey: String(j.apiKey ?? j.api_key ?? j.key ?? ''), username: String(j.username ?? j.user ?? ''), password: String(j.password ?? j.pass ?? '') });
  } catch { /* not JSON */ }
  const lines = t.split(/\r?\n/).map(l => l.trim()).filter(Boolean);
  const named: Partial<OsLogin> = {};
  for (const l of lines) {
    const m = /^["']?(api[ _-]?key|key|user(?:name)?|login|pass(?:word)?)["']?\s*[:=]\s*["']?(.*?)["']?,?$/i.exec(l);
    if (!m) continue;
    const k = m[1].toLowerCase();
    if (k.includes('key')) named.apiKey = m[2];
    else if (k.startsWith('pass')) named.password = m[2];
    else named.username = m[2];
  }
  const fromNames = cleanLogin(named);
  if (fromNames) return fromNames;
  return lines.length === 3 && KEY.test(lines[0]) ? cleanLogin({ apiKey: lines[0], username: lines[1], password: lines[2] }) : null;
}

// API keys in the text of the site's consumers page: 32 letters and digits, mixed case (which a file hash or an id is not)
export function findApiKeys(pageText: string): string[] {
  const found = new Set<string>();
  for (const m of pageText.matchAll(/(?<![A-Za-z0-9])[A-Za-z0-9]{32}(?![A-Za-z0-9])/g)) {
    if (/[A-Z]/.test(m[0]) && /[a-z]/.test(m[0]) && /\d/.test(m[0])) found.add(m[0]);
  }
  return [...found].slice(0, 6);
}
