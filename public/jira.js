// Jira tab, plugged into the shared list/main panes from m365.js.
// filter toggles: any ticked = show tickets matching at least one ticked reason
const JF=[['assigned','assigned to me',i=>i.assigneeMe],['mentioned','mentions me',i=>i.mentioned],['reported','reported by me',i=>i.reporterMe],['watching','watching',i=>i.watching],['unassigned','unassigned',i=>!i.assignee]];
let jfilter=(()=>{try{return JSON.parse(localStorage.jfilter||'[]')}catch{return[]}})();
const jshow=i=>!jfilter.length||JF.some(([k,,f])=>jfilter.includes(k)&&f(i));
const jvis=()=>jissues.filter(jshow);
function jfilterBar(){return `<div class="jf">${JF.map(([k,l])=>{const n=jissues.filter(JF.find(x=>x[0]===k)[2]).length;return `<label class="${jfilter.includes(k)?'on':''}"><input type="checkbox" data-jf="${k}" ${jfilter.includes(k)?'checked':''}> ${l} <span class="k">${n}</span></label>`}).join('')}${jfilter.length?'<span class="clr" data-jf-clear>show all</span>':''}</div>`}
let jissues=[],jsites=[],jcur=null,jread=(()=>{try{return JSON.parse(localStorage.jread||'{}')}catch{return{}}})();
const jkeep=()=>{try{localStorage.jread=JSON.stringify(jread)}catch{}};
const jid=i=>i.site+':'+i.key;
const jfresh=i=>jread[jid(i)]&&jread[jid(i)]!==i.updated;
// column for the board: waiting/review statuses get their own lane
const lane=i=>/wait|block|hold|review|qa|test|pending|escalat/i.test(i.status)?'waiting':i.cat==='indeterminate'?'doing':'todo';
const LANES=[['doing','in progress'],['waiting','waiting · review'],['todo','to do']];
const typeG=t=>/bug/i.test(t)?'!':/epic/i.test(t)?'◆':/story/i.test(t)?'◇':/sub/i.test(t)?'└':'·';

// Atlassian Document Format -> HTML, using the shared rich-text colours
function adf(n){
  if(!n)return'';
  if(Array.isArray(n))return n.map(adf).join('');
  const kids=()=>adf(n.content||[]);
  switch(n.type){
    case'doc':return kids();
    case'paragraph':return`<p>${kids()}</p>`;
    case'heading':return`<h3>${kids()}</h3>`;
    case'bulletList':return`<ul>${kids()}</ul>`;
    case'orderedList':return`<ol>${kids()}</ol>`;
    case'listItem':return`<li>${kids()}</li>`;
    case'taskList':return`<ul class="tasks">${kids()}</ul>`;
    case'taskItem':return`<li>${n.attrs?.state==='DONE'?'☑':'☐'} ${kids()}</li>`;
    case'blockquote':return`<blockquote>${kids()}</blockquote>`;
    case'codeBlock':return`<pre>${esc((n.content||[]).map(c=>c.text).join(''))}</pre>`;
    case'panel':return`<blockquote>${kids()}</blockquote>`;
    case'rule':return'<hr>';
    case'hardBreak':return'<br>';
    case'mention':return`<span class="mention">${esc(n.attrs?.text||'@?')}</span>`;
    case'emoji':return esc(n.attrs?.text||n.attrs?.shortName||'');
    case'inlineCard':case'blockCard':{const u=n.attrs?.url||'';return`<a href="${esc(u)}" target=_blank>${esc(u.replace(/^https?:\/\//,''))}</a>`}
    case'table':return`<table>${kids()}</table>`;
    case'tableRow':return`<tr>${kids()}</tr>`;
    case'tableHeader':return`<th>${kids()}</th>`;
    case'tableCell':return`<td>${kids()}</td>`;
    case'mediaSingle':case'mediaGroup':return'<span class="k">[attachment]</span>';
    case'text':{let t=esc(n.text||'');
      for(const m of n.marks||[]){
        if(m.type==='strong')t=`<b>${t}</b>`;else if(m.type==='em')t=`<i>${t}</i>`;else if(m.type==='code')t=`<code>${t}</code>`;
        else if(m.type==='strike')t=`<s>${t}</s>`;else if(m.type==='link')t=`<a href="${esc(m.attrs?.href||'')}" target=_blank>${t}</a>`}
      return t}
    default:return kids();
  }
}

X.jira={placeholder:'/ filter · enter runs JQL if it has = or ~',input:true,empty:'no open tickets',searchesServer:false,
  bar:'<span data-a="board"><b>b</b> board</span><span data-a="web"><b>o</b> open</span><span data-a="assign"><b>A</b> assign me</span><span data-a="comment"><b>c</b> comment</span><span data-a="reload"><b>R</b> refresh</span>',
  activate(){if(!jissues.length)this.load();else{xRender();if(!jcur)this.board()}},
  async load(jql){const r=await api('/api/jira/issues'+(jql?'?jql='+encodeURIComponent(jql):''));if(r.error)return alertBar(r.error);
    jissues=r.issues;jsites=r.sites;if(r.errors?.length)alertBar(r.errors.join(' · '));
    for(const i of jissues)if(!jread[jid(i)])jread[jid(i)]=i.updated;jkeep();
    xRender();if(!jcur)this.board();jiraCount()},
  search(q){if(/[=~]|\border by\b/i.test(q))return this.load(q);if(!q)return this.load()},
  rows(){const out=[];
    for(const[k,label]of LANES){const l=jvis().filter(i=>lane(i)===k).sort((a,b)=>b.updated.localeCompare(a.updated));
      if(l.length)out.push({sep:`${label} · ${l.length}`},...l.map(i=>({...i,id:jid(i),name:i.key,search:[i.key,i.summary,i.status,i.project,i.site,i.assignee].join(' ')})))}
    return out},
  row(i,n,sel){return `<div class="row jr${sel?' sel':''}${jfresh(i)?' unread':''}" data-i="${n}"><span class="rd" title="${jfresh(i)?'mark read (space)':'mark unread (space)'}">${jfresh(i)?'○':'●'}</span><div class="l1"><span class="g">${typeG(i.type)}</span><span class="jk" style="color:${nameColor(i.project)}">${esc(i.key)}</span><span class="n">${esc(i.summary)}</span><span class="t">${when(Date.parse(i.updated)/1000)}</span></div>
    <div class="p">${i.mentioned?'<span class="men">@you</span> ':''}${esc(i.status)} · ${i.assigneeMe?'you':esc(i.assignee||'unassigned')}${i.site!==jsites[0]?.id?` · <span style="color:${nameColor(i.site)}">${esc(i.site)}</span>`:''}${i.priority&&/high|highest|critical|blocker/i.test(i.priority)?` · <span class="hi-p">${esc(i.priority)}</span>`:''}</div></div>`},
  board(){jcur=null;
    $('#xhead').innerHTML=`<span>board</span><span class="k">${jvis().length}${jfilter.length?' of '+jissues.length:''} open · ${jsites.map(s=>s.id).join(' + ')}</span>`;
    $('#xtxt').placeholder='open a ticket to comment';
    $('#xbody').innerHTML=jfilterBar()+`<div class="kb">${LANES.map(([k,label])=>{const l=jvis().filter(i=>lane(i)===k).sort((a,b)=>b.updated.localeCompare(a.updated));
      return `<div class="kc"><div class="kh">${label} <span class="k">${l.length}</span></div>${l.map(i=>`<div class="card${jfresh(i)?' unread':''}" data-id="${esc(jid(i))}" style="border-left-color:${nameColor(i.project)}"><div class="ck"><span style="color:${nameColor(i.project)}">${esc(i.key)}</span><span class="k">${esc(i.status)}</span></div><div class="cs">${esc(i.summary)}</div><div class="k">${i.assigneeMe?'you':esc(i.assignee||'unassigned')} · ${when(Date.parse(i.updated)/1000)}</div></div>`).join('')}</div>`}).join('')}</div>`;
  },
  async open(i){jcur=i;jread[jid(i)]=i.updated;jkeep();jiraCount();
    $('#xhead').innerHTML=`<span style="color:${nameColor(i.project)}">${esc(i.key)}</span><span>${esc(i.summary)}</span>`;
    $('#xtxt').placeholder='comment on '+i.key+' · enter sends';
    $('#xbody').innerHTML='<div class="empty">loading…</div>';
    const d=await api(`/api/jira/issue?site=${i.site}&key=${i.key}`);if(d.error){$('#xbody').innerHTML=`<div class="empty">${esc(d.error)}</div>`;return}
    jcur={...i,...d};
    $('#xbody').innerHTML=`<div class="jd">
      <div class="meta"><span class="st st-${d.cat}">${esc(d.status)}</span> <span class="k">${esc(d.type)} · ${esc(d.priority||'')} · ${esc(d.projectName)} · ${esc(d.site)}</span></div>
      <div class="meta"><span class="k">assignee</span> ${d.assigneeMe?'you':esc(d.assignee||'unassigned')} <span class="k">· reporter</span> <span style="color:${nameColor(d.reporter)}">${esc(d.reporter||'')}</span>${d.due?` <span class="k">· due</span> ${esc(d.due)}`:''}</div>
      ${d.parent?`<div class="meta"><span class="k">parent</span> ${esc(d.parent.key)} ${esc(d.parent.summary||'')}</div>`:''}
      ${d.labels.length?`<div class="meta"><span class="k">labels</span> ${d.labels.map(l=>`<span style="color:${nameColor(l)}">${esc(l)}</span>`).join(' ')}</div>`:''}
      ${d.links.length?`<div class="meta"><span class="k">links</span> ${d.links.map(l=>`${esc(l.rel)} <b>${esc(l.key)}</b> <span class="k">${esc(l.status||'')}</span>`).join(' · ')}</div>`:''}
      <div class="tx">${d.transitions.map(t=>`<span class="btn st-${t.cat}" data-tr="${esc(t.id)}">→ ${esc(t.name)}</span>`).join('')}</div>
      <div class="x rich desc">${adf(d.description)||'<span class="k">no description</span>'}</div>
      <div class="day">── ${d.comments.length} comment${d.comments.length===1?'':'s'} ──</div>
      ${d.comments.map(c=>`<div class="jc"><div><span class="u" style="color:${nameColor(c.author)}">${esc(c.author)}</span> <span class="k">${when(Date.parse(c.created)/1000)}</span></div><div class="x rich">${adf(c.body)}</div></div>`).join('')}
    </div>`;
  },
  async send(text){if(!jcur)return;const r=await api('/api/jira/comment',{site:jcur.site,key:jcur.key,text});if(r.error)return alertBar(r.error);flash('commented');this.open(jcur)},
  async act(a){
    if(a==='board')return this.board();
    if(a==='reload')return this.load();
    if(!jcur)return;
    if(a==='web')return window.open(jcur.url,'_blank');
    if(a==='comment')return $('#xtxt').focus();
    if(a==='assign'){const r=await api('/api/jira/assign',{site:jcur.site,key:jcur.key});if(r.error)return alertBar(r.error);flash('assigned to you');this.open(jcur);this.load()}
  },
  keys(e){if(e.key==='Escape'&&jcur){this.board();xRender();return true}
    const m={b:'board',o:'web',A:'assign',c:'comment',R:'reload'}[e.key];if(m){this.act(m);return true}},
};
async function jiraTransition(id){const r=await api('/api/jira/transition',{site:jcur.site,key:jcur.key,transition:id});if(r.error)return alertBar(r.error);flash('moved');X.jira.open(jcur);X.jira.load()}
function jiraCount(){$('#tjira').textContent=jvis().filter(jfresh).length||''}
$('#xbody').addEventListener('click',e=>{if(mode!=='jira')return;
  const t=e.target.closest('[data-tr]');if(t)return jiraTransition(t.dataset.tr);
  const c=e.target.closest('.card[data-id]');if(c){const i=xview.findIndex(r=>r.id===c.dataset.id);if(i>=0)xOpen(i)}});
function jiraEvent(d){if(d.type!=='jira-poll')return;
  const prev=new Map(jissues.map(i=>[jid(i),i]));jissues=d.issues;
  for(const k of d.changed){const i=jissues.find(x=>jid(x)===k);if(!i)continue;
    if(mode==='jira'&&jcur&&jid(jcur)===k&&document.hasFocus()){jread[k]=i.updated;continue}
    if(canNotify()){const n=new Notification('◆ '+i.key+' updated',{body:i.summary+'\n'+i.status,tag:'jira-'+k});n.onclick=()=>{window.focus();setMode('jira');const x=xview.findIndex(r=>r.id===k);if(x>=0)xOpen(x);n.close()}}}
  for(const i of jissues)if(!jread[jid(i)])jread[jid(i)]=i.updated;jkeep();
  if(mode==='jira'){xRender();if(!jcur)X.jira.board()}jiraCount()}

readers.jira={get:i=>xview[i],isUnread:jfresh,render:()=>{xRender();jiraCount();if(!jcur)X.jira.board()},
  async set(i,read){const k=jid(i);if(read){i._prev=jread[k];jread[k]=i.updated}else jread[k]=i._prev&&i._prev!==i.updated?i._prev:'0';jkeep()}};

$('#xbody').addEventListener('change',e=>{const c=e.target.closest('[data-jf]');if(!c||mode!=='jira')return;
  jfilter=c.checked?[...jfilter,c.dataset.jf]:jfilter.filter(x=>x!==c.dataset.jf);try{localStorage.jfilter=JSON.stringify(jfilter)}catch{}
  xsel=0;xRender();X.jira.board();jiraCount()});
$('#xbody').addEventListener('click',e=>{if(mode==='jira'&&e.target.closest('[data-jf-clear]')){jfilter=[];try{localStorage.jfilter='[]'}catch{}xRender();X.jira.board();jiraCount()}});
