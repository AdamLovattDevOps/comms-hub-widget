#!/usr/bin/env node
// Command-line access to the comms hub on localhost:4777, for Claude and for scripts.
// Read commands print compact text. Commands that send or change things need --yes.
//
//   node hub.mjs triage                     what needs you across every tab
//   node hub.mjs slack [filter]             conversations, newest first (* = unread)
//   node hub.mjs slack-unread               unread Slack rows (server-side read state, same as the UI)
//   node hub.mjs slack-mark <id>… --yes     mark rows read · slack-mark --all [except ids…] --yes
//   node hub.mjs slack-read <id> [thread]   messages in a conversation or thread
//   node hub.mjs mail [mailbox] [search]    inbox threads (mailbox: me | team@example.com)
//   node hub.mjs mail-read <conv> [mailbox] full email thread as text
//   node hub.mjs teams                      Teams chats
//   node hub.mjs teams-read <id>            Teams messages
//   node hub.mjs cal [days]                 upcoming events (default 2 days)
//   node hub.mjs jira [jql]                 open tickets across Jira sites
//   node hub.mjs jira-read <site> <key>     ticket with comments and transitions
//   node hub.mjs files [search]             recent files / SharePoint search
//   node hub.mjs who <name|email>          Slack user lookup (HUB_EQUIVALENT_DOMAINS emails are the same person)
//   node hub.mjs dm <who>[,<who>…]          open (not send) a DM / group DM, print its channel id
//   node hub.mjs link <localhost url>       whatever a UI link points at
//   node hub.mjs get <path>                 raw GET, JSON out
//   node hub.mjs post <path> '<json>' --yes raw POST (sends/changes things)
const BASE = process.env.HUB_URL || 'http://localhost:4777';
const [cmd, ...args] = process.argv.slice(2).filter((a) => a !== '--yes');
const yes = process.argv.includes('--yes');

async function get(p) {
  const r = await fetch(BASE + p).catch(() => { throw new Error(`hub not running at ${BASE} — start it: cd ~/slack-reader && nohup node server.js > server.log 2>&1 &`); });
  const j = await r.json();
  if (j.error) throw new Error(j.error === 'signed_out' ? 'Microsoft 365 signed out — sign in on the mail tab' : j.error);
  return j;
}
async function post(p, body) {
  if (!yes) throw new Error(`refusing to POST ${p} without --yes (this sends or changes something real)`);
  const r = await fetch(BASE + p, { method: 'POST', body: JSON.stringify(body) });
  const j = await r.json();
  if (j.error) throw new Error(j.error);
  return j;
}
const t = (x) => { const d = typeof x === 'number' || /^\d+\.\d+$/.test(x) ? new Date(x * 1000) : new Date(x); return d.toISOString().slice(5, 16).replace('T', ' '); };
const one = (s, n = 110) => (s || '').replace(/\s+/g, ' ').slice(0, n);
const strip = (h) => (h || '').replace(/<[^>]+>/g, ' ').replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/\s+/g, ' ').trim();
const fmtPerson = (p) => `${p.name} · ${p.display || '-'} · @${p.handle} · ${p.email || 'no email'} · ${p.id}${p.deleted ? ' · DEACTIVATED' : ''}${p.guest ? ' · guest' : ''}${p.external ? ' · external' : ''}`;
const q = (o) => new URLSearchParams(o).toString();

const cmds = {
  async triage() {
    const out = [];
    const s = await get('/api/state');
    // unread DMs, groups and threads (server-side read state, same as the UI); channels via slack-unread
    const sl = s.rows.filter((r) => r.unread && r.kind !== 'ch').sort((a, b) => b.last.ts - a.last.ts);
    out.push(`SLACK — unread DMs/groups/threads (${sl.length})`);
    for (const r of sl.slice(0, 15)) out.push(`  ${r.kind === 'thread' ? '↳' : r.kind === 'im' ? '@' : '&'} ${r.name} · ${t(r.last.ts)} · ${r.last.name}: ${one(r.last.text, 80)}  [${r.id}]`);
    try {
      const fu = (await get('/api/unacked')).items.filter((i) => i.src === 'followup');
      out.push(`FOLLOW-UPS — you sent a holding reply, answer still owed (${fu.length})`);
      for (const i of fu) out.push(`  ${t(i.ts / 1000)} · ${i.where}: ${one(i.text, 90)}  [${i.slack.c} ${i.slack.ts}]`);
    } catch {}
    try {
      for (const mb of (await get('/api/mail/state')).boxes || ['me']) {
        const m = (await get('/api/mail/list?' + q({ mb }))).items.filter((x) => x.unread);
        out.push(`MAIL ${mb} — unread (${m.length})`);
        for (const x of m.slice(0, 12)) out.push(`  ${t(x.ts)} · ${x.from.name}: ${one(x.subject, 70)}  [${x.conv}]`);
      }
      const tc = (await get('/api/teams/chats')).chats.filter((c) => c.unread);
      out.push(`TEAMS — unread chats (${tc.length})`);
      for (const c of tc) out.push(`  ${c.name} · ${c.last ? t(c.last.ts) + ' · ' + c.last.name + ': ' + one(c.last.text, 70) : ''}  [${c.id}]`);
      const now = Date.now(), ev = (await get('/api/cal/events?' + q({ from: new Date(now).toISOString(), to: new Date(now + 864e5).toISOString() }))).events
        .filter((e) => !e.cancelled && e.response !== 'declined' && !e.allDay);
      out.push(`CALENDAR — next 24h (${ev.length})`);
      for (const e of ev) out.push(`  ${t(e.start)}–${t(e.end).slice(6)} ${e.subject}${e.response === 'notResponded' ? '  ⚠ needs reply' : ''}${e.join ? ' · teams' : ''}`);
    } catch (e) { out.push(`(microsoft 365: ${e.message})`); }
    const j = (await get('/api/jira/issues')).issues.sort((a, b) => b.updated.localeCompare(a.updated)).slice(0, 10);
    out.push('JIRA — 10 most recently updated open tickets');
    for (const i of j) out.push(`  ${i.site}/${i.key} [${i.status}] ${one(i.summary, 70)} · ${t(i.updated)}`);
    return out.join('\n');
  },
  async slack([filter = '']) {
    const s = await get('/api/state');
    return s.rows.filter((r) => r.last && r.name?.toLowerCase().includes(filter.toLowerCase())).sort((a, b) => b.last.ts - a.last.ts).slice(0, 40)
      .map((r) => `${{ im: '@', mpim: '&', ch: '#', thread: '↳' }[r.kind]} ${r.name} · ${t(r.last.ts)} · ${r.last.name}: ${one(r.last.text, 80)}  [${r.kind === 'thread' ? r.channel + ' ' + r.thread_ts : r.id}]`).join('\n');
  },
  async 'slack-unread'() {
    const s = await get('/api/state');
    const u = s.rows.filter((r) => r.unread).sort((a, b) => b.last.ts - a.last.ts);
    return `${u.length} unread\n` + u.map((r) => `${{ im: '@', mpim: '&', ch: '#', thread: '↳' }[r.kind]} ${r.name} · ${t(r.last.ts)} · ${r.last.name}: ${one(r.last.text, 80)}${r.last.text?.includes(`<@${s.me}`) ? '  ★mention' : ''}  [${r.id}]`).join('\n');
  },
  // slack-mark <rowId>…            mark these rows read
  // slack-mark --all [except…]     mark everything read except the listed rows
  async 'slack-mark'(a) {
    const all = a[0] === '--all';
    const ids = all ? a.slice(1) : a;
    const r = await post('/api/seen/mark', all ? { all: true, except: ids } : { ids });
    return `marked ${r.marked.length} read`;
  },
  async 'slack-read'([c, th]) {
    const { msgs } = await get('/api/history?' + q({ c, ...(th ? { t: th } : {}) }));
    return msgs.map((m) => `[${t(m.ts)}] ${m.name} (${m.user}): ${m.text}${m.replies ? `  (${m.replies} replies, thread ${m.ts})` : ''}${m.files?.length ? ` [files: ${m.files.map((f) => f.name).join(', ')}]` : ''}  {ts ${m.ts}}`).join('\n');
  },
  async mail([mb = 'me', search]) {
    const { items } = await get('/api/mail/list?' + q({ mb, ...(search ? { q: search } : {}) }));
    return items.slice(0, 50).map((x) => `${x.unread ? '*' : ' '} ${t(x.ts)} · ${x.from.name} <${x.from.email}>: ${one(x.subject, 70)}  [conv ${x.conv}] [id ${x.id}]`).join('\n');
  },
  async 'mail-read'([c, mb = 'me']) {
    const { msgs } = await get('/api/mail/conv?' + q({ mb, c }));
    return msgs.map((m) => `--- ${t(m.ts)} from ${m.from.name} <${m.from.email}> to ${m.to.map((x) => x.email).join(', ')}${m.invite ? ` [meeting ${m.invite}]` : ''}  [id ${m.id}]\n${strip(m.html) || m.text}`).join('\n\n');
  },
  async teams() {
    const { chats } = await get('/api/teams/chats');
    return chats.map((c) => `${c.unread ? '*' : ' '} ${c.name} · ${c.last ? t(c.last.ts) + ' · ' + c.last.name + ': ' + one(c.last.text, 70) : ''}  [${c.id}]`).join('\n');
  },
  async 'teams-read'([id]) {
    const { msgs } = await get('/api/teams/messages?' + q({ id }));
    return msgs.flatMap((m) => [`[${t(m.ts)}] ${m.name}: ${strip(m.html) || m.text}  {id ${m.id}}`, ...(m.thread || []).map((r) => `    [${t(r.ts)}] ${r.name}: ${strip(r.html) || r.text}`)]).join('\n');
  },
  async cal([days = '2']) {
    const now = Date.now();
    const { events } = await get('/api/cal/events?' + q({ from: new Date(now - 36e5).toISOString(), to: new Date(now + days * 864e5).toISOString() }));
    return events.filter((e) => !e.cancelled).map((e) => `${e.allDay ? 'all day    ' : t(e.start) + '–' + t(e.end).slice(6)} ${e.subject} · ${e.response}${e.join ? ' · teams' : e.location ? ' · ' + one(e.location, 30) : ''}  [${e.id}]`).join('\n');
  },
  async jira([jql]) {
    const { issues, errors } = await get('/api/jira/issues' + (jql ? '?' + q({ jql }) : ''));
    return issues.map((i) => `${i.site}/${i.key} [${i.status}] ${one(i.summary, 80)} · ${i.assigneeMe ? 'me' : i.assignee || 'unassigned'} · ${t(i.updated)}`).join('\n') + (errors?.length ? '\nerrors: ' + errors.join('; ') : '');
  },
  async 'jira-read'([site, key]) {
    return (await get('/api/context?' + q({ u: `${BASE}/#jira/${site}/${key}` }))).text + '\n\ntransitions: ' + (await get('/api/jira/issue?' + q({ site, key }))).transitions.map((x) => `${x.id}=${x.name}`).join(', ');
  },
  async files([search]) {
    if (search) return (await get('/api/files/search?' + q({ q: search }))).items.map((f) => `${f.name} · ${f.by} · ${f.url}`).join('\n');
    const h = await get('/api/files/home');
    return ['SITES', ...h.sites.map((s) => `  ${s.name} · ${s.url}`), 'RECENT', ...h.recent.map((f) => `  ${f.name} · ${f.url}`)].join('\n');
  },
  async who(words) {
    const { matches } = await get('/api/who?' + q({ q: words.join(' ') }));
    if (!matches.length) return `not in workspace: ${words.join(' ')}`;
    return (matches.length > 1 ? `${matches.length} people match — pick one:\n` : '') + matches.map(fmtPerson).join('\n');
  },
  // resolves every name to exactly one person, then opens the conversation; nothing is posted
  async dm([list]) {
    const ids = [];
    for (const n of (list || '').split(',').map((x) => x.trim()).filter(Boolean)) {
      const { matches } = await get('/api/who?' + q({ q: n }));
      if (matches.length !== 1) throw new Error(matches.length ? `"${n}" is ambiguous:\n${matches.map(fmtPerson).join('\n')}` : `"${n}" not in workspace`);
      ids.push(matches[0].id);
    }
    if (!ids.length) throw new Error('usage: hub.mjs dm <name|email>[,<name|email>…]');
    const r = await fetch(BASE + '/api/open', { method: 'POST', body: JSON.stringify({ users: ids }) }).then((r) => r.json());
    if (r.error) throw new Error(r.error);
    return `${r.row.id} · ${r.row.name} (opened, nothing sent)`;
  },
  async link([u]) { return (await get('/api/context?' + q({ u }))).text; },
  async get([p]) { return JSON.stringify(await get(p), null, 1); },
  async post([p, body]) { return JSON.stringify(await post(p, JSON.parse(body || '{}'))); },
};

if (!cmds[cmd]) {
  console.log(`usage: node hub.mjs <${Object.keys(cmds).join('|')}> — details in the header of ~/slack-reader/hub.mjs`);
  process.exit(cmd ? 1 : 0);
}
cmds[cmd](args).then((o) => console.log(o)).catch((e) => { console.error('error: ' + e.message); process.exit(1); });
