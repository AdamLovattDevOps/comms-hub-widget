// Outlook tab. Shares helpers ($, esc, api, when, flash, alertBar, canNotify) with index.html.
let mode='slack', mitems=[], mview=[], msel2=0, mconv=null, mmsgs=[], mfocus='list', mstate={}, msearch='';
let mb='me',mboxes=['me'],mfolder={id:'inbox',name:'Inbox'};
let draft=null; // { mode:'reply'|'replyAll'|'forward'|'new', id, to:[], files:[] }

const css=v=>getComputedStyle(document.documentElement).getPropertyValue(v).trim();

// ---- tabs
function setMode(m){
  mode=m;document.body.className=document.body.className.replace(/\bmode-\w+/g,'').trim()+' mode-'+m;
  document.body.classList.remove('open');
  if(X[m])xActivate(m);
  if(!location.hash.startsWith('#'+m))setHash([m]);
  $$('#tabs span').forEach(s=>s.classList.toggle('on',s.dataset.t===m));
  if(m==='mail'&&!mitems.length)mailLoad();
  try{localStorage.mode=m}catch{}
}
$('#tabs').onclick=e=>{const t=e.target.closest('[data-t]');if(t)setMode(t.dataset.t)};

// ---- state / sign-in
async function mailInit(){
  mstate=await api('/api/mail/state');
  if(mstate.boxes)mboxes=mstate.boxes;
  renderMailHead();renderBoxes();
  if(mstate.me)mailLoad();
}
function renderMailHead(){
  const signin=$('#msignin');
  if(!mstate.configured){signin.innerHTML='<div class="empty">mail not configured (MAIL_CLIENT_ID)</div>';return}
  if(mstate.me){signin.innerHTML='';return}
  signin.innerHTML=mstate.login
    ?`<div class="empty">go to <a href="${esc(mstate.login.url)}" target=_blank>${esc(mstate.login.url)}</a><br>enter code <b class="code">${esc(mstate.login.code)}</b><br><br>waiting…</div>`
    :`<div class="empty"><span class="btn" id="mlogin">sign in to outlook</span>${mstate.error?'<br><br>'+esc(mstate.error):''}</div>`;
  $('#mlogin')?.addEventListener('click',async()=>{const r=await api('/api/mail/login',{});if(r.login){mstate.login=r.login;renderMailHead();navigator.clipboard?.writeText(r.login.code).catch(()=>{});window.open(r.login.url,'_blank')}else alertBar(r.error||'sign-in failed')});
}

// ---- list
const mbq=()=>'mb='+encodeURIComponent(mb);
function renderBoxes(){
  $('#mbox').innerHTML=mboxes.map(b=>`<span data-b="${esc(b)}" class="${b===mb?'on':''}">${b==='me'?'me':esc(b.split('@')[0])}</span>`).join('')+`<span class="fld" data-f="1">▾ ${esc(mfolder.name)}</span>`;
}
$('#mbox').onclick=e=>{const b=e.target.closest('[data-b]');if(b)return switchBox(b.dataset.b);if(e.target.closest('[data-f]'))openFolders()};
function switchBox(b){mb=b;mfolder={id:'inbox',name:'Inbox'};mitems=[];mconv=null;msearch='';$('#mq').value='';renderBoxes();$('#mbody').innerHTML='';$('#mhead').innerHTML='';mailLoad()}
// folder picker
let folders=[],fsel=0,fview=[];
async function openFolders(){$('#fq').value='';fsel=0;$('#fov').classList.add('show');$('#fq').focus();
  $('#fres').innerHTML='<div class="r">loading…</div>';const r=await api('/api/mail/folders?'+mbq());folders=r.folders||[];renderFolders()}
function renderFolders(){const q=$('#fq').value.toLowerCase();fview=folders.filter(f=>f.name.toLowerCase().includes(q));fsel=Math.min(fsel,Math.max(0,fview.length-1));
  $('#fres').innerHTML=fview.map((f,i)=>`<div class="r${i===fsel?' sel':''}" data-i="${i}"><span class="g">${f.depth?'  └':''}</span>${esc(f.name)}<span class="cnt">${f.unread||''}</span></div>`).join('')}
function pickFolder(){const f=fview[fsel];if(!f)return;closeOv();mfolder={id:f.id,name:f.name};msearch='';mitems=[];renderBoxes();mailLoad()}
$('#fq').oninput=()=>{fsel=0;renderFolders()};
$('#fq').onkeydown=e=>{if(e.key==='Escape')closeOv();else if(e.key==='ArrowDown'){fsel=Math.min(fsel+1,fview.length-1);renderFolders()}else if(e.key==='ArrowUp'){fsel=Math.max(fsel-1,0);renderFolders()}else if(e.key==='Enter'){e.preventDefault();pickFolder()}else return;e.stopPropagation()};
$('#fres').onclick=e=>{const r=e.target.closest('.r[data-i]');if(r){fsel=+r.dataset.i;pickFolder()}};

async function mailLoad(){
  const r=await api(`/api/mail/list?${mbq()}&f=${encodeURIComponent(mfolder.id)}`+(msearch?'&q='+encodeURIComponent(msearch):''));
  if(r.error){if(r.error==='signed_out'){mstate.me=null;renderMailHead()}return}
  mitems=r.items;renderMailList();
}
function convs(){
  const by=new Map();
  for(const m of mitems){const c=by.get(m.conv);
    if(!c)by.set(m.conv,{...m,count:1,anyUnread:m.unread,ids:[m.id]});
    else{c.count++;c.ids.push(m.id);c.anyUnread||=m.unread;if(m.ts>c.ts)Object.assign(c,{...m,count:c.count,anyUnread:c.anyUnread,ids:c.ids})}}
  return[...by.values()].sort((a,b)=>b.ts.localeCompare(a.ts));
}
const arrivedMail=new Set();
const mwhen=iso=>when(Date.parse(iso)/1000);
function renderMailList(){
  const q=$('#mq').value.toLowerCase();
  mview=convs().filter(c=>!q||msearch||(c.subject+' '+c.from.name+' '+c.from.email).toLowerCase().includes(q));
  msel2=Math.max(0,Math.min(msel2,mview.length-1));
  $('#mrows').innerHTML=mview.map((c,i)=>`<div class="row${i===msel2?' sel':''}${mconv&&c.conv===mconv.conv?' open':''}${c.anyUnread?' unread':''}${arrivedMail.has(c.conv)?' arrived':''}" data-i="${i}"><span class="rd" title="${c.anyUnread?'mark read (space)':'mark unread (space)'}">${c.anyUnread?'○':'●'}</span>
    <div class="l1"><span class="g">${c.flagged?'⚑':c.att?'+':'›'}</span><span class="n" style="${c.anyUnread?'':'color:'+nameColor(c.from.email)}">${esc(c.from.name)}${c.count>1?` <i class="cnt">${c.count}</i>`:''}</span><span class="t">${mwhen(c.ts)}</span></div>
    <div class="p">${esc(c.subject)} <span class="pv">— ${esc(c.preview)}</span></div></div>`).join('')||(mstate.me?'<div class="empty">no mail</div>':'');
  const n=convs().filter(c=>c.anyUnread).length;
  $('#tmail').textContent=n||'';
  $('#mrows .row.sel')?.scrollIntoView({block:'nearest'});
}
$('#mrows').onclick=e=>{const r=e.target.closest('.row');if(r){msel2=+r.dataset.i;mailOpen(mview[msel2])}};
$('#mq').oninput=()=>{msel2=0;if(msearch&&!$('#mq').value){msearch='';mailLoad()}renderMailList()};
$('#mq').onkeydown=e=>{
  if(e.key==='Enter'){e.preventDefault();msearch=$('#mq').value.trim();msel2=0;mailLoad();$('#mq').blur()}
  if(e.key==='Escape'){$('#mq').blur()}
  e.stopPropagation();
};

// ---- reading
async function mailOpen(c){
  mconv=c;draft=null;renderCompose();document.body.classList.add('open');renderMailList();
  setHash(['mail',mb,c.conv]);
  $('#mhead').innerHTML=`<span>${esc(c.subject)}</span><span class="k">${c.count>1?c.count+' messages':''}</span>`;
  $('#mbody').innerHTML='<div class="empty">loading…</div>';
  const r=await api(`/api/mail/conv?${mbq()}&c=`+encodeURIComponent(c.conv));
  if(r.error){$('#mbody').innerHTML=`<div class="empty">${esc(r.error)}</div>`;return}
  mmsgs=r.msgs;renderConv();
  const unread=mmsgs.filter(m=>m.unread).map(m=>m.id);
  if(unread.length&&!holdRead){api('/api/mail/read',{mb,ids:unread});for(const m of mitems)if(unread.includes(m.id))m.unread=false;renderMailList()}
}
// full=true shows the quoted history too ('q' toggles, 'o' original view always shows it)
const quotedOn=()=>document.body.classList.contains('quoted')||document.body.classList.contains('orig');
function readerDoc(m){
  const u=!quotedOn()&&(m.uhtml||m.utext);
  let html=u?(m.uhtml||`<pre>${esc(m.utext)}</pre>`):(m.html||`<pre>${esc(m.text||'')}</pre>`);
  for(const a of m.atts||[])if(a.contentId)html=html.split('cid:'+a.contentId).join(`/mail/att?${mbq()}&m=${encodeURIComponent(m.id)}&a=${encodeURIComponent(a.id)}`);
  const bg=css('--bg'),fg=css('--fg'),hi=css('--hi'),acc=css('--acc'),dim=css('--dim'),faint=css('--faint');
  const style=document.body.classList.contains('orig')?'body{margin:0;padding:8px;background:#fff}'
    :`html,body{background:${bg}!important;color:${fg}!important;margin:0;padding:0}
      *{background-color:transparent!important;background-image:none!important;color:${fg}!important;border-color:${faint}!important;font-family:ui-monospace,"SF Mono",Menlo,monospace!important;font-size:14px!important;line-height:1.7!important}
      a,a *{color:${css('--c2')}!important}b,strong{color:${hi}!important}h1,h2,h3,h4{color:${css('--c0')}!important}i,em{color:${css('--c6')}!important}code,pre,tt{color:${css('--c1')}!important}
      td,th{border:1px solid ${faint}!important;padding:2px 6px}li::marker{color:${dim}}
      blockquote,.gmail_quote,#divRplyFwdMsg,#appendonsend~*,#appendonsend~* *{color:${dim}!important}blockquote{border-left:2px solid ${faint}!important;padding-left:10px!important;margin-left:0!important}
      img{max-width:100%!important;height:auto!important}table{max-width:100%!important;width:auto!important}
      pre{white-space:pre-wrap}`;
  return `<!doctype html><html><head><meta charset="utf-8"><base target="_blank"><style>${style}</style></head><body>${html}</body></html>`;
}
// absolute stamp so same-day messages are tellable apart: "Fri 30 Oct 15:01"
const mstamp=iso=>{const d=new Date(iso);return d.toLocaleDateString('en-GB',{weekday:'short',day:'numeric',month:'short',...(d.getFullYear()!==new Date().getFullYear()?{year:'numeric'}:{})})+' '+d.toTimeString().slice(0,5)};
const mday=iso=>new Date(iso).toDateString();
const mago=iso=>{const m=(Date.now()-Date.parse(iso))/6e4;return m<1?'just now':m<60?(m|0)+'m ago':m<1440?(m/60|0)+'h ago':(m/1440|0)+'d ago'};
// "me" = signed-in user, or the shared mailbox being read
const isMe=e=>{e=(e||'').toLowerCase();return e===(mstate.me?.email||'').toLowerCase()||(mb!=='me'&&e===mb.toLowerCase())};
const first=p=>isMe(p.email)?'you':esc((p.name||p.email||'?').replace(/^([^,]+),\s*(\S+).*/,'$2').split(/[\s@]/)[0]);
const toWho=m=>{const r=[...m.to,...m.cc];return r.length?r.map(first).filter((v,i,a)=>a.indexOf(v)===i).join(', '):'?'};
function renderConv(){
  const last=mmsgs.length-1,n=mmsgs.length;
  // short threads: everything open (bodies are only the new text now); long ones: last 4
  const auto=i=>n<=12||i>=n-4;
  const L=mmsgs[last],mine=isMe(L.from.email);
  const sum=`<div class="esum${mine?'':' you'}"><b>latest:</b> <span style="color:${nameColor(L.from.email)}">${first(L.from)}</span> → ${toWho(L)} · ${mstamp(L.ts)} · <b>${mago(L.ts)}</b> · ${mine?'waiting on them':'<b>their move was last — your turn</b>'}
    ${n>1?`<div class="k">oldest at top, newest at bottom · ${n} messages · q ${quotedOn()?'hides':'shows'} quoted history</div>`:''}</div>`;
  $('#mbody').innerHTML=sum+mmsgs.map((m,i)=>{
    const files=(m.atts||[]).filter(a=>!a.isInline);
    const open=m.expanded??auto(i);
    const day=i===0||mday(m.ts)!==mday(mmsgs[i-1].ts)?`<div class="eday">${esc(new Date(m.ts).toLocaleDateString('en-GB',{weekday:'long',day:'numeric',month:'long',year:'numeric'}))}</div>`:'';
    return `${day}<div class="em${open?' open':''}${i===last?' last':''}" data-i="${i}">
      <div class="eh"><span class="en">#${i+1}/${n}</span> <span class="w" title="${esc(mwhen(m.ts))}">${mstamp(m.ts)}</span> <span class="u" style="color:${nameColor(m.from.email)}">${first(m.from)}</span> <span class="w">→ ${toWho(m)}</span> <span class="w">· ${mago(m.ts)}</span>${i===last?' <span class="elat">latest</span>':''}
        ${open?`<div class="k">to ${esc(m.to.map(t=>t.name||t.email).join(', '))}${m.cc.length?' · cc '+esc(m.cc.map(t=>t.name||t.email).join(', ')):''}</div>`:`<div class="k">${esc(m.preview)}</div>`}</div>
      ${open?`<iframe sandbox="allow-same-origin allow-popups allow-popups-to-escape-sandbox" data-i="${i}"></iframe>`:''}
      ${open&&m.invite==='invite'?`<div class="rsvp"><span class="k">invite</span><span class="btn" data-rsvp="accept" data-i="${i}">✓ accept</span><span class="btn" data-rsvp="tentativelyAccept" data-i="${i}">? maybe</span><span class="btn" data-rsvp="decline" data-i="${i}">✕ decline</span></div>`:open&&m.invite?`<div class="rsvp"><span class="k">${esc(m.invite)}</span></div>`:''}
      ${open&&files.length?`<div class="fs">${files.map(a=>`<a class="f" href="/mail/att?${mbq()}&m=${encodeURIComponent(m.id)}&a=${encodeURIComponent(a.id)}" download="${esc(a.name)}" target=_blank>📎 ${esc(a.name)} <span class="k">${(a.size/1024|0)}k</span></a>`).join('')}</div>`:''}
    </div>`}).join('');
  $$('#mbody iframe').forEach(f=>{
    f.onload=()=>{try{f.style.height=f.contentDocument.documentElement.scrollHeight+'px'}catch{}};
    f.srcdoc=readerDoc(mmsgs[+f.dataset.i]);
  });
  $('#mbody .em.last')?.scrollIntoView({block:'start'});
}
$('#mbody').onclick=e=>{const b=e.target.closest('[data-rsvp]');if(b){rsvp(mmsgs[+b.dataset.i],b.dataset.rsvp);return}const h=e.target.closest('.em .eh');if(h&&!e.target.closest('a')){const m=mmsgs[+h.parentNode.dataset.i];m.expanded=!h.parentNode.classList.contains('open');renderConv()}};

async function rsvp(m,action){const r=await api('/api/mail/rsvp',{mb,id:m.id,action});if(r.error)return alertBar(r.error);
  m.invite={accept:'accepted',tentativelyAccept:'maybe',decline:'declined'}[action];renderConv();flash('rsvp: '+m.invite)}

// ---- actions
const cur2=()=>mmsgs[mmsgs.length-1];
async function mailAct(a){
  const c=mconv||mview[msel2];if(!c&&!['new','readall','folders'].includes(a))return;
  if(a==='archive'||a==='delete'){
    const r=await api('/api/mail/move',{mb,ids:c.ids,to:a==='archive'?'archive':'deleteditems'});
    if(r.error)return alertBar(r.error);
    mitems=mitems.filter(m=>m.conv!==c.conv);mconv=null;$('#mbody').innerHTML='';$('#mhead').innerHTML='';renderMailList();
    return flash(a==='archive'?'archived':'deleted');
  }
  if(a==='unread'){const on=!c.anyUnread;await api('/api/mail/read',{mb,ids:[c.id],unread:on});for(const m of mitems)if(m.id===c.id)m.unread=on;return renderMailList()}
  if(a==='flag'){const on=!c.flagged;await api('/api/mail/flag',{mb,id:c.id,on});for(const m of mitems)if(m.id===c.id)m.flagged=on;return renderMailList()}
  if(a==='folders')return openFolders();
  if(a==='readall'){flash('marking all read…');const r=await api('/api/mail/readall',{mb,folder:mfolder.id});if(r.error)return alertBar(r.error);
    for(const m of mitems)m.unread=false;renderMailList();return flash(`marked ${r.n} read`)}
  if(a==='orig'){document.body.classList.toggle('orig');return renderConv()}
  // compose modes
  const m=cur2();
  draft={mode:a,id:m?.id,to:[],cc:[],files:[]};
  if(a==='new'){mconv=null;document.body.classList.add('open');$('#mhead').innerHTML='<span>new message</span>';$('#mbody').innerHTML=''}
  renderCompose();
  (a==='new'||a==='forward'?$('#mto'):$('#mtxt')).focus();
}
function renderCompose(){
  $('#mcomp').classList.toggle('show',!!draft);
  if(!draft)return;
  const label={reply:'reply',replyAll:'reply all',forward:'forward',new:'new'}[draft.mode];
  const m=cur2();
  const auto=draft.mode==='reply'?m?.from.name:draft.mode==='replyAll'?'everyone on the thread':'';
  $('#mlab').textContent=label+(auto?' → '+auto:'');
  $('#mtorow').style.display=draft.mode==='new'||draft.mode==='forward'?'flex':'none';
  $('#msubj').style.display=draft.mode==='new'?'block':'none';
  $('#mchips').innerHTML=draft.to.map((t,i)=>`<span class="chip" data-i="${i}">${esc(t.name||t.email)}</span>`).join(' ');
  $('#mfiles').innerHTML=draft.files.map((f,i)=>`<span class="f">📎 ${esc(f.name)} <b data-i="${i}">✕</b></span>`).join(' ');
}
async function mailSend(){
  const text=$('#mtxt').value;
  if(!draft)return;
  const pendingTo=$('#mto').value.trim();
  if(pendingTo.includes('@'))draft.to.push({email:pendingTo});
  if((draft.mode==='new'||draft.mode==='forward')&&!draft.to.length)return alertBar('add a recipient');
  flash('sending…');
  const files=await Promise.all(draft.files.map(f=>new Promise(ok=>{const r=new FileReader();r.onload=()=>ok({name:f.name,type:f.type,data:r.result.split(',')[1]});r.readAsDataURL(f)})));
  const r=await api('/api/mail/send',{mb,mode:draft.mode,id:draft.id,to:draft.to.map(t=>t.email),subject:$('#msubj').value,text,files});
  if(r.error)return alertBar(r.error);
  draft=null;$('#mtxt').value='';$('#msubj').value='';$('#mto').value='';renderCompose();flash('sent');
  if(mconv)setTimeout(()=>mailOpen(mconv),1500);
}
// recipients: people search
let pres=[],psel=0,ptimer;
$('#mto').oninput=()=>{clearTimeout(ptimer);const q=$('#mto').value.trim();if(q.length<2){pres=[];return renderPeople()}
  ptimer=setTimeout(async()=>{const r=await api('/api/mail/people?q='+encodeURIComponent(q));pres=r.people||[];psel=0;renderPeople()},200)};
function renderPeople(){$('#mac').classList.toggle('show',pres.length>0);$('#mac').innerHTML=pres.map((p,i)=>`<div class="${i===psel?'sel':''}" data-i="${i}">${esc(p.name)} <span class="k">${esc(p.email)}</span></div>`).join('')}
function pickPerson(p){if(!p)return;draft.to.push(p);$('#mto').value='';pres=[];renderPeople();renderCompose()}
$('#mac').onmousedown=e=>{const d=e.target.closest('div[data-i]');if(d){e.preventDefault();pickPerson(pres[+d.dataset.i])}};
$('#mto').onkeydown=e=>{
  if(pres.length&&(e.key==='Enter'||e.key==='Tab')){e.preventDefault();return pickPerson(pres[psel])}
  if(e.key==='Enter'&&$('#mto').value.includes('@')){e.preventDefault();return pickPerson({email:$('#mto').value.trim()})}
  if(e.key==='ArrowDown'&&pres.length){e.preventDefault();psel=(psel+1)%pres.length;return renderPeople()}
  if(e.key==='ArrowUp'&&pres.length){e.preventDefault();psel=(psel-1+pres.length)%pres.length;return renderPeople()}
  if(e.key==='Backspace'&&!$('#mto').value&&draft.to.length){draft.to.pop();renderCompose()}
  if(e.key==='Escape'){e.target.blur()}
  e.stopPropagation();
};
// Enter arms send; a second Enter confirms, any other key cancels.
let sendArmed=false;
const SEND_LABEL='↵ send · ⇧↵ new line';
function armSend(on){sendArmed=on;$('#msend').textContent=on?'send this? ↵ yes · esc no':SEND_LABEL;$('#msend').classList.toggle('armed',on)}
$('#mtxt').onkeydown=e=>{
  if(sendArmed){
    if(e.key==='Enter'&&!e.shiftKey){e.preventDefault();armSend(false);e.stopPropagation();return mailSend()}
    if(e.key==='Escape'){e.preventDefault();armSend(false);e.stopPropagation();return}
    if(!['Shift','Meta','Control','Alt'].includes(e.key))armSend(false);
  }
  if(e.key==='Enter'&&!e.shiftKey&&!e.isComposing){e.preventDefault();e.stopPropagation();return armSend(true)}
  if(e.key==='Escape'){if(!$('#mtxt').value){draft=null;renderCompose()}e.target.blur()}
  e.stopPropagation();
};
$('#msubj').onkeydown=e=>{if(e.key==='Enter'){e.preventDefault();$('#mtxt').focus()}if(e.key==='Escape')e.target.blur();e.stopPropagation()};
$('#mtxt').onpaste=e=>{const fs=[...(e.clipboardData?.files||[])];if(fs.length&&draft){e.preventDefault();draft.files.push(...fs);renderCompose()}};
$('#mattach').onclick=()=>$('#mfpick').click();
$('#mfpick').onchange=e=>{if(draft){draft.files.push(...e.target.files);renderCompose()}e.target.value=''};
$('#mfiles').onclick=e=>{const b=e.target.closest('b');if(b){draft.files.splice(+b.dataset.i,1);renderCompose()}};
$('#msend').onclick=mailSend;
$('#mbar').onclick=e=>{const b=e.target.closest('[data-a]');if(b)mailAct(b.dataset.a)};

// ---- keys (called from index.html when the mail tab is active)
function mailKey(e){
  const k=e.key;
  if(k==='j'||k==='ArrowDown'){msel2=Math.min(msel2+1,mview.length-1);renderMailList()}
  else if(k==='k'||k==='ArrowUp'){msel2=Math.max(msel2-1,0);renderMailList()}
  else if(k==='g'){msel2=0;renderMailList()}
  else if(k==='G'){msel2=mview.length-1;renderMailList()}
  else if(k==='Enter'&&mview[msel2])mailOpen(mview[msel2]);
  else if(k==='r')mailAct('reply');
  else if(k==='a')mailAct('replyAll');
  else if(k==='f')mailAct('forward');
  else if(k==='c'||k==='n')mailAct('new');
  else if(k==='e')mailAct('archive');
  else if(k==='#'||k==='Delete')mailAct('delete');
  else if(k==='u')mailAct('unread');
  else if(k==='s')mailAct('flag');
  else if(k==='o')mailAct('orig');
  else if(k==='q'&&mmsgs.length){document.body.classList.toggle('quoted');renderConv()}
  else if(k==='R')mailLoad();
  else if(k==='M')mailAct('readall');
  else if(k==='F')mailAct('folders');
  else if(k==='m'){const i=mboxes.indexOf(mb);switchBox(mboxes[(i+1)%mboxes.length])}
  else if(k==='y'&&cur2()?.invite==='invite')rsvp(cur2(),'accept');
  else if(k==='/')$('#mq').focus();
  else if(k==='Escape'){if(draft){draft=null;renderCompose()}else document.body.classList.remove('open')}
  else return false;
  e.preventDefault();return true;
}

// ---- live (SSE events forwarded from index.html)
function mailEvent(d){
  if(d.type==='mail-state'){if(d.boxes){mboxes=d.boxes;renderBoxes()}mstate.me=d.me;mstate.login=null;mstate.error=d.error;renderMailHead();if(d.me)mailLoad();return}
  if(d.type==='mail-poll'){
    const here=d.mb===mb&&mfolder.id==='inbox'&&!msearch;
    if(here){
    const known=new Map(mitems.map(m=>[m.id,m]));
    for(const m of d.items)known.set(m.id,m);
    for(const id of d.fresh){const m=d.items.find(x=>x.id===id);if(m){arrivedMail.add(m.conv);setTimeout(()=>arrivedMail.delete(m.conv),1500)}}
    mitems=[...known.values()];renderMailList();}
    if(canNotify())for(const id of d.fresh){const m=d.items.find(x=>x.id===id);if(!m||!m.unread)continue;
      const n=new Notification('✉ '+(d.mb!=='me'?'['+d.mb.split('@')[0]+'] ':'')+m.from.name,{body:m.subject+'\n'+m.preview,tag:'mail-'+m.conv,meta:{who:m.from.name,where:'Email'+(d.mb!=='me'?' ('+d.mb.split('@')[0]+'@)':'')+' · '+(m.subject||'(no subject)')}});
      n.onclick=()=>{window.focus();setMode('mail');if(d.mb!==mb)switchBox(d.mb);const c=convs().find(c=>c.conv===m.conv);if(c)mailOpen(c);n.close()}}
  }
}

mailInit();

readers.mail={get:i=>mview[i],isUnread:c=>c.anyUnread,render:()=>renderMailList(),
  async set(c,read){const ids=read?mitems.filter(m=>m.conv===c.conv&&m.unread).map(m=>m.id):[c.id];
    for(const m of mitems)if(ids.includes(m.id))m.unread=!read;
    const r=await api('/api/mail/read',{mb,ids,unread:!read});if(r.error)alertBar(r.error)}};

$('#mtxt').addEventListener('blur',()=>sendArmed&&armSend(false));
