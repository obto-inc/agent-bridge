'use strict';

// DZ-B1 B1-4 — the browser driver's hard rules, as pure functions so tests can
// pin them. The daemon enforces these; the model and the server are not trusted
// to. See DEVZONE_DZB1_BROWSER_CONTROL §6 (security model).

// Suffixes under which each label belongs to a different owner. A grant for
// one of these is per subdomain (alice.github.io is not bob.github.io).
const SHARED_SUFFIXES = new Set([
  'co.uk', 'org.uk', 'ac.uk', 'gov.uk', 'me.uk', 'com.au', 'net.au', 'org.au', 'co.in', 'net.in', 'org.in',
  'gov.in', 'co.jp', 'co.nz', 'com.br', 'com.mx', 'co.za', 'com.sg', 'com.cn', 'com.hk', 'co.kr', 'com.tr',
  'github.io', 'gitlab.io', 'lovable.app', 'vercel.app', 'netlify.app', 'herokuapp.com', 'pages.dev',
  'workers.dev', 'web.app', 'firebaseapp.com', 'appspot.com', 'azurewebsites.net', 'cloudfront.net',
  'blogspot.com', 'wordpress.com', 'substack.com', 'medium.com', 'notion.site', 'replit.app', 'onrender.com',
  'fly.dev', 'railway.app', 'glitch.me', 'obto.co',
]);

const isIp = (h) => /^\d{1,3}(\.\d{1,3}){3}$/.test(h) || h.indexOf(':') !== -1;

// Cloud instance metadata endpoints must never be opened or granted by any path.
const BLOCKED_HOSTS = new Set([
  '169.254.169.254', 'metadata.google.internal', 'metadata.goog', '100.100.100.200', 'fd00:ec2::254',
]);

// Local / private-network hosts. Local developers may still allow `localhost`
// explicitly via the local CLI, but remote DevZone grant cards cannot unlock them.
const isPrivateHost = (host) => {
  const h = String(host || '').toLowerCase().replace(/\.$/, '').replace(/^\[|\]$/g, '');
  if (!h) return true;
  if (h === 'localhost' || h.endsWith('.localhost') || h.endsWith('.local') || h.endsWith('.internal')) return true;
  if (h === '::1' || h === '::' || /^f[cd][0-9a-f]{2}:/i.test(h) || /^fe[89ab][0-9a-f]:/i.test(h)) return true;
  const v4 = h.startsWith('::ffff:') ? h.slice(7) : h;
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(v4);
  if (!m) return false;
  const a = Number(m[1]), b = Number(m[2]);
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 169 && b === 254) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 100 && b >= 64 && b <= 127) return true;
  return false;
};

// The site a grant is keyed by: the registrable domain of an http(s) URL, or the
// host itself for localhost and IP addresses. null for any other scheme, embedded
// credentials, or cloud metadata hosts.
const siteOf = (rawUrl) => {
  let u;
  try { u = new URL(String(rawUrl || '').trim()); } catch (_) { return null; }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
  if (u.username || u.password) return null;
  const host = u.hostname.toLowerCase().replace(/\.$/, '').replace(/^\[|\]$/g, '');
  if (!host || BLOCKED_HOSTS.has(host)) return null;
  if (host === 'localhost' || isIp(host)) return host;
  const labels = host.split('.');
  if (labels.length <= 2) return host;
  const last2 = labels.slice(-2).join('.');
  if (SHARED_SUFFIXES.has(last2)) return labels.slice(-3).join('.');
  return last2;
};

// Accepts a URL, a host or a bare site ("linkedin.com") from the CLI.
const siteFromInput = (input) => {
  const s = String(input || '').trim();
  if (!s) return null;
  return siteOf(/^[a-z]+:\/\//i.test(s) ? s : 'https://' + s);
};

// One owner, several registrable domains: a web app that moves between them while
// signing in or loading (outlook.office.com redirects to outlook.cloud.microsoft and
// signs in on login.microsoftonline.com). A grant for any member covers the family.
// Only add families owned by a single company.
const SITE_FAMILIES = [
  ['office.com', 'office365.com', 'office.net', 'cloud.microsoft', 'microsoft.com', 'microsoftonline.com',
    'live.com', 'outlook.com', 'msauth.net', 'msftauth.net', 'live.net'],
  ['google.com', 'googleusercontent.com', 'gstatic.com', 'youtube.com'],
];
const FAMILY_OF = new Map();
SITE_FAMILIES.forEach((fam, i) => fam.forEach((s) => FAMILY_OF.set(s, i)));
const familySites = (site) => (FAMILY_OF.has(site) ? SITE_FAMILIES[FAMILY_OF.get(site)] : [site]);

const levelOk = (g, need) => (need === 'read' ? g === 'read' || g === 'act' : g === 'act');
const OWN = Object.prototype.hasOwnProperty;

// grants: { "<site>": "read" | "act" }. need: "read" | "act".
const hasGrant = (grants, site, need) => {
  if (!site || !grants || typeof grants !== 'object') return false;
  return familySites(site).some((s) => OWN.call(grants, s) && levelOk(grants[s], need));
};

// A URL safe to put in the audit log or a result: scheme + host + path, no creds, query or hash.
const redactUrl = (rawUrl) => {
  try {
    const u = new URL(String(rawUrl || ''));
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return u.protocol;
    return u.protocol + '//' + u.host + u.pathname;
  } catch (_) { return ''; }
};

// Strip invisible/zero-width characters and turn separators into spaces so
// obfuscated labels like "S\u200bend", "check-out", or "api_key" cannot evade guards.
const normalizeGuardText = (s) => String(s || '')
  .replace(/[\u00AD\u200B-\u200F\u202A-\u202E\u2060-\u206F\uFEFF]/g, '')
  .replace(/[-_]+/g, ' ')
  .replace(/\s+/g, ' ')
  .trim();

const SENSITIVE_AUTOCOMPLETE = /\b(cc-[a-z-]+|one-time-code|current-password|new-password)\b/i;
const SENSITIVE_WORDS = new RegExp([
  'password', 'passcode', 'passphrase', '\\bpass\\b', '\\bpwd\\b',
  'card.?(no|num|number)', 'credit.?card', 'debit.?card', '\\bcvv', '\\bcvc', '\\bcsc\\b', 'security.?code', 'expir',
  '\\botp\\b', 'one.?time', 'verification.?code', '\\b2fa\\b', '\\bmfa\\b', 'auth(entication)?.?code',
  '\\bssn\\b', 'social.?security', 'passport', '\\biban\\b', 'routing', 'sort.?code', 'account.?(no|num|number)',
  'bank.?account', '\\bswift\\b', 'driver.?licen', 'national.?id',
  '\\bpin\\b', 'tax.?id', '\\baadhaar', '\\bpan.?(no|number)',
  'api.?key', 'secret.?key', 'private.?key', 'access.?token', 'seed.?phrase', 'recovery.?phrase', 'mnemonic',
].join('|'), 'i');

// Refuses typing into password, payment, one-time-code, bank, secret and ID fields.
// attrs: { type, autocomplete, name, id, label, placeholder, ariaLabel, title }.
// Returns null (allowed) or a reason code.
const fieldRefusal = (attrs) => {
  const a = attrs || {};
  if (String(a.type || '').toLowerCase() === 'password') return 'password_field';
  if (SENSITIVE_AUTOCOMPLETE.test(String(a.autocomplete || ''))) return 'sensitive_field';
  const words = [a.name, a.id, a.label, a.placeholder, a.ariaLabel, a.title].map(normalizeGuardText).join(' ');
  if (SENSITIVE_WORDS.test(words)) return 'sensitive_field';
  return null;
};

// Clicks that leave the user's account or cannot be undone: buying, paying,
// transferring, deleting an account, and (B1-10, store policy: no sending for the
// user without their confirmation) sending, posting, publishing, replying,
// submitting, connecting and inviting. The agent prepares; the user presses it.
// A later release adds an approval card per action (Commit tier).
const COMMIT_WORDS = new RegExp('\\b(' + [
  'buy( now)?', 'pay( now)?', 'purchase', 'place (your )?order', 'order now', 'check ?out', 'complete (order|purchase)', 'subscribe',
  'cancel subscription', 'unsubscribe', 'upgrade', 'book now', 'reserve',
  'donate', 'transfer', 'send money', 'withdraw', 'wire', 'authorize', 'approve', 'confirm (payment|order|purchase|transfer)',
  'delete (my )?account', 'close (my )?account', 'remove (my )?account',
  'grant access', 'allow access', 'revoke', 'sign out', 'log out', 'reset password', 'change password',
  'merge', 'deploy', 'erase', 'destroy',
  'send', 'send (now|message|email|reply|invite|invitation|request)', 'post', 'post (now|comment|reply)', 'publish', 'reply',
  'reply all', 'submit', 'connect', 'invite', 'tweet', 'repost', 'retweet', 'share now', 'delete', 'confirm', 'accept',
].join('|') + ')\\b', 'i');
// Divy 2026-12-09: inside a course player the agent may press a quiz's own Submit /
// Check answer button (knowledge checks send nothing for the user). Only on a course
// player page, and only when the button says nothing but that.
const COURSE_PLAYERS = [
  { host: /^learning\.servicenow\.com$/i, path: /\/pages\/learning-course\b/i },
];
const QUIZ_BUTTON = /^(submit|submit (answer|answers|quiz)|check|check (my )?(answer|answers))$/i;
const isCoursePlayer = (pageUrl) => {
  let u;
  try { u = new URL(String(pageUrl || '')); } catch (_) { return false; }
  if (u.protocol !== 'https:') return false;
  return COURSE_PLAYERS.some((c) => c.host.test(u.hostname) && c.path.test(u.pathname + u.search));
};
const clickRefusal = (text, pageUrl) => {
  const t = normalizeGuardText(text);
  if (!COMMIT_WORDS.test(t)) return null;
  if (pageUrl && QUIZ_BUTTON.test(t) && isCoursePlayer(pageUrl)) return null;
  return 'commit_action';
};

const ObtoGuards = { siteOf, siteFromInput, isPrivateHost, hasGrant, familySites, redactUrl, fieldRefusal, clickRefusal, isCoursePlayer, SHARED_SUFFIXES, SITE_FAMILIES, BLOCKED_HOSTS };
// B1-6: the same file runs in the OBTO Chrome extension (importScripts), where
// there is no `module`. extension/lib/ holds a byte-identical copy.
if (typeof module !== 'undefined' && module.exports) module.exports = ObtoGuards;
else self.ObtoGuards = ObtoGuards;
