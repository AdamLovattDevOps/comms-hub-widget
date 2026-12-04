// Outlook tab: Microsoft Graph as the signed-in user (delegated, device code sign-in).
// Graph push needs a public webhook, so new mail is found by polling the inbox.
import fs from 'node:fs';
import path from 'node:path';
import { PublicClientApplication } from '@azure/msal-node';

const { MAIL_CLIENT_ID, MAIL_TENANT_ID } = process.env;
// requested at sign-in (dynamic consent), so the app registration needs no changes when this grows
const SCOPES = [
  'User.Read', 'User.ReadBasic.All', 'People.Read', 'offline_access',
  'Mail.ReadWrite', 'Mail.Send', 'Mail.ReadWrite.Shared', 'Mail.Send.Shared',
  'Calendars.ReadWrite', 'Sites.Read.All', 'Files.ReadWrite.All',
  'Chat.ReadWrite', 'ChannelMessage.Read.All', 'ChannelMessage.Send', 'Team.ReadBasic.All', 'Channel.ReadBasic.All',
];
// shared mailboxes shown as extra inboxes, e.g. MAIL_SHARED=team@example.com
const SHARED = (process.env.MAIL_SHARED || '').split(',').map((s) => s.trim()).filter(Boolean);
const box = (mb) => (mb && mb !== 'me' ? `/users/${encodeURIComponent(mb)}` : '/me');
const GRAPH = 'https://graph.microsoft.com/v1.0';
const CACHE = path.join(import.meta.dirname, 'mail-token.json');
const POLL_MS = 25_000;
const LIST_FIELDS = 'id,conversationId,subject,from,receivedDateTime,isRead,bodyPreview,hasAttachments,flag';
const MEETING = { meetingRequest: 'invite', meetingCancelled: 'cancelled', meetingAccepted: 'accepted', meetingTenativelyAccepted: 'maybe', meetingDeclined: 'declined' };

const cachePlugin = {
  beforeCacheAccess: async (ctx) => { try { ctx.tokenCache.deserialize(fs.readFileSync(CACHE, 'utf8')); } catch {} },
  afterCacheAccess: async (ctx) => { if (ctx.cacheHasChanged) fs.writeFileSync(CACHE, ctx.tokenCache.serialize(), { mode: 0o600 }); },
};
const pca = MAIL_CLIENT_ID && new PublicClientApplication({
  auth: { clientId: MAIL_CLIENT_ID, authority: `https://login.microsoftonline.com/${MAIL_TENANT_ID}` },
  cache: { cachePlugin },
});

let push = () => {};
let signedIn = () => {};
export const onSignedIn = (fn) => { signedIn = fn; };
let login = null;   // { code, url } while a device-code sign-in is pending
let me = null;      // { name, email }
const seen = {}; // mailbox -> Set of inbox ids already announced
let polling = null;

async function token() {
  const [account] = await pca.getTokenCache().getAllAccounts();
  if (!account) return null;
  try { return (await pca.acquireTokenSilent({ account, scopes: SCOPES })).accessToken; } catch { return null; }
}

export async function graph(p, opts = {}) {
  const t = await token();
  if (!t) throw Object.assign(new Error('signed_out'), { status: 401 });
  const r = await fetch(p.startsWith('http') ? p : GRAPH + p, {
    ...opts,
    headers: { authorization: `Bearer ${t}`, 'content-type': 'application/json', ...opts.headers },
    body: opts.body && typeof opts.body !== 'string' && !(opts.body instanceof Buffer) ? JSON.stringify(opts.body) : opts.body,
  });
  if (opts.raw) return r;
  if (r.status === 202 || r.status === 204) return {};
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw Object.assign(new Error(j.error?.message || r.statusText), { status: r.status });
  return j;
}

const addr = (a) => ({ name: a?.emailAddress?.name || a?.emailAddress?.address || '', email: a?.emailAddress?.address || '' });
const slimItem = (m) => ({
  id: m.id, conv: m.conversationId, subject: m.subject || '(no subject)', from: addr(m.from),
  ts: m.receivedDateTime, unread: !m.isRead, preview: (m.bodyPreview || '').slice(0, 160),
  att: m.hasAttachments, flagged: m.flag?.flagStatus === 'flagged',
});

async function startSession() {
  const u = await graph('/me?$select=displayName,mail,userPrincipalName');
  me = { name: u.displayName, email: u.mail || u.userPrincipalName };
  for (const mb of ['me', ...SHARED]) {
    try { seen[mb] = new Set((await graph(`${box(mb)}/mailFolders/inbox/messages?$top=50&$select=id`)).value.map((m) => m.id)); }
    catch (e) { console.warn('mailbox', mb, e.message); }
  }
  push({ type: 'mail-state', me, boxes: ['me', ...SHARED] });
  clearInterval(polling);
  polling = setInterval(poll, POLL_MS);
  signedIn();
}

async function poll() {
  for (const mb of Object.keys(seen)) {
    try {
      const r = await graph(`${box(mb)}/mailFolders/inbox/messages?$top=25&$orderby=receivedDateTime desc&$select=${LIST_FIELDS}`);
      const fresh = r.value.filter((m) => !seen[mb].has(m.id));
      for (const m of fresh) seen[mb].add(m.id);
      // always push the head of the inbox so read/unread from other clients shows up too
      push({ type: 'mail-poll', mb, items: r.value.map(slimItem), fresh: fresh.map((m) => m.id) });
    } catch (e) {
      if (e.status === 401) { clearInterval(polling); me = null; return push({ type: 'mail-state', me }); }
      console.warn('mail poll', mb, e.message);
    }
  }
}

// Graph renders reply/forward `comment` as HTML, so plain newlines collapse — escape and convert.
const toHtml = (s = '') => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/\r?\n/g, '<br>');

// Build a draft (new / reply / replyAll / forward), attach files, then send.
// Optional `html` replaces `text` as the body (sent as-is, caller supplies safe markup).
async function compose({ mb, mode, id, to = [], cc = [], subject, text, html, files = [], draftOnly = false }) {
  const recips = (list) => list.map((e) => ({ emailAddress: { address: e } }));
  let draft;
  if (mode === 'new') {
    draft = await graph(`${box(mb)}/messages`, { method: 'POST', body: { subject, body: html ? { contentType: 'HTML', content: html } : { contentType: 'Text', content: text }, toRecipients: recips(to), ccRecipients: recips(cc) } });
  } else {
    const action = { reply: 'createReply', replyAll: 'createReplyAll', forward: 'createForward' }[mode];
    draft = await graph(`${box(mb)}/messages/${id}/${action}`, { method: 'POST', body: { comment: html || toHtml(text), ...(mode === 'forward' ? { toRecipients: recips(to) } : {}) } });
    if (to.length && mode !== 'forward') await graph(`${box(mb)}/messages/${draft.id}`, { method: 'PATCH', body: { toRecipients: recips(to), ccRecipients: recips(cc) } });
  }
  for (const f of files) {
    await graph(`${box(mb)}/messages/${draft.id}/attachments`, { method: 'POST', body: { '@odata.type': '#microsoft.graph.fileAttachment', name: f.name, contentType: f.type || 'application/octet-stream', contentBytes: f.data } });
  }
  if (draftOnly) return { draftId: draft.id };
  await graph(`${box(mb)}/messages/${draft.id}/send`, { method: 'POST' });
}

export const routes = {
  'GET /api/mail/state': async () => {
    if (!pca) return { configured: false };
    if (!me && (await token())) await startSession().catch(() => {});
    return { configured: true, me, login, boxes: ['me', ...SHARED] };
  },

  'POST /api/mail/login': async () => {
    if (login) return { login };
    return await new Promise((resolve) => {
      pca.acquireTokenByDeviceCode({
        scopes: SCOPES,
        deviceCodeCallback: (r) => { login = { code: r.userCode, url: r.verificationUri }; resolve({ login }); },
      }).then(async () => { login = null; await startSession(); })
        .catch((e) => { login = null; push({ type: 'mail-state', me: null, error: e.errorCode || e.message }); resolve({ error: e.message }); });
    });
  },

  'GET /api/mail/list': async (q) => {
    const folder = q.get('f') || 'inbox', b = box(q.get('mb'));
    const search = q.get('q');
    const p = search
      ? `${b}/mailFolders/${folder}/messages?$search="${search.replace(/"/g, '')}"&$top=50&$select=${LIST_FIELDS}`
      : `${b}/mailFolders/${folder}/messages?$top=100&$orderby=receivedDateTime desc&$select=${LIST_FIELDS}`;
    return { items: (await graph(p)).value.map(slimItem) };
  },

  // every message in the conversation, oldest first, with bodies and attachment metadata
  'GET /api/mail/conv': async (q) => {
    const conv = q.get('c').replace(/'/g, "''"), b = box(q.get('mb'));
    const r = await graph(`${b}/messages?$filter=conversationId eq '${conv}'&$top=50&$select=${LIST_FIELDS},body,uniqueBody,toRecipients,ccRecipients,bccRecipients,parentFolderId`);
    const msgs = r.value.sort((a, b) => a.receivedDateTime.localeCompare(b.receivedDateTime));
    return {
      msgs: await Promise.all(msgs.map(async (m) => ({
        ...slimItem(m), html: m.body?.contentType === 'html' ? m.body.content : null, text: m.body?.contentType === 'text' ? m.body.content : null,
        // uniqueBody = only what this message added, without the quoted history below it
        uhtml: m.uniqueBody?.contentType === 'html' ? m.uniqueBody.content : null, utext: m.uniqueBody?.contentType === 'text' ? m.uniqueBody.content : null,
        // @odata.type survives $select, unlike meetingMessageType
        invite: m['@odata.type'] === '#microsoft.graph.eventMessageRequest' ? 'invite' : MEETING[m.meetingMessageType] || null,
        to: (m.toRecipients || []).map(addr), cc: (m.ccRecipients || []).map(addr), bcc: (m.bccRecipients || []).map(addr),
        atts: m.hasAttachments ? (await graph(`${b}/messages/${m.id}/attachments`)).value.map(({ contentBytes, ...a }) => a) : [],
      }))),
    };
  },

  'POST /api/mail/read': async (_, { mb, ids, unread }) => {
    await Promise.all(ids.map((id) => graph(`${box(mb)}/messages/${id}`, { method: 'PATCH', body: { isRead: !unread } })));
    return { ok: true };
  },

  'POST /api/mail/move': async (_, { mb, ids, to }) => {
    await Promise.all(ids.map((id) => graph(`${box(mb)}/messages/${id}/move`, { method: 'POST', body: { destinationId: to } })));
    return { ok: true };
  },

  'POST /api/mail/flag': async (_, { mb, id, on }) => {
    await graph(`${box(mb)}/messages/${id}`, { method: 'PATCH', body: { flag: { flagStatus: on ? 'flagged' : 'notFlagged' } } });
    return { ok: true };
  },

  // every unread message in the folder, patched 20 at a time through $batch
  'POST /api/mail/readall': async (_, { mb, folder = 'inbox' }) => {
    const b = box(mb);
    let n = 0;
    for (;;) {
      const r = await graph(`${b}/mailFolders/${folder}/messages?$filter=isRead eq false&$top=100&$select=id`);
      if (!r.value.length) break;
      for (let i = 0; i < r.value.length; i += 20) {
        const requests = r.value.slice(i, i + 20).map((m, j) => ({ id: String(j), method: 'PATCH', url: `${b}/messages/${m.id}`, headers: { 'content-type': 'application/json' }, body: { isRead: true } }));
        await graph('/$batch', { method: 'POST', body: { requests } });
      }
      n += r.value.length;
      if (n > 5000) break;
    }
    return { ok: true, n };
  },

  // RSVP to a meeting invite email: find its event, then accept / tentativelyAccept / decline
  'POST /api/mail/rsvp': async (_, { mb, id, action }) => {
    const m = await graph(`${box(mb)}/messages/${id}?$expand=microsoft.graph.eventMessage/event($select=id)`);
    if (!m.event?.id) throw new Error('no event on this message');
    await graph(`${box(mb)}/events/${m.event.id}/${action}`, { method: 'POST', body: { sendResponse: true } });
    return { ok: true };
  },

  // folder tree (two levels), with unread counts
  'GET /api/mail/folders': async (q) => {
    const b = box(q.get('mb'));
    const top = (await graph(`${b}/mailFolders?$top=100&$select=id,displayName,unreadItemCount,totalItemCount,childFolderCount`)).value;
    const out = [];
    for (const f of top) {
      out.push({ id: f.id, name: f.displayName, unread: f.unreadItemCount, depth: 0 });
      if (f.childFolderCount) {
        const kids = (await graph(`${b}/mailFolders/${f.id}/childFolders?$top=100&$select=id,displayName,unreadItemCount`).catch(() => ({ value: [] }))).value;
        for (const k of kids) out.push({ id: k.id, name: k.displayName, unread: k.unreadItemCount, depth: 1 });
      }
    }
    return { folders: out };
  },

  'POST /api/mail/send': async (_, body) => ({ ok: true, ...(await compose(body)) }),

  'GET /api/mail/people': async (q) => {
    const r = await graph(`/me/people?$search="${(q.get('q') || '').replace(/"/g, '')}"&$top=8&$select=displayName,scoredEmailAddresses`);
    return { people: r.value.filter((p) => p.scoredEmailAddresses?.[0]).map((p) => ({ name: p.displayName, email: p.scoredEmailAddresses[0].address })) };
  },
};

// attachment bytes (inline cid: images and downloads)
export async function attachment(res, q) {
  const r = await graph(`${box(q.get('mb'))}/messages/${q.get('m')}/attachments/${q.get('a')}/$value`, { raw: true });
  res.writeHead(r.status, { 'content-type': r.headers.get('content-type') || 'application/octet-stream', 'cache-control': 'private, max-age=86400' });
  res.end(Buffer.from(await r.arrayBuffer()));
}

export async function start(pushFn) {
  push = pushFn;
  if (pca && (await token())) await startSession().catch((e) => console.warn('mail', e.message));
}
