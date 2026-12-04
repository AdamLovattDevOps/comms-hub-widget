// Jira tab: one view over up to two Jira Cloud sites from .env (Basic auth with API tokens).
const env = process.env;
const SITES = [
  { id: env.JIRA_LABEL || 'jira', url: env.JIRA_BASE_URL, email: env.JIRA_EMAIL, token: env.JIRA_API_TOKEN },
  { id: env.JIRA2_LABEL || 'jira2', url: env.JIRA2_BASE_URL, email: env.JIRA2_EMAIL, token: env.JIRA2_API_TOKEN },
].filter((s) => s.url && s.email && s.token);

const POLL_MS = 60_000;
const FIELDS = 'summary,status,priority,project,updated,created,assignee,reporter,issuetype,duedate,watches';
// everything open that involves me: assigned, reported, watched, or mentioning my account id anywhere
const mine = (s) => `(assignee = currentUser() OR reporter = currentUser() OR watcher = currentUser()${s.me ? ` OR text ~ "${s.me}"` : ''}) AND statusCategory != Done ORDER BY updated DESC`;
const mentionsJql = (s) => `text ~ "${s.me}" AND statusCategory != Done`;

const site = (id) => SITES.find((s) => s.id === id);
async function jira(s, p, opts = {}) {
  const r = await fetch(s.url + p, {
    ...opts,
    headers: { authorization: 'Basic ' + Buffer.from(`${s.email}:${s.token}`).toString('base64'), accept: 'application/json', 'content-type': 'application/json' },
    body: opts.body ? JSON.stringify(opts.body) : undefined,
  });
  if (r.status === 204) return {};
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(j.errorMessages?.[0] || Object.values(j.errors || {})[0] || r.statusText);
  return j;
}

const slim = (s, i) => ({
  site: s.id, key: i.key, url: `${s.url}/browse/${i.key}`, summary: i.fields.summary,
  status: i.fields.status?.name, cat: i.fields.status?.statusCategory?.key, // new | indeterminate | done
  priority: i.fields.priority?.name, project: i.fields.project?.key, projectName: i.fields.project?.name,
  type: i.fields.issuetype?.name, updated: i.fields.updated, due: i.fields.duedate,
  assignee: i.fields.assignee?.displayName || null, assigneeMe: i.fields.assignee?.accountId === s.me,
  reporterMe: i.fields.reporter?.accountId === s.me, watching: !!i.fields.watches?.isWatching,
  reporter: i.fields.reporter?.displayName || null,
});

// tag each issue with whether it mentions me (separate query: mentions aren't a field)
async function searchMine(s) {
  const [all, ment] = await Promise.all([search(s, mine(s)), s.me ? search(s, mentionsJql(s)).catch(() => []) : []]);
  const m = new Set(ment.map((i) => i.key));
  for (const i of all) i.mentioned = m.has(i.key);
  return all;
}
async function search(s, jql) {
  const out = [];
  let token;
  do { // pages of 100, capped at 500 per site
    const q = new URLSearchParams({ jql, fields: FIELDS, maxResults: '100', ...(token ? { nextPageToken: token } : {}) });
    const r = await jira(s, `/rest/api/3/search/jql?${q}`);
    out.push(...r.issues.map((i) => slim(s, i)));
    token = r.nextPageToken;
  } while (token && out.length < 500);
  return out;
}

let push = () => {};
const lastSeen = new Map(); // site:key -> updated
async function poll() {
  const out = [], changed = [];
  for (const s of SITES) {
    try {
      for (const i of await searchMine(s)) {
        out.push(i);
        const k = `${i.site}:${i.key}`, prev = lastSeen.get(k);
        if (prev && prev !== i.updated) changed.push(k);
        lastSeen.set(k, i.updated);
      }
    } catch (e) { console.warn('jira', s.id, e.message); }
  }
  push({ type: 'jira-poll', issues: out, changed });
}

export const routes = {
  'GET /api/jira/issues': async (q) => {
    const jql = q.get('jql');
    const all = await Promise.all(SITES.map((s) => (jql ? search(s, jql) : searchMine(s)).catch((e) => ({ error: `${s.id}: ${e.message}` }))));
    return { sites: SITES.map((s) => ({ id: s.id, url: s.url })), issues: all.filter(Array.isArray).flat(), errors: all.filter((x) => x.error).map((x) => x.error) };
  },

  'GET /api/jira/issue': async (q) => {
    const s = site(q.get('site')), key = q.get('key');
    const [i, t] = await Promise.all([
      jira(s, `/rest/api/3/issue/${key}?fields=${FIELDS},description,comment,labels,parent,issuelinks`),
      jira(s, `/rest/api/3/issue/${key}/transitions`),
    ]);
    return {
      ...slim(s, i), description: i.fields.description, labels: i.fields.labels || [], parent: i.fields.parent ? { key: i.fields.parent.key, summary: i.fields.parent.fields?.summary } : null,
      links: (i.fields.issuelinks || []).map((l) => { const o = l.outwardIssue || l.inwardIssue; return { rel: l.outwardIssue ? l.type.outward : l.type.inward, key: o.key, summary: o.fields?.summary, status: o.fields?.status?.name }; }),
      comments: (i.fields.comment?.comments || []).map((c) => ({ id: c.id, author: c.author?.displayName, created: c.created, body: c.body })),
      transitions: t.transitions.map((x) => ({ id: x.id, name: x.name, to: x.to?.name, cat: x.to?.statusCategory?.key })),
    };
  },

  'POST /api/jira/comment': async (_, { site: id, key, text }) => {
    const content = text.split(/\n{2,}/).map((p) => ({ type: 'paragraph', content: p.split('\n').flatMap((line, n) => [...(n ? [{ type: 'hardBreak' }] : []), ...(line ? [{ type: 'text', text: line }] : [])]) }));
    await jira(site(id), `/rest/api/3/issue/${key}/comment`, { method: 'POST', body: { body: { type: 'doc', version: 1, content } } });
    return { ok: true };
  },

  'POST /api/jira/transition': async (_, { site: id, key, transition }) => {
    await jira(site(id), `/rest/api/3/issue/${key}/transitions`, { method: 'POST', body: { transition: { id: transition } } });
    return { ok: true };
  },

  'POST /api/jira/assign': async (_, { site: id, key }) => {
    const s = site(id);
    await jira(s, `/rest/api/3/issue/${key}/assignee`, { method: 'PUT', body: { accountId: s.me } });
    return { ok: true };
  },
};

export async function start(pushFn) {
  push = pushFn;
  for (const s of SITES) { try { s.me = (await jira(s, '/rest/api/3/myself')).accountId; } catch (e) { console.warn('jira', s.id, e.message); } }
  await poll();
  setInterval(poll, POLL_MS);
}
