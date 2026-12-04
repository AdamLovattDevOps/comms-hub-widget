// Teams, Calendar and Files tabs. They share one list pane (#xrows) and one main pane (#xmain).
// Shared helpers ($, $$, esc, api, when, flash, alertBar, canNotify, nameColor, richHtml) come from index.html.

const X={teams:null,cal:null,files:null};
let xsel=0,xview=[],xcur=null;
const iso=t=>Date.parse(t)/1000;
const hhmm=t=>new Date(t).toTimeString().slice(0,5);
const dayLabel=t=>new Date(t).toLocaleDateString('en-GB',{weekday:'short',day:'numeric',month:'short'});
const active=()=>X[mode];

function xRender(){const m=active();if(!m)return;
  const q=$('#xq').value.toLowerCase();
  xview=m.rows().filter(r=>!q||m.searchesServer||(r.search||r.name||'').toLowerCase().includes(q));
  xsel=Math.max(0,Math.min(xsel,xview.length-1));
  $('#xrows').innerHTML=xview.map((r,i)=>r.sep?`<div class="xsep">${esc(r.sep)}</div>`:m.row(r,i,i===xsel).replace('class="row',xcur&&r.id&&r.id===xcur.id?'class="row open':'class="row')).join('')||`<div class="empty">${m.empty||'nothing here'}</div>`;
  $('#xrows .row.sel')?.scrollIntoView({block:'nearest'});
}
function xOpen(i){const r=xview[i];if(!r||r.sep)return;xsel=i;xcur=r;setHash(mode==='jira'?['jira',r.site,r.key]:mode==='files'?['files']:[mode,r.id]);document.body.classList.add('open');active().open(r);xRender()}
function xMove(d){let i=xsel;do{i+=d}while(xview[i]?.sep);if(xview[i]){xsel=i;xRender()}}
$('#xrows').onclick=e=>{const r=e.target.closest('.row[data-i]');if(r)xOpen(+r.dataset.i)};
$('#xq').oninput=()=>{xsel=0;xRender()};
$('#xq').onkeydown=e=>{
  if(e.key==='Enter'){e.preventDefault();active()?.search?.($('#xq').value.trim());$('#xq').blur()}
  if(e.key==='Escape'){$('#xq').blur()}
  e.stopPropagation();
};
function xActivate(m){
  $('#xq').value='';xsel=0;xcur=null;
  $('#xq').placeholder=X[m].placeholder;$('#xhead').innerHTML='';$('#xbar').innerHTML=X[m].bar||'';$('#xbody').innerHTML='';
  $('#xin').style.display=X[m].input?'flex':'none';
  X[m].activate();xRender();
}
function xKey(e){
  const m=active(),k=e.key;
  if(m.keys?.(e))return e.preventDefault();
  if(k==='j'||k==='ArrowDown')xMove(1);
  else if(k==='k'||k==='ArrowUp')xMove(-1);
  else if(k==='Enter')xOpen(xsel);
  else if(k==='/')$('#xq').focus();
  else if(k==='i'&&m.input&&xcur)$('#xtxt').focus();
  else if(k==='Escape')document.body.classList.remove('open');
  else return;
  e.preventDefault();
}
$('#xbar').onclick=e=>{const b=e.target.closest('[data-a]');if(b)active()?.act?.(b.dataset.a)};

// sanitise Teams/SharePoint HTML down to formatting tags, then colour it like the rest
function cleanHtml(html){
  const doc=new DOMParser().parseFromString(html||'','text/html');
  const ok=new Set(['B','STRONG','I','EM','U','S','STRIKE','DEL','CODE','PRE','BLOCKQUOTE','P','BR','UL','OL','LI','A','H1','H2','H3','H4','SPAN','DIV','TABLE','TR','TD','TH','TBODY','THEAD','IMG','AT']);
  const walk=n=>{for(const c of[...n.children]){
    if(!ok.has(c.tagName)){c.replaceWith(...c.childNodes);continue}
    for(const a of[...c.attributes])if(!['href','src','alt'].includes(a.name))c.removeAttribute(a.name);
    if(c.tagName==='A'){c.target='_blank';if(!/^https?:/.test(c.getAttribute('href')||''))c.removeAttribute('href')}
    if(c.tagName==='AT')c.outerHTML=`<span class="mention">@${esc(c.textContent)}</span>`;
    else if(c.tagName==='IMG'&&!/^https:/.test(c.getAttribute('src')||''))c.remove();
    else walk(c)}};
  walk(doc.body);return doc.body.innerHTML;
}

// ================= TEAMS
let tchats=[],tchannels=[],tmsgs=[],tme=null,treply=null;
X.teams={placeholder:'/ filter chats & channels',input:true,empty:'sign in on the mail tab first',
  activate(){if(!tchats.length)this.load()},
  async load(){const r=await api('/api/teams/chats');if(r.error)return;tme=r.me;tchats=r.chats;xRender();teamsCount();
    if(!tchannels.length){const c=await api('/api/teams/channels');tchannels=c.channels||[];xRender()}},
  rows(){const chats=[...tchats].sort((a,b)=>(b.last?.ts||'').localeCompare(a.last?.ts||''));
    return[...chats.map(c=>({...c,search:c.name})),...(tchannels.length?[{sep:'channels'}]:[]),...tchannels.map(c=>({...c,search:c.name}))]},
  row(r,i,sel){const g={im:'@',mpim:'&',meet:'◷',ch:'#'}[r.kind];
    const who=r.last&&r.kind!=='im'?(r.last.user===tme?'you':r.last.name)+': ':'';
    return `<div class="row${sel?' sel':''}${r.unread?' unread':''}" data-i="${i}">${r.kind!=='ch'&&r.unread?'<span class="rd" title="mark read (space)">○</span>':''}<div class="l1"><span class="g">${g}</span><span class="n">${esc(r.name)}</span><span class="t">${r.last?when(iso(r.last.ts)):''}</span></div>${r.last?`<div class="p">${esc(who+r.last.text.replace(/\s+/g,' '))}</div>`:''}</div>`},
  async open(r){treply=null;
    $('#xhead').innerHTML=`<span>${esc(r.kind==='ch'?'#'+r.name:r.name)}</span><span class="k">${{im:'chat',mpim:'group',meet:'meeting chat',ch:'channel'}[r.kind]}</span>`;
    $('#xtxt').placeholder=r.kind==='ch'?'new post · hover a post to reply':'message '+r.name;
    $('#xbody').innerHTML='<div class="empty">loading…</div>';
    const m=await api('/api/teams/messages?id='+encodeURIComponent(r.id));
    if(m.error){$('#xbody').innerHTML=`<div class="empty">${esc(m.error)}</div>`;return}
    tmsgs=m.msgs;this.renderMsgs();this.markRead(r);
  },
  renderMsgs(){
    const line=(m,reply)=>`<div class="m${m.user===tme?' me':''}${reply?' reply':''}"><span class="w">${hhmm(m.ts)}</span><span class="u" style="color:${nameColor(m.user||m.name)}">${esc(m.user===tme?'you':m.name)}</span><span class="x rich">${m.html?cleanHtml(m.html):richText(m.text)}${m.atts.map(a=>`<br><a class="f" href="${esc(a.url)}" target=_blank>📎 ${esc(a.name)}</a>`).join('')}${m.reactions.length?`<span class="tr"> ${[...new Set(m.reactions.map(x=>x.name))].map(n=>({like:'👍',heart:'❤️',laugh:'😆',surprised:'😮',sad:'😢',angry:'😠'}[n]||n)).join(' ')}</span>`:''}</span>
      ${!reply&&xcur?.kind==='ch'?`<span class="tl" data-id="${m.id}">↳ ${m.thread.length?m.thread.length+' replies · ':''}reply</span>`:''}</div>`;
    let h='',day='';
    for(const m of tmsgs){const d=dayLabel(m.ts);if(d!==day){h+=`<div class="day">── ${d} ──</div>`;day=d}
      h+=line(m);for(const r of m.thread||[])h+=line(r,true)}
    $('#xbody').innerHTML=h||'<div class="empty">no messages</div>';$('#xbody').scrollTop=1e9;
  },
  markRead(r){if(holdRead)return;const c=tchats.find(x=>x.id===r.id);if(c)c.unread=false;r.unread=false;teamsCount();if(mode==='teams')xRender();
    api('/api/teams/read',{id:r.id}).then(x=>{if(x.error)alertBar('mark read: '+x.error)})},
  async send(text){const r=await api('/api/teams/send',{id:xcur.id,text,replyTo:treply||undefined});
    if(r.error)return alertBar(r.error);treply=null;$('#xpr').textContent='>';setTimeout(()=>this.open(xcur),800)},
  event(d){if(d.type!=='teams-poll')return;
    tchats=d.chats;
    // the chat on screen counts as read
    if(mode==='teams'&&xcur&&document.hasFocus()){const c=tchats.find(x=>x.id===xcur.id);if(c?.unread)this.markRead(c)}
    if(mode==='teams')xRender();teamsCount();
    for(const id of d.fresh){const c=tchats.find(x=>x.id===id);if(!c)continue;
      if(mode==='teams'&&xcur?.id===id&&document.hasFocus()){this.open(c);continue}
      if(canNotify()){const n=new Notification('▣ '+c.name,{body:c.last.text,tag:'teams-'+id,meta:{who:c.last.name,where:'Teams · '+(c.kind==='im'?'DM with '+c.name:c.name)}});n.onclick=()=>{window.focus();setMode('teams');const i=xview.findIndex(r=>r.id===id);if(i>=0)xOpen(i);n.close()}}}
  },
};
function teamsCount(){$('#tteams').textContent=tchats.filter(c=>c.unread).length||''}
$('#xbody').addEventListener('click',e=>{const t=e.target.closest('.tl[data-id]');if(t&&mode==='teams'){treply=t.dataset.id;$('#xpr').textContent='↳ >';$('#xtxt').focus()}});
$('#xtxt').onkeydown=e=>{
  if(e.key==='Escape'){if(treply){treply=null;$('#xpr').textContent='>'}e.target.blur();return}
  if(e.key==='Enter'&&!e.shiftKey){e.preventDefault();const t=e.target.value.trim();if(!t||!xcur)return;e.target.value='';active()?.send?.(t)}
  e.stopPropagation();
};

// ================= CALENDAR
// list = agenda (now, rest of today, then upcoming days; finished events hidden)
// main = week grid from today; selecting an event shows its details, esc goes back to the grid
let events=[];
const startOfDay=d=>{d=new Date(d);d.setHours(0,0,0,0);return d};
const dayKey=d=>startOfDay(d).toDateString();
const until=t=>{const m=Math.round((Date.parse(t)-Date.now())/6e4);return m<1?'now':m<60?`in ${m}m`:m<600?`in ${Math.floor(m/60)}h${m%60?(m%60+'').padStart(2,'0'):''}`:''};
const mine=e=>!e.cancelled&&e.response!=='declined';
X.cal={placeholder:'/ filter events',empty:'nothing coming up',
  bar:'<span data-a="new"><b>c</b> new</span><span data-a="accept"><b>y</b> accept</span><span data-a="tentativelyAccept"><b>t</b> maybe</span><span data-a="decline"><b>x</b> decline</span><span data-a="join"><b>J</b> join</span><span data-a="web"><b>o</b> outlook</span><span data-a="grid"><b>w</b> week</span><span data-a="reload"><b>R</b> refresh</span>',
  activate(){this.load()},
  async load(){
    const from=startOfDay(Date.now()).toISOString(),to=new Date(+startOfDay(Date.now())+8*864e5).toISOString();
    const r=await api(`/api/cal/events?from=${from}&to=${to}`);if(r.error)return alertBar(r.error);
    const seen=new Set();
    events=r.events.filter(e=>{if(e.cancelled||e.response==='declined'||/^cancell?ed:/i.test(e.subject))return false;
      const k=e.subject+'|'+e.start+'|'+e.end;if(seen.has(k))return false;seen.add(k);return true});
    xRender();if(!xcur)this.grid();
    const i=xview.findIndex(r=>!r.sep);if(i>=0&&!xcur){xsel=i;xRender()}
  },
  rows(){
    const now=Date.now(),today=dayKey(now),tomorrow=dayKey(now+864e5),out=[];
    const timed=events.filter(e=>!e.allDay&&Date.parse(e.end)>now);
    const allDay=events.filter(e=>e.allDay&&Date.parse(e.end)>now&&Date.parse(e.start)<=+startOfDay(now)+864e5);
    const live=timed.filter(e=>Date.parse(e.start)<=now);
    const laterToday=timed.filter(e=>Date.parse(e.start)>now&&dayKey(e.start)===today);
    if(live.length)out.push({sep:'now'},...live);
    out.push({sep:'today · '+dayLabel(now)});
    if(laterToday.length)out.push(...laterToday);else if(!live.length)out.push({sep:'  nothing else today'});
    if(allDay.length)out.push({...allDay[0],allDayGroup:[...new Set(allDay.map(e=>e.subject))]});
    let day='';
    for(const e of timed.filter(e=>dayKey(e.start)!==today)){
      const k=dayKey(e.start);if(k!==day){out.push({sep:k===tomorrow?'tomorrow · '+dayLabel(e.start):dayLabel(e.start)});day=k}out.push(e)}
    return out.map(e=>e.sep?e:{...e,name:e.subject,search:e.subject+' '+e.organizer+' '+e.location});
  },
  row(e,i,sel){const now=Date.now(),live=!e.allDay&&Date.parse(e.start)<=now&&Date.parse(e.end)>now;
    const g=e.cancelled?'✕':live?'▶':e.response==='accepted'||e.isOrganizer?'●':e.response==='tentativelyAccepted'?'◐':e.response==='declined'?'✕':'?';
    const soon=!e.allDay&&dayKey(e.start)===dayKey(now)?until(e.start):'';
    if(e.allDayGroup)return `<div class="row ev allday${sel?' sel':''}" data-i="${i}"><div class="l1"><span class="g">◦</span><span class="t2">all day</span><span class="n">${esc(e.allDayGroup.join(' · '))}</span></div></div>`;
    const where=e.join?'teams':/zoom\.us/.test(e.location)?'zoom':/^https?:/.test(e.location)?'link':e.location;
    return `<div class="row ev${sel?' sel':''}${live?' unread':''}${mine(e)?'':' dead'}" data-i="${i}"><div class="l1"><span class="g">${g}</span><span class="t2">${hhmm(e.start)}–${hhmm(e.end)}</span><span class="n">${esc(e.subject)}</span><span class="t">${live?'until '+hhmm(e.end):soon||esc(where||'')}</span></div>${e.response==='notResponded'||e.response==='none'&&!e.isOrganizer?'<div class="p rsvpq">needs reply · y / t / x</div>':''}</div>`},
  grid(){
    xcur=null;
    const days=[...Array(7)].map((_,i)=>startOfDay(Date.now()+i*864e5));
    const H0=7,H1=21,PX=64; // hours shown, pixels per hour
    const timed=events.filter(e=>!e.allDay);
    // lay overlapping events side by side within a day
    // overlapping events form a cluster; each cluster splits its own width into lanes
    const col=d=>{const list=timed.filter(e=>dayKey(e.start)===d.toDateString()).sort((a,b)=>a.start.localeCompare(b.start)||b.end.localeCompare(a.end));
      let cluster=[],clusterEnd='',lanes=[];
      const close=()=>{for(const e of cluster)e._n=lanes.length;cluster=[];lanes=[]};
      for(const e of list){if(cluster.length&&e.start>=clusterEnd)close();
        let l=lanes.findIndex(end=>end<=e.start);if(l<0){l=lanes.length;lanes.push('')}lanes[l]=e.end;e._lane=l;
        cluster.push(e);if(e.end>clusterEnd||cluster.length===1)clusterEnd=e.end>clusterEnd?e.end:clusterEnd}
      close();
      return list.map(e=>{const s=new Date(e.start),en=new Date(e.end);
        const top=(s.getHours()+s.getMinutes()/60-H0)*PX+1,h=Math.max(22,((en-s)/36e5)*PX-3),w=100/e._n;
        const lines=Math.max(1,Math.floor((h-8)/16)), showTime=lines>=2;
        const where=e.join?'teams':/zoom\.us/.test(e.location)?'zoom':/^https?:/.test(e.location)?'':e.location;
        // clipped to fit; hovering expands the block over its neighbours to show everything
        return `<div class="blk${e.response==='tentativelyAccepted'||e.response==='notResponded'?' tent':''}" data-id="${esc(e.id)}" style="top:${top}px;min-height:${h}px;height:${h}px;left:calc(${e._lane*w}% + 1px);width:calc(${w}% - 3px);border-left-color:${nameColor(e.organizer)}">
          ${showTime?`<div class="bt">${hhmm(e.start)}–${hhmm(e.end)}</div>`:''}<div class="bs" style="-webkit-line-clamp:${showTime?lines-1:lines}">${esc(e.subject)}</div>
          <div class="bx">${showTime?'':`<div class="bt">${hhmm(e.start)}–${hhmm(e.end)}</div>`}${where?`<div class="bt">${esc(where)}</div>`:''}<div class="bt">${esc(e.organizer)}</div></div></div>`}).join('')};
    const allday=d=>{const t=[...new Set(events.filter(e=>e.allDay&&Date.parse(e.start)<=+d&&Date.parse(e.end)>+d).map(e=>e.subject))];
      return t.length?`<div class="ad" title="${esc(t.join('\n'))}">${esc(t.join(' · '))}</div>`:''};
    const n=new Date(),nowTop=(n.getHours()+n.getMinutes()/60-H0)*PX;
    $('#xhead').innerHTML=`<span>week</span><span class="k">${dayLabel(days[0])} – ${dayLabel(days[6])}</span>`;
    $('#xbody').innerHTML=`<div class="wk">
      <div class="wkh"><div></div>${days.map((d,i)=>`<div class="${i?'':'today'}">${i?d.toLocaleDateString('en-GB',{weekday:'short',day:'numeric'}):'today'}${allday(d)}</div>`).join('')}</div>
      <div class="wkb" style="height:${(H1-H0)*PX}px"><div class="hrs">${[...Array(H1-H0)].map((_,i)=>`<div style="top:${i*PX}px">${String(H0+i).padStart(2,'0')}</div>`).join('')}</div>
      ${days.map((d,i)=>`<div class="day${i?'':' today'}">${[...Array(H1-H0)].map(()=>`<div class="hl" style="height:${PX}px"></div>`).join('')}${col(d)}${i===0&&nowTop>0&&nowTop<(H1-H0)*PX?`<div class="nowl" style="top:${nowTop}px"></div>`:''}</div>`).join('')}</div></div>`;
    const b=$('#xbody');b.scrollTop=Math.max(0,nowTop-PX);
  },
  open(e){
    const resp={accepted:'accepted',tentativelyAccepted:'maybe',declined:'declined',none:'no response',notResponded:'no response',organizer:'organiser'};
    $('#xhead').innerHTML=`<span>${esc(e.subject)}</span><span class="k">esc / w back to week</span>`;
    $('#xbody').innerHTML=`<div class="cal">
      <div><span class="k">when</span> ${dayLabel(e.start)} · ${e.allDay?'all day':hhmm(e.start)+'–'+hhmm(e.end)} <span class="k">${e.allDay?'':until(e.start)}</span></div>
      ${e.location?`<div><span class="k">where</span> ${esc(e.location)}</div>`:''}
      ${e.join?`<div><span class="k">teams</span> <a href="${esc(e.join)}" target=_blank>join meeting</a></div>`:''}
      <div><span class="k">from</span> <span style="color:${nameColor(e.organizer)}">${esc(e.organizer)}</span></div>
      <div><span class="k">you</span> ${resp[e.isOrganizer?'organizer':e.response]||e.response}</div>
      ${!e.isOrganizer?`<div class="rsvp"><span class="k">rsvp</span><span class="btn" data-a="accept">✓ accept</span><span class="btn" data-a="tentativelyAccept">? maybe</span><span class="btn" data-a="decline">✕ decline</span></div>`:''}
      ${e.attendees.length?`<div class="att"><span class="k">who</span> ${e.attendees.map(a=>`<span class="r-${a.response}" style="color:${nameColor(a.name||a.email)}">${esc(a.name||a.email)}</span>`).join(', ')}</div>`:''}
      ${e.preview?`<pre class="pv">${esc(e.preview)}</pre>`:''}</div>`;
  },
  async act(a){const e=xcur;
    if(a==='reload')return this.load();
    if(a==='new')return this.compose();
    if(a==='grid')return this.grid();
    if(!e)return;
    if(a==='join'){if(e.join)window.open(e.join,'_blank');return}
    if(a==='web')return window.open(e.web,'_blank');
    const r=await api('/api/cal/respond',{id:e.id,action:a});if(r.error)return alertBar(r.error);
    flash({accept:'accepted',tentativelyAccept:'maybe',decline:'declined'}[a]);
    e.response={accept:'accepted',tentativelyAccept:'tentativelyAccepted',decline:'declined'}[a];this.open(e);this.load();
  },
  keys(e){if(e.key==='Escape'&&xcur){this.grid();xRender();return true}
    const m={y:'accept',t:'tentativelyAccept',x:'decline',J:'join',o:'web',c:'new',R:'reload',w:'grid'}[e.key];if(m){this.act(m);return true}},
  compose(){
    const d=new Date(Date.now()+36e5);d.setMinutes(0,0,0);
    const local=new Date(d-d.getTimezoneOffset()*6e4).toISOString().slice(0,16);
    $('#xhead').innerHTML='<span>new event</span>';
    $('#xbody').innerHTML=`<form class="cal form" id="cform">
      <label><span class="k">title</span><input name="subject" required></label>
      <label><span class="k">start</span><input name="start" type="datetime-local" value="${local}" required></label>
      <label><span class="k">minutes</span><input name="dur" type="number" value="30" min="5" step="5"></label>
      <label><span class="k">invite</span><input name="att" placeholder="emails, comma separated"></label>
      <label><span class="k">teams</span><input name="online" type="checkbox" checked></label>
      <div><span class="btn" id="csave">create ⌘↵</span> <span class="k">esc cancel</span></div></form>`;
    const f=$('#cform');f.subject.focus();
    const save=async()=>{const s=new Date(f.start.value);const r=await api('/api/cal/create',{subject:f.subject.value,start:s.toISOString().slice(0,19),end:new Date(+s+f.dur.value*6e4).toISOString().slice(0,19),attendees:f.att.value.split(',').map(x=>x.trim()).filter(Boolean),online:f.online.checked});
      if(r.error)return alertBar(r.error);flash('event created');this.load();$('#xbody').innerHTML=''};
    $('#csave').onclick=save;
    f.onkeydown=e=>{if((e.metaKey||e.ctrlKey)&&e.key==='Enter'){e.preventDefault();save()}if(e.key==='Escape'){$('#xbody').innerHTML='';document.activeElement.blur()}e.stopPropagation()};
  },
};
$('#xbody').addEventListener('click',e=>{if(mode!=='cal')return;
  const b=e.target.closest('[data-id]');if(b){const ev=events.find(x=>x.id===b.dataset.id);if(ev){xcur=ev;X.cal.open(ev);const i=xview.findIndex(r=>r.id===ev.id);if(i>=0){xsel=i;xRender()}}return}
  const a=e.target.closest('.rsvp [data-a]');if(a)X.cal.act(a.dataset.a)});
// keep the agenda's countdowns and the now-line fresh
setInterval(()=>{if(mode==='cal'){xRender();if(!xcur)X.cal.grid()}},60000);

// meeting reminders: 5 minutes before anything you haven't declined
const reminded=new Set();
setInterval(async()=>{
  if(!events.length){const r=await api('/api/cal/events');if(r.events)events=r.events}
  const now=Date.now();
  for(const e of events){const s=Date.parse(e.start);
    if(e.cancelled||e.allDay||e.response==='declined'||reminded.has(e.id))continue;
    if(s-now<=5*6e4&&s>now-6e4){reminded.add(e.id);
      if(canNotify()){const n=new Notification('◷ '+e.subject,{body:`${hhmm(e.start)} · ${e.join?'teams':e.location||''}`,tag:'cal-'+e.id,requireInteraction:true});n.onclick=()=>{window.focus();if(e.join)window.open(e.join,'_blank');n.close()}}}}
},30000);

// ================= FILES
let fhome=null,flist=null,fpath=[];
const icon=f=>f.folder?'▸':{docx:'w',doc:'w',xlsx:'x',xls:'x',csv:'x',pptx:'p',ppt:'p',pdf:'¶',png:'◩',jpg:'◩',jpeg:'◩',gif:'◩',md:'≡',txt:'≡',zip:'◫'}[f.ext]||'·';
const fsize=b=>b==null?'':b<1024?b+'b':b<1048576?(b/1024|0)+'k':(b/1048576).toFixed(1)+'m';
X.files={placeholder:'/ filter · enter searches everything',empty:'loading…',searchesServer:false,
  bar:'<span data-a="home"><b>h</b> home</span><span data-a="up"><b>⌫</b> up</span><span data-a="web"><b>o</b> open in browser</span>',
  activate(){if(!fhome)this.home();else xRender()},
  async home(){flist=null;fpath=[];const r=await api('/api/files/home');if(r.error)return;fhome=r;xRender();$('#xhead').innerHTML='<span>files</span><span class="k">recent · followed sites</span>';$('#xbody').innerHTML='<div class="empty">pick a site or file · enter on the filter searches all of SharePoint and OneDrive</div>'},
  rows(){if(flist)return[{sep:fpath.map(p=>p.name).join(' / ')||'results'},...flist.map(f=>({...f,search:f.name}))];
    if(!fhome)return[];
    return[{sep:'sites'},...fhome.sites.map(s=>({...s,site:s.id,isSite:true,search:s.name})),{sep:'recent'},...fhome.recent.map(f=>({...f,search:f.name}))]},
  row(f,i,sel){return `<div class="row${sel?' sel':''}" data-i="${i}"><div class="l1"><span class="g">${f.isSite?'⌂':icon(f)}</span><span class="n">${esc(f.name)}</span><span class="t">${f.modified?when(iso(f.modified)):''}</span></div>${f.by||f.summary?`<div class="p">${esc(f.summary||f.by)}${f.size&&!f.folder?' · '+fsize(f.size):''}</div>`:''}</div>`},
  async open(f){
    if(f.isSite){fpath=[{name:f.name,q:'site='+encodeURIComponent(f.id),url:f.url}];return this.list()}
    if(f.folder){fpath.push({name:f.name,q:`drive=${encodeURIComponent(f.drive)}&item=${encodeURIComponent(f.id)}`,url:f.url});return this.list()}
    window.open(f.url,'_blank');
  },
  async list(){const p=fpath[fpath.length-1];$('#xhead').innerHTML=`<span>${esc(fpath.map(x=>x.name).join(' / '))}</span>`;
    const r=await api('/api/files/list?'+p.q);if(r.error)return alertBar(r.error);
    flist=r.items.sort((a,b)=>b.folder-a.folder||a.name.localeCompare(b.name));xsel=1;xRender()},
  async search(q){if(!q)return this.home();fpath=[{name:'search: '+q}];const r=await api('/api/files/search?q='+encodeURIComponent(q));if(r.error)return alertBar(r.error);flist=r.items;xsel=1;xRender()},
  act(a){if(a==='home')return this.home();
    if(a==='up'){if(fpath.length>1){fpath.pop();return this.list()}return this.home()}
    if(a==='web'){const f=xview[xsel];const u=f?.url||fpath[fpath.length-1]?.url;if(u)window.open(u,'_blank')}},
  keys(e){const m={h:'home',Backspace:'up',o:'web'}[e.key];if(m){this.act(m);return true}},
};

// SSE fan-out from index.html
function m365Event(d){X.teams.event(d)}


// Teams can mark a chat read but has no reliable "unread again", so no undo there
readers.teams={noUndo:true,get:i=>xview[i],isUnread:r=>!!r.unread,render:()=>xRender(),
  async set(r,read){if(!read||r.kind==='ch')return;X.teams.markRead(r)}};
