// Minimal Slack reader: one list of conversations and threads, newest message first.
// Config comes from ./.env (copy .env.example). HUB_ENV_FILE can point at a shared env file instead.
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { execFile } from 'node:child_process';
import dotenv from 'dotenv';
import { WebClient } from '@slack/web-api';
import { SocketModeClient } from '@slack/socket-mode';

process.on('unhandledRejection', e => console.error('[unhandledRejection]', e?.message || e));
process.on('uncaughtException', e => console.error('[uncaughtException]', e?.message || e));
import { createRequire } from 'node:module';

// standard emoji: short name -> character, ordered as Slack orders them
const emojiData = createRequire(import.meta.url)('emoji-datasource/emoji.json').sort((a, b) => a.sort_order - b.sort_order);
const toChar = (u) => String.fromCodePoint(...u.split('-').map((h) => parseInt(h, 16)));
const standardEmoji = [];
for (const e of emojiData) for (const n of e.short_names) standardEmoji.push([n, toChar(e.unified)]);

dotenv.config({ path: path.join(import.meta.dirname, '.env') });
if (process.env.HUB_ENV_FILE) dotenv.config({ path: process.env.HUB_ENV_FILE.replace(/^~/, os.homedir()) });
const { SLACK_USER_TOKEN, SLACK_APP_TOKEN } = process.env;
const mail = await import('./mail.js'); // after dotenv: reads MAIL_* at load
const m365 = await import('./m365.js');
const jira = await import('./jira.js');
// Which sources are on: HUB_SOURCES=slack,m365,jira (any combination). Unset = every source that has credentials.
const SOURCES = new Set((process.env.HUB_SOURCES || [SLACK_USER_TOKEN && 'slack', process.env.MAIL_CLIENT_ID && 'm365', process.env.JIRA_BASE_URL && 'jira'].filter(Boolean).join(','))
  .split(',').map((x) => x.trim().toLowerCase()).filter(Boolean));
const SLACK = SOURCES.has('slack'), M365 = SOURCES.has('m365'), JIRA = SOURCES.has('jira');
if (SLACK && !SLACK_USER_TOKEN) { console.error('slack is on but SLACK_USER_TOKEN is missing: run ./setup.sh or fill in .env (see README)'); process.exit(1); }
if (!SOURCES.size) { console.error('no sources on: run ./setup.sh (see README)'); process.exit(1); }
console.log('sources:', [...SOURCES].join(', '));
// whose inbox this is: used in the Claude triage prompts
const USER_NAME = process.env.HUB_USER_NAME || 'the user';
const USER_ROLE = process.env.HUB_USER_ROLE || '';

const PORT = Number(process.env.PORT || 4777);
const CACHE = path.join(import.meta.dirname, 'cache.json');
const SEEN = path.join(import.meta.dirname, 'seen.json');
let readState = { seen: {}, muted: [] };
try { readState = { ...readState, ...JSON.parse(fs.readFileSync(SEEN, 'utf8')) }; } catch {}
let seenTimer;
// debounced atomic write: temp file then rename, so a crash never leaves half a file
const saveReadState = () => { clearTimeout(seenTimer); seenTimer = setTimeout(() => { fs.writeFileSync(SEEN + '.tmp', JSON.stringify(readState)); fs.renameSync(SEEN + '.tmp', SEEN); }, 300); };
const isUnread = (r) => !readState.muted.includes(r.kind === 'thread' ? r.channel : r.id) && r.last && r.last.user !== me
  && (!readState.seen[r.id] || +r.last.ts > +readState.seen[r.id]);
const web = new WebClient(SLACK_USER_TOKEN || undefined);

// convos[id]  = { id, name, kind: im|mpim|ch, last }
// threads[key] = { id: key, channel, thread_ts, name, kind: 'thread', parent, last }  key = channel:thread_ts
let state = { users: {}, convos: {}, threads: {} };
try { state = { ...state, ...JSON.parse(fs.readFileSync(CACHE, 'utf8')) }; } catch {}
let saveTimer;
const save = () => { clearTimeout(saveTimer); saveTimer = setTimeout(() => fs.writeFile(CACHE, JSON.stringify(state), () => {}), 500); };
let me = null;
let live = false;

const sse = new Set();
// heartbeat so browsers can tell a live stream from a dead one (and proxies/sleep don't silently idle it out)
setInterval(() => { for (const r of sse) r.write(`data: ${JSON.stringify({ type: 'ping', live })}\n\n`); }, 15000);
const push = (ev) => { const s = `data: ${JSON.stringify(ev)}\n\n`; for (const r of sse) r.write(s); };

const uname = (id) => state.users[id] || id;
const oneLine = (t, n = 60) => (t || '').replace(/\s+/g, ' ').slice(0, n);

function convoName(c) {
  if (c.is_im) return uname(c.user);
  if (c.is_mpim) {
    // real members when known (handles in mpdm names go stale after renames), else the handles minus mine
    if (c.members?.length) return c.members.filter((id) => id !== me).map((id) => people.get(id)?.display || people.get(id)?.name || id).join(', ');
    const myHandle = people.get(me)?.handle;
    return (c.name || '').replace(/^mpdm-|-\d+$/g, '').split('--').filter((h) => h !== myHandle).join(', ');
  }
  return c.name;
}

// bots (Datadog, Jira, GitHub…) put content in attachments/blocks, not text
const slimAtt = (a) => ({
  color: a.color ? (a.color.startsWith('#') ? a.color : '#' + a.color) : null, title: a.title || a.pretext || '', link: a.title_link || null,
  text: a.text || '', fields: (a.fields || []).map((f) => ({ title: f.title, value: f.value, short: f.short })), image: a.image_url || null,
  footer: a.footer || '',
});
const blockText = (blocks) => (blocks || []).flatMap((b) => b.type === 'section' ? [b.text?.text, ...(b.fields || []).map((f) => f.text)] : b.type === 'header' ? [`*${b.text?.text}*`] : b.type === 'context' ? (b.elements || []).map((e) => e.text) : []).filter(Boolean).join('\n');
const slim = (m) => ({
  ts: m.ts, user: m.user || m.bot_id, name: uname(m.user) || m.username || m.bot_profile?.name || 'bot',
  text: m.text || blockText(m.blocks) || '',
  atts: (m.attachments || []).filter((a) => !a.is_share || a.text).map(slimAtt),
  preview: m.text || blockText(m.blocks) || m.attachments?.[0]?.title || m.attachments?.[0]?.fallback || '',
  thread_ts: m.thread_ts, replies: m.reply_count || 0, latest_reply: m.latest_reply,
  edited: !!m.edited,
  files: (m.files || []).filter((f) => f.url_private).map((f) => ({
    name: f.name || f.title, mime: f.mimetype || '', url: f.url_private,
    thumb: f.thumb_720 || f.thumb_480 || f.thumb_360 || null, w: f.original_w, h: f.original_h,
  })), reactions: (m.reactions || []).map((r) => ({ name: r.name, count: r.count, users: r.users || [] })),
});

// full directory (every member, incl. deactivated and bots, flagged) for name/email lookups
const people = new Map();
const slimPerson = (u) => ({
  id: u.id, name: u.profile?.real_name || u.real_name || u.name, display: u.profile?.display_name || '', handle: u.name,
  email: (u.profile?.email || '').toLowerCase(), deleted: !!u.deleted, bot: !!u.is_bot || u.id === 'USLACKBOT',
  guest: !!(u.is_restricted || u.is_ultra_restricted), external: !!u.is_stranger || (u.team_id && state.teamId && u.team_id !== state.teamId),
});
async function loadUsers() {
  for await (const page of web.paginate('users.list', { limit: 200 })) {
    for (const u of page.members) {
      people.set(u.id, slimPerson(u));
      if (u.deleted) continue;
      state.users[u.id] = u.profile?.display_name || u.real_name || u.name;
    }
  }
  console.log(`users: ${people.size} in directory`);
}

// Users are mid-migration between these domains, so an address on one also matches the other.
const DOMAINS = (process.env.HUB_EQUIVALENT_DOMAINS || '').split(',').map((d) => d.trim().toLowerCase()).filter(Boolean);
const emailVariants = (e) => {
  const [local, dom] = e.toLowerCase().split('@');
  return DOMAINS.includes(dom) ? DOMAINS.map((d) => `${local}@${d}`) : [e.toLowerCase()];
};
const norm = (x) => (x || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[._-]+/g, ' ');

async function who(q) {
  q = (q || '').trim();
  if (!q) return { query: q, matches: [] };
  let list = [...people.values()];
  if (q.includes('@')) {
    const variants = emailVariants(q);
    let hits = list.filter((p) => p.email && variants.includes(p.email));
    for (const v of hits.length ? [] : variants) { // not in the cached list: ask Slack directly
      try { const u = (await web.users.lookupByEmail({ email: v })).user; if (u) { people.set(u.id, slimPerson(u)); hits = [slimPerson(u)]; break; } } catch {}
    }
    // handles often differ from addresses (@tomas.gennari vs tom.gennari@), so try the local part as a handle
    if (!hits.length) { const local = q.toLowerCase().split('@')[0]; hits = list.filter((p) => p.handle?.toLowerCase() === local); }
    return { query: q, matches: hits };
  }
  if (/^U[A-Z0-9]{6,}$/.test(q)) return { query: q, matches: people.has(q) ? [people.get(q)] : [] };
  // every word must appear in the person's name, display name, handle or email local part
  const words = norm(q).split(/\s+/).filter(Boolean);
  const hay = (p) => ` ${norm(p.name)} ${norm(p.display)} ${norm(p.handle)} ${norm(p.email.split('@')[0])} `;
  let hits = list.filter((p) => !p.bot && words.every((w) => hay(p).includes(w)));
  // prefer whole-word matches ("tom" -> Tom, not Tomasz) when there are any
  const whole = hits.filter((p) => words.every((w) => new RegExp(`\\b${w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`).test(hay(p))));
  if (whole.length) hits = whole;
  const active = hits.filter((p) => !p.deleted);
  return { query: q, matches: active.length ? active : hits };
}

// <@U123> -> <@U123|Name> so readers outside the UI can see who was mentioned
const annotate = (t) => (t || '').replace(/<@(U[A-Z0-9]+)>/g, (m, id) => (people.get(id) ? `<@${id}|${people.get(id).name}>` : m));

async function loadConvos() {
  const list = [];
  for await (const page of web.paginate('users.conversations', {
    types: 'im,mpim,private_channel,public_channel', exclude_archived: true, limit: 200,
  })) list.push(...page.channels);
  for (const c of list) {
    if (c.is_mpim) try { c.members = (await web.conversations.members({ channel: c.id, limit: 50 })).members; } catch {}
    addConvo(c);
  }
  push({ type: 'reload' });
  // backfill latest message, DMs first, paced to stay under tier-3 limits
  const order = list.sort((a, b) => (b.is_im || b.is_mpim) - (a.is_im || a.is_mpim));
  for (const c of order) {
    try {
      const r = await web.conversations.history({ channel: c.id, limit: 1 });
      const m = r.messages?.[0];
      if (m) { state.convos[c.id].last = slim(m); push({ type: 'row', row: state.convos[c.id] }); }
    } catch (e) { console.warn('history', c.id, e.data?.error || e.message); }
    await new Promise((r) => setTimeout(r, 1200));
  }
  save();
}

function addConvo(c) {
  const prev = state.convos[c.id];
  state.convos[c.id] = { id: c.id, name: convoName(c), kind: c.is_im ? 'im' : c.is_mpim ? 'mpim' : 'ch', last: prev?.last || null };
  return state.convos[c.id];
}

// A thread gets its own row only when you are in it: you started it, replied, or were mentioned.
async function trackThread(channel, thread_ts, m) {
  const key = `${channel}:${thread_ts}`;
  let t = state.threads[key];
  if (!t) {
    let parent;
    try { parent = (await web.conversations.replies({ channel, ts: thread_ts, limit: 1 })).messages?.[0]; } catch { return null; }
    if (!parent) return null;
    const mine = parent.user === me || parent.reply_users?.includes(me) || m.user === me || (m.text || '').includes(`<@${me}>`);
    if (!mine) return null;
    const c = state.convos[channel];
    t = state.threads[key] = { id: key, channel, thread_ts, kind: 'thread', name: c?.name || channel, ckind: c?.kind || 'ch', parent: slim(parent), last: null };
  }
  t.last = m;
  return t;
}

async function startSocket() {
  if (!SLACK_APP_TOKEN) return console.warn('no SLACK_APP_TOKEN: live updates off');
  const sock = new SocketModeClient({ appToken: SLACK_APP_TOKEN });
  sock.on('connected', () => { live = true; push({ type: 'live', live }); });
  sock.on('disconnected', () => { live = false; push({ type: 'live', live }); });
  for (const type of ['reaction_added', 'reaction_removed']) {
    sock.on(type, async ({ event, ack }) => {
      await ack();
      if (event.item?.type === 'message') push({ type: 'reaction', added: type === 'reaction_added', channel: event.item.channel, ts: event.item.ts, name: event.reaction, user: event.user });
    });
  }
  sock.on('message', async ({ event, ack }) => {
    await ack();
    console.log(new Date().toISOString(), 'slack-event', event.channel, event.user || event.bot_id, event.subtype || '');
    if (event.subtype === 'message_changed' && event.message) {
      return push({ type: 'changed', channel: event.channel, msg: slim(event.message) });
    }
    if (event.subtype === 'message_deleted') return push({ type: 'deleted', channel: event.channel, ts: event.deleted_ts });
    if (event.subtype && !['thread_broadcast', 'file_share', 'bot_message', 'me_message'].includes(event.subtype)) return;
    let c = state.convos[event.channel];
    if (!c) {
      try { c = addConvo((await web.conversations.info({ channel: event.channel })).channel); } catch { return; }
    }
    const m = slim(event);
    const isReply = event.thread_ts && event.thread_ts !== event.ts;
    if (!isReply || event.subtype === 'thread_broadcast') {
      c.last = m;
      push({ type: 'msg', row: c, msg: m });
    }
    if (isReply) {
      const t = await trackThread(event.channel, event.thread_ts, m);
      push({ type: 'reply', row: t, channel: event.channel, msg: m });
    }
    save();
  });
  await sock.start();
}

const json = (res, code, body) => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)); };
const readBody = (req) => new Promise((ok) => { let b = ''; req.on('data', (d) => (b += d)); req.on('end', () => ok(b ? JSON.parse(b) : {})); });

// Native all-screens overlay (alarm/alarm.swift). A new alarm replaces one still on screen.
let alarmProc = null, lastAlarmKey = '', lastAlarmAt = 0;
const claudeAsks = new Map(); // overlay yes/no answers keyed by ask id
const alarmBin = path.join(path.dirname(new URL(import.meta.url).pathname), 'alarm', 'alarm');
const routes = {
  'POST /api/alarm': async (_q, b) => {
    console.log(new Date().toISOString(), 'alarm', b?.kind || 'alert', String(b?.title || '').slice(0, 60));
    const key = `${b?.kind}|${b?.title}|${b?.sub}|${b?.body}`;
    if (key === lastAlarmKey && Date.now() - lastAlarmAt < 3000) return { ok: true, dup: true };
    lastAlarmKey = key; lastAlarmAt = Date.now();
    try { alarmProc?.kill(); } catch {}
    alarmProc = execFile(alarmBin, [String(b?.title || 'New message').slice(0, 120), String(b?.body || '').slice(0, 300), b?.kind === 'sent' ? '4' : '7', String(b?.id || ''), b?.kind === 'sent' ? 'sent' : 'alert', String(b?.sub || '').slice(0, 160)], () => {});
    return { ok: true };
  },
  // overlay banner clicked: tell the page that raised it to run that notification's own onclick (opens the exact message)
  // Claude Code yes/no via the overlay (~/.claude/hooks/claude-permission-ask.sh).
  // ask -> overlay with Yes/No; answer <- button click; wait = long-poll for the answer (hook falls back to the VS Code prompt on timeout).
  'POST /api/claude/ask': async (_q, b) => {
    const id = 'claude:' + String(b?.id || Date.now());
    claudeAsks.set(id, { answer: null, ts: Date.now(), title: String(b?.title || ''), body: String(b?.body || ''), sub: String(b?.sub || '') });
    console.log(new Date().toISOString(), 'claude-ask', String(b?.body || '').slice(0, 80));
    push({ type: 'claude', msg: 'ask' });
    try { alarmProc?.kill(); } catch {}
    alarmProc = execFile(alarmBin, [String(b?.title || 'Claude: yes or no?').slice(0, 120), String(b?.body || '').slice(0, 400), String(b?.secs || 60), id, 'alert', String(b?.sub || '').slice(0, 160), 'ask'], () => {});
    return { ok: true, shown: true, id };
  },
  'GET /api/claude/answer': async (q) => {
    const id = q.get('id'), a = q.get('a') === 'yes' ? 'yes' : 'no';
    if (claudeAsks.has(id)) claudeAsks.get(id).answer = a;
    push({ type: 'claude', msg: 'answer' });
    try { alarmProc?.kill(); } catch {}
    console.log(new Date().toISOString(), 'claude-answer', id, a);
    return { ok: true };
  },
  'GET /api/claude/wait': async (q) => {
    const id = q.get('id'), until = Date.now() + Math.min(Number(q.get('t') || 25), 55) * 1000;
    while (Date.now() < until) {
      const a = claudeAsks.get(id)?.answer;
      if (a) { claudeAsks.delete(id); return { ok: true, answer: a }; }
      await new Promise(r => setTimeout(r, 400));
    }
    if (q.get('final')) { claudeAsks.delete(id); push({ type: 'claude', msg: 'gone' }); } // hook gave up: VS Code prompt takes over, drop the widget row
    return { ok: true, answer: null };
  },
  'GET /api/claude/pending': async () => ({ n: [...claudeAsks.values()].filter(x => !x.answer).length }),
  'GET /api/alarm-click': async (q) => {
    // Claude Code "waiting on you" alarms (~/.claude/hooks/claude-waiting-alarm.sh): bring VS Code forward
    if (String(q.get('id') || '').startsWith('claude:')) { execFile('open', ['-a', 'Visual Studio Code'], () => {}); return { ok: true }; }
    push({ type: 'alarmclick', id: q.get('id') }); return { ok: true };
  },
  ...mail.routes,
  ...m365.routes,
  ...jira.routes,

  'GET /api/who': async (q) => await who(q.get('q')),
  'GET /api/config': () => ({ sources: [...SOURCES] }),

  'GET /api/state': () => {
    const rows = [...Object.values(state.convos), ...Object.values(state.threads)];
    return { me, live, users: state.users, rows: rows.map((r) => ({ ...r, unread: isUnread(r) })) };
  },

  // Slack read state: one server-side store (seen.json) shared by every hub tab, the CLI and Claude.
  // seen: { rowId: lastReadTs }, muted: [channelId]
  'GET /api/seen': () => readState,
  // { set: { rowId: ts | null } }  null = mark unread. A ts only moves forward unless force is set.
  'POST /api/seen': async (_, { set = {}, force = false }) => {
    for (const [k, v] of Object.entries(set)) {
      if (v == null) delete readState.seen[k];
      else if (force || !readState.seen[k] || +v > +readState.seen[k]) readState.seen[k] = String(v);
    }
    saveReadState();
    return { ok: true, n: Object.keys(set).length };
  },
  // { ids: [rowId…] } or { all: true, except: [rowId…] }: mark rows read up to their latest message
  'POST /api/seen/mark': async (_, { ids, all, except = [] }) => {
    const rows = [...Object.values(state.convos), ...Object.values(state.threads)];
    const skip = new Set(except);
    const pick = rows.filter((r) => r.last && (all ? !skip.has(r.id) : ids?.includes(r.id)) && isUnread(r));
    for (const r of pick) readState.seen[r.id] = r.last.ts;
    saveReadState();
    return { ok: true, marked: pick.map((r) => r.id) };
  },
  'POST /api/muted': async (_, { id, on }) => {
    const m = new Set(readState.muted);
    on ? m.add(id) : m.delete(id);
    readState.muted = [...m];
    saveReadState();
    return { ok: true, muted: readState.muted };
  },

  'GET /api/history': async (q) => {
    const channel = q.get('c'), thread = q.get('t');
    if (thread) {
      const r = await web.conversations.replies({ channel, ts: thread, limit: 200 });
      return { msgs: r.messages.map(slim).map((m) => ({ ...m, text: annotate(m.text) })) };
    }
    const r = await web.conversations.history({ channel, limit: 100 });
    return { msgs: r.messages.map(slim).map((m) => ({ ...m, text: annotate(m.text) })).reverse() };
  },

  'POST /api/send': async (_, { channel, text, thread_ts }) => {
    await web.chat.postMessage({ channel, text, thread_ts });
    return { ok: true };
  },

  'POST /api/read': async (_, { channel, ts }) => {
    await web.conversations.mark({ channel, ts }).catch(() => {});
    return { ok: true };
  },

  'GET /api/emoji': async () => {
    let custom = {};
    try { custom = (await web.emoji.list()).emoji; } catch (e) { console.warn('emoji.list', e.data?.error || e.message); }
    // resolve alias:foo entries to their target
    for (const [k, v] of Object.entries(custom)) if (v.startsWith('alias:')) custom[k] = custom[v.slice(6)] || v.slice(6);
    return { standard: standardEmoji, custom };
  },

  'POST /api/react': async (_, { channel, ts, name, remove }) => {
    await web.reactions[remove ? 'remove' : 'add']({ channel, timestamp: ts, name });
    return { ok: true };
  },

  // url: https permalink; app: slack:// deep link the desktop app opens straight to the conversation + message (thread if any)
  'GET /api/permalink': async (q) => {
    const c = q.get('c'), ts = q.get('ts'), url = (await web.chat.getPermalink({ channel: c, message_ts: ts })).permalink;
    const th = new URL(url).searchParams.get('thread_ts');
    return { url, app: `slack://channel?team=${state.teamId}&id=${c}&message=${ts}` + (th && th !== ts ? `&thread_ts=${th}` : '') };
  },

  'POST /api/edit': async (_, { channel, ts, text }) => {
    await web.chat.update({ channel, ts, text });
    return { ok: true };
  },

  'POST /api/delete': async (_, { channel, ts }) => {
    await web.chat.delete({ channel, ts });
    return { ok: true };
  },

  // open (or find) a DM / group DM with one or more users
  'POST /api/open': async (_, { users }) => {
    const r = await web.conversations.open({ users: users.join(','), return_im: true });
    let c = state.convos[r.channel.id];
    if (!c) {
      const info = r.channel.is_im ? r.channel : (await web.conversations.info({ channel: r.channel.id })).channel;
      c = addConvo(info);
      save();
    }
    return { row: c };
  },
};

// Plain-text summary of whatever a UI link points at, so a pasted localhost link gives Claude context.
// e.g. GET /api/context?u=http://localhost:4777/#slack/C123/1793.000?m=1793.111
async function context(u) {
  const raw = decodeURIComponent(new URL(u).hash.slice(1));
  const [p, qs] = raw.split('?'), parts = p.split('/'), sel = new URLSearchParams(qs || '').get('m');
  const call = (k, q, body) => routes[k](new URLSearchParams(q), body);
  const line = (when, who, text) => `[${when}] ${who}: ${text}`;
  const iso = (t) => new Date(typeof t === 'number' || /^\d+\.\d+$/.test(t) ? t * 1000 : t).toISOString().slice(0, 16).replace('T', ' ');
  const strip = (h) => (h || '').replace(/<style[\s\S]*?<\/style>/gi, '').replace(/<br\s*\/?>|<\/p>|<\/div>/gi, '\n').replace(/<[^>]+>/g, '').replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/\n{3,}/g, '\n\n').trim();
  const [tab, a, b] = parts;
  if (tab === 'slack') {
    const c = state.convos[a];
    const { msgs } = await call('GET /api/history', { c: a, ...(b ? { t: b } : {}) });
    const out = msgs.map((m) => (m.ts === sel ? '>>> ' : '') + line(iso(m.ts), `${m.name} (${m.user})`, annotate(m.text)) + (m.files?.length ? ` [files: ${m.files.map((f) => f.name).join(', ')}]` : ''));
    return `slack ${c?.kind === 'ch' ? '#' : ''}${c?.name || a}${b ? ' (thread)' : ''}${sel ? ' — selected message marked >>>' : ''}\n\n${out.join('\n')}`;
  }
  if (tab === 'mail') {
    const { msgs } = await call('GET /api/mail/conv', { mb: a, c: b });
    return `email thread: ${msgs[0]?.subject}\n\n` + msgs.map((m) => `--- ${iso(m.ts)} from ${m.from.name} <${m.from.email}> to ${m.to.map((t) => t.email).join(', ')}\n${strip(m.html) || m.text}`).join('\n\n');
  }
  if (tab === 'teams') {
    const { msgs } = await call('GET /api/teams/messages', { id: parts.slice(1).join('/') });
    return 'teams chat\n\n' + msgs.flatMap((m) => [line(iso(m.ts), m.name, strip(m.html) || m.text), ...(m.thread || []).map((r) => '    ' + line(iso(r.ts), r.name, strip(r.html) || r.text))]).join('\n');
  }
  if (tab === 'cal') {
    const { events } = await call('GET /api/cal/events', { from: new Date(Date.now() - 864e5).toISOString(), to: new Date(Date.now() + 30 * 864e5).toISOString() });
    const e = events.find((x) => x.id === parts.slice(1).join('/'));
    return e ? `event: ${e.subject}\nwhen: ${iso(e.start)} – ${iso(e.end)} UTC\nwhere: ${e.join || e.location}\norganizer: ${e.organizer}\nyou: ${e.response}\nattendees: ${e.attendees.map((x) => `${x.name} (${x.response})`).join(', ')}\n\n${e.preview}` : 'event not found';
  }
  if (tab === 'jira') {
    const i = await call('GET /api/jira/issue', { site: a, key: b });
    const text = (n) => !n ? '' : n.type === 'text' ? n.text : n.type === 'hardBreak' ? '\n' : (n.content || []).map(text).join('') + (['paragraph', 'heading', 'listItem', 'codeBlock'].includes(n.type) ? '\n' : '');
    return `${i.key} ${i.summary}\n${i.url}\nstatus: ${i.status} · ${i.type} · ${i.priority} · assignee: ${i.assignee} · reporter: ${i.reporter}\n\n${text(i.description)}\n` + i.comments.map((c) => `--- ${iso(c.created)} ${c.author}\n${text(c.body)}`).join('\n');
  }
  return `tab ${tab}: nothing specific selected`;
}
// Hand whatever is on screen to a fresh Claude Code tab in the HUB_CLAUDE_WORKSPACE VS Code window.
// The prompt is prefilled, not sent, so the user can read it and press Enter.
const CODE = process.env.VSCODE_BIN || (process.platform === 'darwin' ? '/Applications/Visual Studio Code.app/Contents/Resources/app/bin/code' : 'code');
const WORKSPACE = (process.env.HUB_CLAUDE_WORKSPACE || '~').replace(/^~/, os.homedir());
const OPEN = process.platform === 'darwin' ? 'open' : process.platform === 'win32' ? 'explorer' : 'xdg-open';
const run = (cmd, args) => new Promise((ok, fail) => execFile(cmd, args, (e) => (e ? fail(e) : ok())));
routes['POST /api/claude'] = async (_, { url, ask }) => {
  let ctx = '';
  try { ctx = url && url.includes('#') ? await context(url) : ''; } catch (e) { ctx = `(could not load context: ${e.message})`; }
  // Full brief goes to a file; the vscode:// link carries only a short pointer. Long prompts in the link
  // (brief + thread context, ~7k+ chars) made the extension open an empty tab.
  const brief = [
    `Link: ${url}`,
    ask ? `Task: ${ask}` : 'Task: read this and tell me what needs doing, then draft any replies or ticket updates for my approval.',
    ctx && `Context:\n${ctx}`,
  ].filter(Boolean).join('\n\n');
  const dir = path.join(import.meta.dirname, 'claude-briefs');
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `brief-${Date.now()}.md`);
  fs.writeFileSync(file, brief);
  const prompt = `Use the comms-hub skill. Read ${file} and do the task in it.`;
  await run(CODE, [WORKSPACE]); // focuses that window (opens it if needed)
  await new Promise((r) => setTimeout(r, 1200));
  await run(OPEN, [`vscode://anthropic.claude-code/open?prompt=${encodeURIComponent(prompt)}`]);
  console.log(new Date().toISOString(), 'claude-handoff', file, brief.length, 'chars');
  return { ok: true, chars: brief.length, file };
};

// Unacknowledged items for the desktop widget (widget/widget.swift): unread Slack DMs/groups/threads + @mentions, unread mail (own inbox), unread Teams chats.
// hub deep link to the exact message: #slack/<channel>[/<thread_ts>]?m=<ts>
const slackLink = (r) => '#slack/' + (r.kind === 'thread' ? `${r.channel}/${r.thread_ts}` : r.id) + '?m=' + r.last.ts;
routes['GET /api/unacked'] = async () => {
  const P = (o) => new URLSearchParams(o || {});
  const items = [];
  const st = SLACK ? await routes['GET /api/state'](P()) : { me: null, rows: [] };
  if (SLACK && !st.me) throw new Error('slack not ready'); // startup: read state not usable yet
  const nm = (x) => (x || '').replace(/^[#@&]/, '');
  for (const r of st.rows.filter((r) => r.unread && r.last && (r.kind !== 'ch' || (r.last.text || '').includes(`<@${st.me}`)))) {
    const ck = r.kind === 'thread' ? r.ckind : r.kind;
    const place = ck === 'im' ? `DM with ${nm(r.name)}` : ck === 'mpim' ? `group DM: ${nm(r.name)}` : `#${nm(r.name)}`;
    items.push({ src: 'slack', ts: +r.last.ts * 1000, who: r.last.name, where: 'Slack · ' + (r.kind === 'thread' ? `thread in ${place}` : place),
      title: r.last.name, text: (r.last.text || (r.last.files?.length ? '📎 file' : '')).replace(/<@(\w+)[^>]*>/g, (_, id) => '@' + uname(id)).replace(/<(https?:[^|>]+)\|?([^>]*)>/g, (_, u, l) => l || u).replace(/\s+/g, ' ').slice(0, 160),
      link: slackLink(r), ack: { src: 'slack', id: r.id }, slack: { c: r.kind === 'thread' ? r.channel : r.id, ts: r.last.ts } });
  }
  // Follow-ups: your last message in a DM/group/thread/channel is a holding reply ("reviewing", "on it", "will check")
  // made in the last 3 days. Replying in Slack marks the item read, so it would vanish while the work is still owed.
  // Stays until someone else posts (normal unread row again), you post something else, or you press ✓ (readState.followed).
  const HOLD = /\b(review\w*|look\w*|on it|check\w*|investigat\w*|will \w+|i'?ll \w+|let me|give me|one (sec|min)|shortly|later today|wip|asap)\b/i;
  readState.followed ||= {};
  for (const r of st.rows.filter((r) => r.last && r.last.user === st.me && !readState.muted.includes(r.kind === 'thread' ? r.channel : r.id)
    && Date.now() - +r.last.ts * 1000 < 3 * 864e5 && (r.last.text || '').length < 200 && HOLD.test(r.last.text || '')
    && readState.followed[r.id] !== r.last.ts)) {
    const ck = r.kind === 'thread' ? r.ckind : r.kind;
    if (ck === 'ch' && r.kind !== 'thread' && !/<@U/.test(r.last.text || '')) continue; // channel post not addressed to anyone
    const place = ck === 'im' ? `DM with ${nm(r.name)}` : ck === 'mpim' ? `group DM: ${nm(r.name)}` : `#${nm(r.name)}`;
    items.push({ src: 'followup', ts: +r.last.ts * 1000, who: 'You owe a follow-up', where: 'Slack · ' + (r.kind === 'thread' ? `thread in ${place}` : place),
      title: 'Follow-up', text: 'you said: ' + (r.last.text || '').replace(/<@(\w+)[^>]*>/g, (_, id) => '@' + uname(id)).replace(/\s+/g, ' ').slice(0, 140),
      link: slackLink(r), ack: { src: 'followup', id: r.id + '|' + r.last.ts }, slack: { c: r.kind === 'thread' ? r.channel : r.id, ts: r.last.ts } });
  }
  if (M365) try {
    const un = (await routes['GET /api/mail/list'](P({ mb: 'me' }))).items.filter((x) => x.unread);
    for (const x of un)
      items.push({ src: 'mail', ts: Date.parse(x.ts) || +x.ts, who: x.from.name, where: 'Email · ' + (x.subject || '(no subject)'), title: x.from.name, text: (x.preview || '').replace(/\s+/g, ' ').slice(0, 160), link: `#mail/me/${encodeURIComponent(x.conv)}`,
        ack: { src: 'mail', ids: un.filter((y) => y.conv === x.conv).map((y) => y.id) } });
  } catch {}
  if (M365) try {
    for (const c of (await routes['GET /api/teams/chats'](P())).chats.filter((c) => c.unread))
      items.push({ src: 'teams', ts: Date.parse(c.last?.ts) || 0, who: c.last?.name || c.name, where: 'Teams · ' + (c.kind === 'im' ? `DM with ${c.name}` : c.name), title: c.name, text: (c.last?.text || '').replace(/\s+/g, ' ').slice(0, 160), link: '#teams/' + c.id, ack: { src: 'teams', id: c.id } });
  } catch {}
  // second section: unread channels with no @mention (muted ones excluded by isUnread). Pinned ones move up into the main list.
  rankFresh();
  const pinned = new Set(readState.pinned || []);
  const channels = [];
  for (const r of st.rows.filter((r) => r.unread && r.last && r.kind === 'ch' && !(r.last.text || '').includes(`<@${st.me}`))) {
    const rk = chRank.scores[r.id];
    const it = { src: 'slack', ts: +r.last.ts * 1000, who: r.last.name, where: `#${nm(r.name)}`, title: r.last.name,
      text: (r.last.text || (r.last.files?.length ? '📎 file' : '')).replace(/<@(\w+)[^>]*>/g, (_, id) => '@' + uname(id)).replace(/<!(here|channel|everyone)[^>]*>/g, '@$1').replace(/<(https?:[^|>]+)\|?([^>]*)>/g, (_, u, l) => l || u).replace(/\s+/g, ' ').slice(0, 160),
      link: slackLink(r), ack: { src: 'slack', id: r.id }, slack: { c: r.id, ts: r.last.ts }, pin: r.id, pinned: pinned.has(r.id),
      ...(rk ? { score: rk.score, why: rk.why } : {}) };
    (pinned.has(r.id) ? items : channels).push(it);
  }
  channels.sort((a, b) => (b.score ?? -1) - (a.score ?? -1) || b.ts - a.ts);
  // pending Claude yes/no prompts: pinned to the top; tick = Yes, ✕ = No
  const claude = [...claudeAsks.entries()].filter(([, x]) => !x.answer).map(([id, x]) => ({
    src: 'claude', ts: x.ts, who: x.title || 'Claude: yes or no?', where: x.sub, title: x.title, text: x.body.replace(/\s+/g, ' ').slice(0, 200),
    link: '#claude/' + id, ack: { src: 'claude', id } }));
  // one row per mail conversation
  const seen = new Set();
  const main = items.filter((i) => !seen.has(i.link) && seen.add(i.link));
  // main-list triage scores (POST /api/unacked/sort): kept only while the item's timestamp is unchanged
  for (const i of main) { const s = itRank.scores[i.link]; if (s && s.ts === i.ts) Object.assign(i, { score: s.score, why: s.why }); }
  for (const k of Object.keys(itRank.scores)) if (!main.some((i) => i.link === k && i.ts === itRank.scores[k].ts)) delete itRank.scores[k];
  // unscored (new) first by time, then scored by score high to low
  main.sort((a, b) => (a.score === undefined) !== (b.score === undefined) ? (a.score === undefined ? -1 : 1) : (b.score ?? 0) - (a.score ?? 0) || b.ts - a.ts);
  return { items: claude.concat(main), channels,
    ranking: chRank.running, rankedAt: chRank.at, rankError: chRank.error,
    sorting: itRank.running, sortError: itRank.error };
};

// Channel triage: Claude (headless, haiku) scores each unread untagged channel 0-100 for "related to work the user is doing",
// using the HUB_NOTES_FILE notes as the picture of current work. Scores are kept only while the channel's latest message is unchanged.
const chRank = { running: false, at: 0, error: '', scores: {} };
const CLAUDE_BIN = process.env.CLAUDE_BIN || path.join(os.homedir(), '.local', 'bin', 'claude');
// optional notes file describing your current work (e.g. a Claude Code memory index); gives triage context
const MEMORY_INDEX = (process.env.HUB_NOTES_FILE || '').replace(/^~/, os.homedir());
routes['POST /api/unacked/rank'] = async (_q, b) => {
  if (chRank.running) return { ok: true, running: true };
  let { channels } = await routes['GET /api/unacked']();
  if (b?.ids?.length) channels = channels.filter((c) => b.ids.includes(c.pin));
  if (!channels.length) return { ok: true, n: 0 };
  chRank.running = true; chRank.error = ''; push({ type: 'rank', msg: 'start' });
  (async () => {
    const blocks = [];
    for (const c of channels) {
      const id = c.pin, since = readState.seen[id] || '0';
      let msgs = [];
      try { msgs = (await routes['GET /api/history'](new URLSearchParams({ c: id }))).msgs.filter((m) => +m.ts > +since).slice(-8); } catch {}
      const lines = (msgs.length ? msgs : [{ name: c.who, text: c.text }]).map((m) => `  ${m.name}: ${String(m.text || '').replace(/\s+/g, ' ').slice(0, 300)}`);
      blocks.push(`[${id}] ${c.where}\n${lines.join('\n')}`);
    }
    let mem = '';
    try { if (MEMORY_INDEX) mem = fs.readFileSync(MEMORY_INDEX, 'utf8').slice(0, 30000); } catch {}
    const notes = (readState.rankNotes || []).map((n) => `- #${n.name} (${n.id}), was scored ${n.was}: ${n.note}`).join('\n');
    const prompt = `You triage Slack channels for ${USER_NAME}${USER_ROLE ? ` (${USER_ROLE})` : ''}. Below is their notes index describing the work they are doing, then unread channel messages that do not @mention them.
Score each channel 0-100 for how likely its unread messages relate to work ${USER_NAME} is doing or need their attention (100 = directly about their tickets/projects/systems; 0 = social/noise).
Reply with ONLY a JSON array, no prose: [{"id":"<channel id>","score":<int>,"why":"<max 12 words>"}]

=== ${USER_NAME}'s work notes index ===
${mem}

=== ${USER_NAME}'s corrections to earlier scores (these override the notes index; apply the lesson to similar channels too) ===
${notes || '(none)'}

=== Unread channels ===
${blocks.join('\n\n')}`;
    const out = await new Promise((ok, fail) => {
      const p = execFile(CLAUDE_BIN, ['-p', '--model', 'haiku', '--output-format', 'text'], { cwd: os.tmpdir(), timeout: 240000, maxBuffer: 4 << 20 }, (e, so) => (e ? fail(e) : ok(so)));
      p.stdin.end(prompt);
    });
    const arr = JSON.parse(out.slice(out.indexOf('['), out.lastIndexOf(']') + 1));
    const lastTs = Object.fromEntries(channels.map((c) => [c.pin, c.slack.ts]));
    for (const x of arr) if (lastTs[x.id]) chRank.scores[x.id] = { score: Math.max(0, Math.min(100, Math.round(+x.score || 0))), why: String(x.why || '').slice(0, 100), ts: lastTs[x.id] };
    chRank.at = Date.now();
    console.log(new Date().toISOString(), 'rank', arr.length, 'channels');
    for (const x of arr) console.log('  rank', x.id, '#' + (state.convos[x.id]?.name || '').replace(/^#/, ''), x.score, '-', x.why);
  })().catch((e) => { chRank.error = String(e.message || e).slice(0, 200); console.log(new Date().toISOString(), 'rank failed', chRank.error); })
    .finally(() => { chRank.running = false; push({ type: 'rank', msg: 'done' }); });
  return { ok: true, started: channels.length };
};
// Main-list triage: Claude (headless, haiku) scores each unread DM / group / thread / mail / Teams item 0-100 for
// "the user still needs to act" (100 = clear ask of the user, unanswered; 0 = chit-chat, thanks, FYI, bot noise, or already answered).
const itRank = { running: false, error: '', scores: {} };
routes['POST /api/unacked/sort'] = async () => {
  if (itRank.running) return { ok: true, running: true };
  const items = (await routes['GET /api/unacked']()).items.filter((i) => i.src !== 'claude');
  if (!items.length) return { ok: true, n: 0 };
  itRank.running = true; itRank.error = ''; push({ type: 'reload' });
  (async () => {
    const blocks = [];
    for (const [n, i] of items.entries()) {
      let ctx = '';
      try { ctx = await context('http://localhost:4777/' + i.link); } catch { ctx = `${i.who}: ${i.text}`; }
      blocks.push(`[${n}] ${i.where}\n${ctx.length > 2500 ? '…' + ctx.slice(-2500) : ctx}`);
    }
    let mem = '';
    try { if (MEMORY_INDEX) mem = fs.readFileSync(MEMORY_INDEX, 'utf8').slice(0, 20000); } catch {}
    const prompt = `You triage unread messages for ${USER_NAME}${USER_ROLE ? ` (${USER_ROLE})` : ''}. Messages by "${USER_NAME}" are their own replies.
Score each item 0-100 for how likely ${USER_NAME} still needs to act on it (reply, decide, do work).
100 = a direct question or request to ${USER_NAME} that they have not answered yet. 0 = no action: thanks/acks/emoji, social chat, FYI, automated/bot noise, resolved alerts, or ${USER_NAME} already replied and nothing new was asked.
Reply with ONLY a JSON array, no prose: [{"n":<item number>,"score":<int>,"why":"<max 12 words>"}]

=== ${USER_NAME}'s work notes index ===
${mem}

=== Unread items (latest message last) ===
${blocks.join('\n\n')}`;
    const out = await new Promise((ok, fail) => {
      const p = execFile(CLAUDE_BIN, ['-p', '--model', 'haiku', '--output-format', 'text'], { cwd: os.tmpdir(), timeout: 240000, maxBuffer: 4 << 20 }, (e, so) => (e ? fail(e) : ok(so)));
      p.stdin.end(prompt);
    });
    const arr = JSON.parse(out.slice(out.indexOf('['), out.lastIndexOf(']') + 1));
    for (const x of arr) { const i = items[+x.n]; if (i) itRank.scores[i.link] = { score: Math.max(0, Math.min(100, Math.round(+x.score || 0))), why: String(x.why || '').slice(0, 100), ts: i.ts }; }
    console.log(new Date().toISOString(), 'sort', arr.length, 'items');
  })().catch((e) => { itRank.error = String(e.message || e).slice(0, 200); console.log(new Date().toISOString(), 'sort failed', itRank.error); })
    .finally(() => { itRank.running = false; push({ type: 'reload' }); });
  return { ok: true, started: items.length };
};

// dispute: the user says a score is wrong. Keep the correction (last 60) for every future rank, then re-score that channel.
routes['POST /api/unacked/dispute'] = async (_q, { id, note }) => {
  if (!id || !String(note || '').trim()) throw new Error('id and note required');
  const r = state.convos[id];
  readState.rankNotes = [...(readState.rankNotes || []).filter((n) => !(n.id === id && n.note === note)),
    { id, name: (r?.name || id).replace(/^#/, ''), was: chRank.scores[id]?.score ?? '?', note: String(note).trim().slice(0, 400), at: Date.now() }].slice(-60);
  saveReadState();
  return routes['POST /api/unacked/rank'](null, { ids: [id] });
};
routes['GET /api/unacked/notes'] = async () => ({ notes: readState.rankNotes || [] });
// drop scores once a channel gets a newer message or is read
const rankFresh = () => { for (const [id, s] of Object.entries(chRank.scores)) { const r = state.convos[id]; if (!r?.last || r.last.ts !== s.ts || !isUnread(r)) delete chRank.scores[id]; } };

// pin: { id, on } keeps an untagged channel in the main list until it is read. { ids, on:false } with read=true = bulk dismiss.
routes['POST /api/pin'] = async (_q, { id, ids, on = true }) => {
  const set = new Set(readState.pinned || []);
  for (const x of ids || [id]) on ? set.add(x) : set.delete(x);
  readState.pinned = [...set]; saveReadState(); push({ type: 'reload' });
  return { ok: true, pinned: readState.pinned };
};
// bulk dismiss: mark channels read
routes['POST /api/unacked/dismiss'] = async (_q, { ids = [] }) => {
  const r = await routes['POST /api/seen/mark'](null, { ids });
  push({ type: 'reload' });
  return r;
};

// widget row click: every hub tab jumps to the item without marking it read
routes['GET /api/goto'] = async (q) => { push({ type: 'goto', hash: q.get('h') }); return { ok: true }; };

// widget ✓ button: mark one item read without opening it
routes['POST /api/ack'] = async (_q, a) => {
  if (a.src === 'claude' || a.src === 'claude-no') return routes['GET /api/claude/answer'](new URLSearchParams({ id: a.id, a: a.src === 'claude' ? 'yes' : 'no' }));
  if (a.src === 'followup') { const i = a.id.lastIndexOf('|'); (readState.followed ||= {})[a.id.slice(0, i)] = a.id.slice(i + 1); saveReadState(); }
  else if (a.src === 'slack') { await routes['POST /api/seen/mark'](null, { ids: [a.id] }); if (readState.pinned?.includes(a.id)) { readState.pinned = readState.pinned.filter((x) => x !== a.id); saveReadState(); } }
  else if (a.src === 'mail') await routes['POST /api/mail/read'](null, { mb: 'me', ids: a.ids });
  else if (a.src === 'teams') await routes['POST /api/teams/read'](null, { id: a.id });
  push({ type: 'reload' });
  return { ok: true };
};

routes['GET /api/context'] = async (q) => ({ text: await context(q.get('u')) });

http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');
  try {
    if (url.pathname === '/events') {
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', connection: 'keep-alive' });
      res.write(': hi\n\n'); sse.add(res); req.on('close', () => sse.delete(res)); return;
    }
    // Slack file URLs need the token, so the browser loads them through here
    if (url.pathname === '/file') {
      const u = url.searchParams.get('u') || '';
      if (!/^https:\/\/files\.slack\.com\//.test(u)) return json(res, 400, { error: 'bad url' });
      const r = await fetch(u, { headers: { authorization: `Bearer ${SLACK_USER_TOKEN}` } });
      res.writeHead(r.status, { 'content-type': r.headers.get('content-type') || 'application/octet-stream', 'cache-control': 'private, max-age=86400' });
      return res.end(Buffer.from(await r.arrayBuffer()));
    }
    // raw file body; channel, thread, filename and caption come in the query string
    if (url.pathname === '/api/upload' && req.method === 'POST') {
      const chunks = [];
      for await (const c of req) chunks.push(c);
      const q = url.searchParams;
      await web.files.uploadV2({
        channel_id: q.get('c'), thread_ts: q.get('t') || undefined,
        initial_comment: q.get('text') || undefined,
        file_uploads: [{ file: Buffer.concat(chunks), filename: q.get('name') || 'image.png' }],
      });
      return json(res, 200, { ok: true });
    }
    if (url.pathname === '/mail/att') return await mail.attachment(res, url.searchParams);
    const route = routes[`${req.method} ${url.pathname}`];
    if (route) return json(res, 200, await route(url.searchParams, req.method === 'POST' ? await readBody(req) : null));
    const pub = path.join(import.meta.dirname, 'public');
    const p = path.join(pub, path.normalize(url.pathname === '/' ? 'index.html' : url.pathname.slice(1)));
    if (!p.startsWith(pub)) return json(res, 403, {});
    fs.readFile(p, (err, data) => {
      if (err) return json(res, 404, {});
      const type = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css' }[path.extname(p)] || 'application/octet-stream';
      res.writeHead(200, { 'content-type': type + '; charset=utf-8', 'cache-control': 'no-cache' }); // always pick up UI changes
      res.end(data);
    });
  } catch (e) {
    console.warn(url.pathname, e.data?.error || e.message);
    json(res, e.status === 401 ? 401 : 500, { error: e.data?.error || e.message, needed: e.data?.needed });
  }
}).listen(PORT, '127.0.0.1', async () => {
  console.log(`http://localhost:${PORT}`);
  let m365Started = false;
  mail.onSignedIn(() => { if (!m365Started) { m365Started = true; m365.start(push); } });
  if (JIRA) jira.start(push).catch((e) => console.warn('jira', e.message));
  if (M365) mail.start(push).catch((e) => console.warn('mail', e.message));
  if (!SLACK) return;
  const auth = await web.auth.test(); me = auth.user_id; state.teamId = auth.team_id;
  await loadUsers();
  await startSocket().catch((e) => console.error('socket', e.message));
  loadConvos().catch((e) => console.error('convos', e.data?.error || e.message));
});
