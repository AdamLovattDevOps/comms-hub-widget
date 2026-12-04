// Calendar, SharePoint/OneDrive files and Teams, through the same Graph sign-in as mail.js.
import { graph } from './mail.js';

const POLL_MS = 20_000;
let push = () => {};
let myId = null;
let tenantId = null;
const chatLast = new Map(); // chat id -> last message id seen, to spot new messages

const strip = (html) => (html || '').replace(/<br\s*\/?>/gi, '\n').replace(/<\/p>/gi, '\n').replace(/<[^>]+>/g, '')
  .replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'").trim();

// ---------- teams
const slimTeamsMsg = (m) => ({
  id: m.id, ts: m.createdDateTime, user: m.from?.user?.id || m.from?.application?.id || '',
  name: m.from?.user?.displayName || m.from?.application?.displayName || 'system',
  html: m.body?.contentType === 'html' ? m.body.content : null, text: m.body?.contentType === 'text' ? m.body.content : strip(m.body?.content),
  type: m.messageType, replies: m.replies?.length || 0, deleted: !!m.deletedDateTime,
  reactions: (m.reactions || []).map((r) => ({ name: r.reactionType, user: r.user?.user?.id })),
  atts: (m.attachments || []).filter((a) => a.contentType === 'reference').map((a) => ({ name: a.name, url: a.contentUrl })),
});

function chatName(c) {
  if (c.topic?.trim()) return c.topic.trim();
  const others = (c.members || []).filter((m) => m.userId !== myId).map((m) => m.displayName);
  return others.join(', ') || 'chat';
}

async function listChats() {
  const r = await graph('/me/chats?$expand=members,lastMessagePreview&$top=50&$orderby=lastMessagePreview/createdDateTime desc');
  return r.value.map((c) => ({
    id: c.id, kind: c.chatType === 'oneOnOne' ? 'im' : c.chatType === 'meeting' ? 'meet' : 'mpim', name: chatName(c),
    last: c.lastMessagePreview && { id: c.lastMessagePreview.id, ts: c.lastMessagePreview.createdDateTime, name: c.lastMessagePreview.from?.user?.displayName || '', user: c.lastMessagePreview.from?.user?.id, text: strip(c.lastMessagePreview.body?.content) },
    unread: c.viewpoint?.lastMessageReadDateTime && c.lastMessagePreview ? c.lastMessagePreview.createdDateTime > c.viewpoint.lastMessageReadDateTime : false,
  }));
}

async function pollChats() {
  try {
    const chats = await listChats();
    const fresh = [];
    for (const c of chats) {
      if (!c.last) continue;
      const prev = chatLast.get(c.id);
      if (prev && prev !== c.last.id && c.last.user !== myId) fresh.push(c.id);
      chatLast.set(c.id, c.last.id);
    }
    push({ type: 'teams-poll', chats, fresh });
  } catch (e) { if (e.status !== 401) console.warn('teams poll', e.message); }
}

// ---------- routes
export const routes = {
  // ---- calendar
  'GET /api/cal/events': async (q) => {
    const start = q.get('from') || new Date(Date.now() - 864e5).toISOString();
    const end = q.get('to') || new Date(Date.now() + 14 * 864e5).toISOString();
    const r = await graph(`/me/calendarView?startDateTime=${start}&endDateTime=${end}&$top=200&$orderby=start/dateTime&$select=id,subject,start,end,location,organizer,isAllDay,isCancelled,responseStatus,onlineMeeting,webLink,showAs,attendees,bodyPreview,isOrganizer`, { headers: { prefer: 'outlook.timezone="UTC"' } });
    return {
      events: r.value.map((e) => ({
        id: e.id, subject: e.subject || '(no title)', start: e.start.dateTime + 'Z', end: e.end.dateTime + 'Z', allDay: e.isAllDay,
        cancelled: e.isCancelled, location: e.location?.displayName || '', organizer: e.organizer?.emailAddress?.name || '',
        response: e.responseStatus?.response, join: e.onlineMeeting?.joinUrl || null, web: e.webLink, showAs: e.showAs,
        isOrganizer: e.isOrganizer, preview: e.bodyPreview?.slice(0, 300) || '',
        attendees: (e.attendees || []).map((a) => ({ name: a.emailAddress?.name, email: a.emailAddress?.address, response: a.status?.response })),
      })),
    };
  },
  'POST /api/cal/respond': async (_, { id, action, comment }) => {
    await graph(`/me/events/${id}/${action}`, { method: 'POST', body: { comment: comment || '', sendResponse: true } });
    return { ok: true };
  },
  'POST /api/cal/create': async (_, { subject, start, end, attendees = [], online }) => {
    const e = await graph('/me/events', { method: 'POST', body: {
      subject, start: { dateTime: start, timeZone: 'UTC' }, end: { dateTime: end, timeZone: 'UTC' },
      attendees: attendees.map((a) => ({ emailAddress: { address: a }, type: 'required' })),
      ...(online ? { isOnlineMeeting: true, onlineMeetingProvider: 'teamsForBusiness' } : {}),
    } });
    return { id: e.id };
  },

  // ---- files (OneDrive + SharePoint)
  'GET /api/files/home': async () => {
    const [recent, sites] = await Promise.all([
      graph('/me/drive/recent?$top=40').catch(() => ({ value: [] })),
      graph('/me/followedSites?$select=id,displayName,webUrl').catch(() => ({ value: [] })),
    ]);
    return { recent: recent.value.map(slimItem), sites: sites.value.map((s) => ({ id: s.id, name: s.displayName, url: s.webUrl })) };
  },
  'GET /api/files/search': async (q) => {
    const r = await graph('/search/query', { method: 'POST', body: { requests: [{ entityTypes: ['driveItem'], query: { queryString: q.get('q') }, size: 40 }] } });
    const hits = r.value?.[0]?.hitsContainers?.[0]?.hits || [];
    return { items: hits.map((h) => ({ ...slimItem(h.resource), summary: strip(h.summary) })) };
  },
  // children of a site's default library, a drive folder, or my OneDrive root
  'GET /api/files/list': async (q) => {
    const site = q.get('site'), drive = q.get('drive'), item = q.get('item');
    const p = site ? `/sites/${site}/drive/root/children` : drive && item ? `/drives/${drive}/items/${item}/children` : '/me/drive/root/children';
    return { items: (await graph(`${p}?$top=200`)).value.map(slimItem) };
  },

  // ---- teams
  'GET /api/teams/chats': async () => ({ me: myId, chats: await listChats() }),
  'GET /api/teams/channels': async () => {
    const teams = (await graph('/me/joinedTeams?$select=id,displayName')).value;
    const out = [];
    for (const t of teams) {
      const ch = (await graph(`/teams/${t.id}/channels?$select=id,displayName`).catch(() => ({ value: [] }))).value;
      for (const c of ch) out.push({ id: `${t.id}|${c.id}`, kind: 'ch', name: `${t.displayName} / ${c.displayName}`, last: null });
    }
    return { channels: out };
  },
  'GET /api/teams/messages': async (q) => {
    const id = q.get('id');
    const p = id.includes('|') ? (([t, c]) => `/teams/${t}/channels/${c}/messages?$top=50&$expand=replies`)(id.split('|')) : `/chats/${id}/messages?$top=50`;
    const r = await graph(p);
    return { msgs: r.value.filter((m) => m.messageType === 'message' && !m.deletedDateTime).map((m) => ({ ...slimTeamsMsg(m), thread: (m.replies || []).map(slimTeamsMsg).reverse() })).reverse() };
  },
  // marks the chat read in Teams itself, so other clients and the next poll agree
  'POST /api/teams/read': async (_, { id }) => {
    if (id.includes('|')) return { ok: true }; // channels have no per-user read state in Graph
    await graph(`/chats/${id}/markChatReadForUser`, { method: 'POST', body: { user: { id: myId, tenantId } } });
    return { ok: true };
  },

  'POST /api/teams/send': async (_, { id, text, replyTo }) => {
    const html = text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/\n/g, '<br>');
    const body = { body: { contentType: 'html', content: html } };
    if (id.includes('|')) {
      const [t, c] = id.split('|');
      await graph(`/teams/${t}/channels/${c}/messages${replyTo ? `/${replyTo}/replies` : ''}`, { method: 'POST', body });
    } else await graph(`/chats/${id}/messages`, { method: 'POST', body });
    return { ok: true };
  },
};

function slimItem(i) {
  return {
    id: i.id, name: i.name, folder: !!i.folder, size: i.size, url: i.webUrl,
    modified: i.lastModifiedDateTime || i.fileSystemInfo?.lastModifiedDateTime,
    by: i.lastModifiedBy?.user?.displayName || '', drive: i.parentReference?.driveId || i.remoteItem?.parentReference?.driveId,
    site: i.parentReference?.siteId, ext: (i.name || '').split('.').pop().toLowerCase(),
  };
}

export async function start(pushFn) {
  push = pushFn;
  try {
    myId = (await graph('/me?$select=id')).id;
    tenantId = (await graph('/organization?$select=id')).value[0].id;
  } catch { return; }
  await pollChats();
  setInterval(pollChats, POLL_MS);
}
