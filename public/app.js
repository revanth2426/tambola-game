'use strict';
const $=s=>document.querySelector(s);
const esc=s=>String(s??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const socket=io();
let session=null;      // {code,role,token,playerId}
let state=null;
let joinUrl='';
let audioOn=false, muted=false, volume=0.9, lang='en-IN', audioCtx=null, musicNodes=null;
let speechUnlocked=false;
const speechQueue=[]; let speaking=false;

try{ session=JSON.parse(localStorage.getItem('tambola-session')||'null'); }catch(e){ session=null; }
function saveSession(){ if(session) localStorage.setItem('tambola-session',JSON.stringify(session));
  else localStorage.removeItem('tambola-session'); }

/* ---------- Host login (players need no login) ---------- */
let hostAuthToken=null;
try{ hostAuthToken=localStorage.getItem('tambola-host-auth')||null; }catch(e){}
function setHostAuth(tok){
  hostAuthToken=tok||null;
  try{ if(tok) localStorage.setItem('tambola-host-auth',tok);
       else localStorage.removeItem('tambola-host-auth'); }catch(e){}
  renderHostAuth();
}
function renderHostAuth(){
  const loggedIn=!!hostAuthToken;
  const loginForm=$('#hostLoginForm'), createForm=$('#createForm'), line=$('#hostLoggedIn');
  if(loginForm) loginForm.classList.toggle('hidden',loggedIn);
  if(createForm) createForm.classList.toggle('hidden',!loggedIn);
  if(line) line.classList.toggle('hidden',!loggedIn);
}
async function verifyHostAuth(){
  if(!hostAuthToken){ renderHostAuth(); return; }
  try{
    const r=await fetch('/api/host/verify',{method:'POST',
      headers:{'Content-Type':'application/json'},
      body:JSON.stringify({hostAuthToken})});
    if(!r.ok) setHostAuth(null); else renderHostAuth();
  }catch(e){ renderHostAuth(); } // offline: keep token, server still enforces
}

function toast(msg,ms=3600){ const t=$('#toast'); t.textContent=msg; t.classList.remove('hidden');
  clearTimeout(t._h); t._h=setTimeout(()=>t.classList.add('hidden'),ms); }

/* ---------- In-page confirmation (no native dialogs) ---------- */
let confirmResolve=null;
function confirmDialog(title,message,confirmLabel='Confirm',danger=false){
  if(confirmResolve) return Promise.resolve(false); // one dialog at a time
  const overlay=$('#confirmOverlay'), ok=$('#confirmOk'), cancel=$('#confirmCancel');
  $('#confirmTitle').textContent=title;
  $('#confirmMessage').textContent=message;
  ok.textContent=confirmLabel;
  ok.className='btn '+(danger?'btn-red':'btn-primary');
  overlay.classList.remove('hidden');
  const previouslyFocused=document.activeElement;
  return new Promise(resolve=>{
    confirmResolve=resolve;
    const done=value=>{
      overlay.classList.add('hidden');
      ok.removeEventListener('click',onOk);
      cancel.removeEventListener('click',onCancel);
      overlay.removeEventListener('click',onBackdrop);
      document.removeEventListener('keydown',onKey,true);
      confirmResolve=null;
      if(previouslyFocused&&previouslyFocused.focus) previouslyFocused.focus();
      resolve(value);
    };
    const onOk=()=>done(true);
    const onCancel=()=>done(false);
    const onBackdrop=e=>{ if(e.target===overlay) done(false); };
    const onKey=e=>{
      if(e.key==='Escape'){ e.preventDefault(); done(false); }
      else if(e.key==='Tab'){ // keep focus inside the dialog
        e.preventDefault();
        (document.activeElement===ok?cancel:ok).focus();
      }
    };
    ok.addEventListener('click',onOk);
    cancel.addEventListener('click',onCancel);
    overlay.addEventListener('click',onBackdrop);
    document.addEventListener('keydown',onKey,true);
    (danger?cancel:ok).focus(); // destructive actions default to Cancel
  });
}

/* ---------- Screen wake lock + vibration (best-effort) ---------- */
let wakeLock=null, wakeLockPending=false, wakeLockWanted=false;
async function acquireWakeLock(){
  if(wakeLock||wakeLockPending||document.hidden) return;
  if(!('wakeLock' in navigator)) return;
  wakeLockPending=true;
  try{
    wakeLock=await navigator.wakeLock.request('screen');
    wakeLock.addEventListener('release',()=>{ wakeLock=null; });
  }catch(e){ wakeLock=null; /* unsupported / not allowed — game still works */ }
  wakeLockPending=false;
}
async function releaseWakeLock(){
  const lock=wakeLock; wakeLock=null;
  try{ if(lock) await lock.release(); }catch(e){ /* already released */ }
}
function syncWakeLock(){
  wakeLockWanted=!!(state&&(state.status==='playing'||state.status==='paused'));
  if(wakeLockWanted) acquireWakeLock(); else releaseWakeLock();
}
document.addEventListener('visibilitychange',()=>{
  if(document.visibilityState==='visible'&&wakeLockWanted) acquireWakeLock();
});
function buzz(pattern){
  try{ if(navigator.vibrate) navigator.vibrate(pattern); }catch(e){ /* no-op */ }
}

/* ---------- Audio ---------- */
function pickVoice(){
  if(!('speechSynthesis' in window)) return null;
  const voices=speechSynthesis.getVoices();
  return voices.find(x=>x.lang===lang)
    || voices.find(x=>x.lang&&x.lang.startsWith(lang.slice(0,2)))
    || voices.find(x=>x.default) || voices[0] || null;
}
if('speechSynthesis' in window){
  speechSynthesis.getVoices(); // preload voice list (async on some browsers)
  speechSynthesis.addEventListener?.('voiceschanged',()=>speechSynthesis.getVoices());
}
/* iOS/Safari only allows speechSynthesis later if an utterance was spoken
   during a user tap. Joining/creating/enabling sound are taps, so speak a
   short confirmation then to unlock announcements for the whole game. */
function unlockSpeech(){
  if(!('speechSynthesis' in window)||muted) return;
  try{
    speechSynthesis.resume();
    if(speechUnlocked) return;
    speechUnlocked=true;
    const u=new SpeechSynthesisUtterance('Sound on.');
    u.lang=lang; u.rate=1; u.volume=volume;
    const v=pickVoice(); if(v) u.voice=v;
    speechSynthesis.speak(u);
  }catch(e){ /* voice is best-effort; visual calling still works */ }
}
function ensureAudio(){
  if(!audioCtx) audioCtx=new (window.AudioContext||window.webkitAudioContext)();
  if(audioCtx.state==='suspended') audioCtx.resume();
  audioOn=true; $('#audioBtn').textContent=muted?'Unmute':'Mute';
  unlockSpeech();
}
$('#audioBtn').addEventListener('click',()=>{
  if(!audioOn){ ensureAudio(); beep(660,.12); toast('Sound enabled. Number announcements will play on this device.'); }
  else { muted=!muted; $('#audioBtn').textContent=muted?'Unmute':'Mute';
    if(muted && 'speechSynthesis' in window) speechSynthesis.cancel();
    if(!muted){ speechUnlocked=false; unlockSpeech(); } }
});
function testVoice(){
  muted=false; ensureAudio();
  if(!('speechSynthesis' in window)) return toast('This browser has no built-in voice. Try Chrome or Safari.');
  speechSynthesis.cancel(); speechQueue.length=0; speaking=false;
  const u=new SpeechSynthesisUtterance('Number 66. Clickety Click.');
  u.lang=lang; u.rate=.92; u.volume=volume;
  const v=pickVoice(); if(v) u.voice=v;
  u.onerror=()=>toast('Voice was blocked. Check silent switch and volume, then tap Test voice again.',5200);
  speechSynthesis.resume(); speechSynthesis.speak(u);
}
function beep(freq,dur=.15,delay=0,type='sine'){
  if(!audioOn||muted||!audioCtx) return;
  if(state&&state.settings&&state.settings.soundEnabled===false) return;
  const t=audioCtx.currentTime+delay, o=audioCtx.createOscillator(), g=audioCtx.createGain();
  o.type=type; o.frequency.value=freq;
  g.gain.setValueAtTime(volume*.22,t); g.gain.exponentialRampToValueAtTime(.001,t+dur);
  o.connect(g).connect(audioCtx.destination); o.start(t); o.stop(t+dur+.02);
}
function winnerSound(){ [523,659,784,1047].forEach((f,i)=>beep(f,.28,i*.14,'triangle')); }
function joinSound(){ beep(880,.12); beep(1175,.16,.11); }
function speakNumber(number,nickname){
  if(!audioOn||muted) return;
  if(state&&state.settings&&state.settings.voiceEnabled===false) return;
  if(!('speechSynthesis' in window)) return;
  speechQueue.push({number,nickname});
  if(speechQueue.length>3) speechQueue.splice(0,speechQueue.length-2); // never lag far behind live play
  pumpSpeech();
}
function pumpSpeech(){
  if(speaking||!speechQueue.length) return;
  const {number,nickname}=speechQueue.shift(); speaking=true;
  const u=new SpeechSynthesisUtterance(
    lang.startsWith('en')?`Number ${number}. ${nickname}.`:`${number}. ${nickname}.`);
  u.lang=lang; u.rate=.92; u.volume=volume;
  const v=pickVoice(); if(v) u.voice=v;
  const safety=setTimeout(()=>{ if(speaking){ speaking=false; pumpSpeech(); } },8000);
  u.onend=()=>{ clearTimeout(safety); speaking=false; pumpSpeech(); };
  u.onerror=e=>{ clearTimeout(safety); speaking=false;
    if(e&&(e.error==='not-allowed'||e.error==='audio-busy'))
      toast('Voice announcement was blocked. Tap Enable sound, then Test voice.',5200);
    pumpSpeech(); };
  speechSynthesis.resume(); // iOS can leave synthesis paused after backgrounding
  speechSynthesis.speak(u);
}
function toggleMusic(on){
  if(on){ ensureAudio();
    const g=audioCtx.createGain(); g.gain.value=volume*.045; g.connect(audioCtx.destination);
    const notes=[261.6,329.6,392,523.3]; let i=0;
    const timer=setInterval(()=>{ if(muted) return;
      const o=audioCtx.createOscillator(), og=audioCtx.createGain();
      o.type='triangle'; o.frequency.value=notes[i++%notes.length];
      og.gain.setValueAtTime(1,audioCtx.currentTime);
      og.gain.exponentialRampToValueAtTime(.001,audioCtx.currentTime+1.6);
      o.connect(og).connect(g); o.start(); o.stop(audioCtx.currentTime+1.7);
    },1700);
    musicNodes={g,timer};
  } else if(musicNodes){ clearInterval(musicNodes.timer); musicNodes.g.disconnect(); musicNodes=null; }
}
function confetti(){
  const c=$('#confetti'), ctx=c.getContext('2d');
  c.width=innerWidth; c.height=innerHeight;
  const parts=Array.from({length:170},()=>({x:Math.random()*c.width,y:-20-Math.random()*c.height*.4,
    w:6+Math.random()*7,h:9+Math.random()*9,vy:2.4+Math.random()*3.4,vx:-1.6+Math.random()*3.2,
    r:Math.random()*Math.PI,vr:-.12+Math.random()*.24,
    col:['#7c3aed','#2563eb','#22d3ee','#22c55e','#f59e0b','#f472b6'][Math.floor(Math.random()*6)]}));
  const start=performance.now();
  (function frame(t){
    ctx.clearRect(0,0,c.width,c.height);
    for(const p of parts){ p.y+=p.vy; p.x+=p.vx; p.r+=p.vr;
      ctx.save(); ctx.translate(p.x,p.y); ctx.rotate(p.r); ctx.fillStyle=p.col;
      ctx.fillRect(-p.w/2,-p.h/2,p.w,p.h); ctx.restore(); }
    if(t-start<3600) requestAnimationFrame(frame); else ctx.clearRect(0,0,c.width,c.height);
  })(start);
}

/* ---------- Socket lifecycle ---------- */
socket.on('connect',()=>{
  $('#connStatus').textContent='Connected'; $('#connStatus').className='pill';
  const params=new URLSearchParams(location.search);
  if(params.get('display') && !session){
    session={code:params.get('display').toUpperCase(),role:'display'};
  }
  if(session&&session.code){
    socket.emit('session:resume',session,res=>{
      if(res&&res.ok){ state=res.state; showGame(); }
      else if(session.role!=='display'){ toast('Previous session could not be restored. Join again to continue.'); }
    });
  }
});
socket.on('disconnect',()=>{ $('#connStatus').textContent='Reconnecting…';
  $('#connStatus').className='pill pill-bad'; });
socket.on('state',s=>{ state=s; showGame(); });
socket.on('numberCalled',({number,nickname})=>{
  beep(740,.14); speakNumber(number,nickname);
  if(state&&(state.role==='player'||state.role==='display')) buzz(60);
});
socket.on('notice',n=>{
  if(n.type==='join') joinSound();
  if(n.type==='announcement'||n.type==='undo'||n.type==='ended') toast(n.message,5200);
  else if(n.type==='claim') toast(n.message);
});
socket.on('winner',w=>{
  winnerSound(); confetti(); buzz([120,60,120,60,240]);
  const b=$('#winnerBanner');
  b.innerHTML=`Winner — ${esc(w.playerName)}<br><small>${esc(w.patternName)} · Ticket ${esc(w.ticketId)}${w.prize?` · ${esc(w.prize)}`:''}</small>`;
  b.classList.remove('hidden'); setTimeout(()=>b.classList.add('hidden'),6500);
});
$('#leaveBtn').addEventListener('click',async()=>{
  if(session&&session.role==='host'){
    const ok=await confirmDialog('Leave host view?',
      'The game stays saved, but leaving clears the host session on this device — you may not be able to return as host.',
      'Leave game',true);
    if(!ok) return;
  }else if(session&&session.role==='player'){
    const ok=await confirmDialog('Leave this game?',
      'Your ticket session on this device will be cleared. To play again you would need to rejoin and be approved by the host.',
      'Leave game',true);
    if(!ok) return;
  }
  session=null; state=null; saveSession(); syncWakeLock();
  document.title='Tambola — Real-Time Multiplayer Housie';
  $('#gameView').classList.add('hidden'); $('#homeView').classList.remove('hidden');
  $('#leaveBtn').classList.add('hidden'); history.replaceState({},'',location.pathname);
});

/* ---------- Home: patterns + custom builder ---------- */
const DEFAULT_ON=['early5','topLine','middleLine','bottomLine','fourCorners','fullHouse'];
async function loadPatterns(){
  const patterns=await (await fetch('/api/patterns')).json();
  $('#patternPicker').innerHTML=patterns.map(p=>`
    <div class="pattern-row">
      <input type="checkbox" data-pattern="${p.id}" ${DEFAULT_ON.includes(p.id)?'checked':''} aria-label="Enable ${esc(p.name)}">
      <span><span class="pname">${esc(p.name)}</span><span class="pdesc">${esc(p.description)}</span></span>
      <input type="text" data-prize="${p.id}" placeholder="Prize (optional)" maxlength="60">
      <input class="winners" type="number" data-winners="${p.id}" min="1" max="10" value="1" title="Winners allowed">
    </div>`).join('');
}
loadPatterns().catch(()=>toast('Could not load pattern list'));
const customCells=new Set();
$('#customGrid').innerHTML=Array.from({length:27},(_,i)=>{
  const r=Math.floor(i/9),c=i%9;
  return `<button type="button" data-cell="${r},${c}" aria-label="Row ${r+1} column ${c+1}">·</button>`;
}).join('');
$('#customGrid').addEventListener('click',e=>{
  const b=e.target.closest('[data-cell]'); if(!b) return;
  const k=b.dataset.cell;
  if(customCells.has(k)){ customCells.delete(k); b.classList.remove('on'); b.textContent='·'; }
  else { customCells.add(k); b.classList.add('on'); b.textContent='★'; }
});

const params=new URLSearchParams(location.search);
if(params.get('join')) $('#joinCode').value=params.get('join').toUpperCase();

$('#hostLoginForm').addEventListener('submit',async e=>{
  e.preventDefault();
  const f=new FormData(e.target);
  const errEl=$('#hostLoginError');
  try{
    const r=await fetch('/api/host/login',{method:'POST',
      headers:{'Content-Type':'application/json'},
      body:JSON.stringify({username:f.get('username'),password:f.get('password')})});
    const d=await r.json().catch(()=>({}));
    if(!r.ok||!d.hostAuthToken){
      const msg=d.error||'Invalid host username or password';
      if(errEl){ errEl.textContent=msg; errEl.classList.remove('hidden'); }
      return toast(msg);
    }
    if(errEl) errEl.classList.add('hidden');
    e.target.reset();
    setHostAuth(d.hostAuthToken);
    toast('Logged in as host');
  }catch(err){ toast('Could not reach the server. Try again.'); }
});
$('#hostLogoutBtn').addEventListener('click',async()=>{
  const tok=hostAuthToken;
  setHostAuth(null);
  toast('Logged out');
  try{ await fetch('/api/host/logout',{method:'POST',
    headers:{'Content-Type':'application/json'},
    body:JSON.stringify({hostAuthToken:tok})}); }catch(e){}
});
verifyHostAuth();

$('#createForm').addEventListener('submit',e=>{
  e.preventDefault(); ensureAudio();
  const f=new FormData(e.target);
  const patterns=[...document.querySelectorAll('[data-pattern]:checked')].map(cb=>({
    id:cb.dataset.pattern,
    prize:document.querySelector(`[data-prize="${cb.dataset.pattern}"]`).value,
    winnersAllowed:document.querySelector(`[data-winners="${cb.dataset.pattern}"]`).value,
  }));
  if($('#customEnabled').checked){
    if(customCells.size<3) return toast('Select at least 3 cells for the custom pattern.');
    patterns.push({id:'custom',name:$('#customName').value||'Custom Pattern',
      prize:$('#customPrize').value,winnersAllowed:1,
      cells:[...customCells].map(k=>k.split(',').map(Number))});
  }
  if(!patterns.length) return toast('Select at least one winning pattern.');
  if(!hostAuthToken){ renderHostAuth(); return toast('Host login required'); }
  socket.emit('game:create',{
    hostAuthToken,
    name:f.get('name'),maxPlayers:f.get('maxPlayers'),ticketsPerPlayer:f.get('ticketsPerPlayer'),
    callingMode:f.get('callingMode'),autoIntervalSec:f.get('autoIntervalSec'),
    approvalRequired:!!f.get('approvalRequired'),allowMultipleTickets:!!f.get('allowMultipleTickets'),
    lateJoining:!!f.get('lateJoining'),voiceEnabled:!!f.get('voiceEnabled'),
    soundEnabled:!!f.get('soundEnabled'),autoApproveClaims:!!f.get('autoApproveClaims'),patterns,
  },res=>{
    if(!res||res.error){
      if(res&&/host login required/i.test(res.error||'')) setHostAuth(null);
      return toast((res&&res.error)||'Could not create game');
    }
    session={code:res.code,role:'host',token:res.hostToken}; state=res.state; saveSession(); showGame();
    toast(`Game created. Room code ${res.code}`);
  });
});

$('#joinForm').addEventListener('submit',e=>{
  e.preventDefault(); ensureAudio();
  const f=new FormData(e.target);
  socket.emit('game:join',{code:String(f.get('code')).toUpperCase(),name:f.get('name'),
    mobile:f.get('mobile'),requestedTickets:f.get('requestedTickets')},res=>{
    if(!res||res.error) return toast((res&&res.error)||'Could not join');
    session={code:res.code,role:'player',token:res.playerToken,playerId:res.playerId};
    state=res.state; saveSession(); showGame();
  });
});

/* ---------- Rendering ---------- */
function showGame(){
  if(!state) return;
  const active=document.activeElement;
  const refocusTick=active&&active.dataset&&active.dataset.tickNumber
    ? {ticket:active.dataset.ticket,number:active.dataset.tickNumber} : null;
  syncWakeLock(); // keep screen awake while playing/paused; released when ended
  document.title=state.current?`${state.current} · ${state.name} — Tambola`:`${state.name} — Tambola`;
  $('#homeView').classList.add('hidden');
  $('#gameView').classList.remove('hidden');
  $('#leaveBtn').classList.remove('hidden');
  if(state.role==='host') renderHost();
  else if(state.role==='display') renderDisplay();
  else renderPlayer();
  if(refocusTick){
    const btn=document.querySelector(
      `[data-tick-number="${refocusTick.number}"][data-ticket="${refocusTick.ticket}"]`);
    if(btn) btn.focus({preventScroll:true});
  }
  if(state.code && !joinUrl.endsWith('join='+state.code)){
    joinUrl=''; const el0=$('#joinLink'); if(el0) el0.textContent='Loading join link…';
    fetch(`/api/games/${state.code}/join-url`).then(r=>r.json())
      .then(d=>{ if(state&&d.code===state.code){ joinUrl=d.joinUrl;
        const el=$('#joinLink'); if(el) el.textContent=joinUrl; } })
      .catch(()=>{});
  }
}
const calledSet=()=>new Set(state.called);
function boardHtml(clickable){
  const called=calledSet();
  return `<div class="board">${Array.from({length:90},(_,i)=>i+1).map(n=>{
    const cls=n===state.current?'current-cell':called.has(n)?'called':'';
    return clickable&&!called.has(n)&&state.status==='playing'
      ? `<button type="button" class="${cls}" data-call="${n}" title="Call ${n} manually">${n}</button>`
      : `<span class="cell ${cls}">${n}</span>`;
  }).join('')}</div>`;
}
let lastShownCurrent=null;
function currentHtml(){
  const last5=[...state.called].slice(-5).reverse();
  const isNew=!!state.current&&state.current!==lastShownCurrent; // pop only for a fresh number, not every re-render
  lastShownCurrent=state.current;
  return `<div class="current-wrap">
    <div class="current-ball ${isNew?'pop':''}"><div>
      <div class="num">${state.current??'—'}</div>
    </div></div>
    <div>
      <div class="nickname">${state.current?esc(state.nickname||''):'Waiting to start'}</div>
      <div class="hint">${state.counts.called} called · ${state.counts.remaining} remaining</div>
      <div class="last5">${last5.map(n=>`<span class="mini-ball">${n}</span>`).join('')||'<span class="hint">No numbers called yet</span>'}</div>
    </div></div>`;
}
function statsHtml(){
  const c=state.counts;
  return `<div class="stats">
    <div class="stat"><b>${c.players} / ${state.settings.maxPlayers}</b><span>Players</span></div>
    <div class="stat"><b>${c.pending}</b><span>Waiting</span></div>
    <div class="stat"><b>${c.tickets}</b><span>Tickets</span></div>
    <div class="stat"><b>${c.called} / 90</b><span>Called</span></div>
    <div class="stat"><b>${c.remaining}</b><span>Remaining</span></div>
    <div class="stat"><b>${c.winners}</b><span>Winners</span></div>
  </div>`;
}
function headHtml(roleLabel){
  return `<div class="game-head"><div><h1>${esc(state.name)}</h1>
    <div class="sub">${roleLabel} · Status: <b>${esc(state.status)}</b></div></div>
    <div class="room-code" title="Room code">${esc(state.code)}</div></div>`;
}
function audioBarHtml(){
  return `<div class="card"><h3 style="margin-top:0">Audio on this device</h3>
    <div class="audio-bar">
      <button class="btn btn-sm" data-action="enable-audio" type="button">${audioOn?(muted?'Unmute':'Mute'):'Enable sound'}</button>
      <button class="btn btn-sm" data-action="test-voice" type="button">Test voice</button>
      <label style="margin:0">Language
        <select id="langSel">
          <option value="en-IN" ${lang==='en-IN'?'selected':''}>English</option>
          <option value="hi-IN" ${lang==='hi-IN'?'selected':''}>Hindi</option>
          <option value="te-IN" ${lang==='te-IN'?'selected':''}>Telugu</option>
        </select></label>
      <label style="margin:0">Volume <input id="volRange" type="range" min="0" max="1" step="0.05" value="${volume}"></label>
      <label class="check-inline" style="margin:0"><input type="checkbox" id="musicToggle" ${musicNodes?'checked':''}> Background music</label>
    </div>
    <p class="hint">Before the game starts, tap <b>Enable sound</b> — you should hear “Sound on” — then tap <b>Test voice</b> to check announcements work on this device. Voice uses your device's built-in speech voices, so Hindi/Telugu quality depends on the phone.</p>
  </div>`;
}
function winnersHtml(){
  if(!state.winners.length) return '<p class="hint">No winners yet.</p>';
  return `<div class="list">${state.winners.map(w=>`<div class="person">
    <div><b>${esc(w.playerName)}</b><div class="meta">${esc(w.patternName)} · Ticket ${esc(w.ticketId)}${w.prize?` · ${esc(w.prize)}`:''}</div></div>
    <span class="badge badge-approved">Winner</span></div>`).join('')}</div>`;
}
function patternsHtml(){
  return `<div class="list">${state.settings.patterns.map(p=>`<div class="person">
    <div><b>${esc(p.name)}</b><div class="meta">${esc(p.description||'Custom pattern')}${p.prize?` · Prize: ${esc(p.prize)}`:''} · ${p.winnersSoFar}/${p.winnersAllowed} won</div></div>
    <span class="badge ${p.open?'badge-open':'badge-closed'}">${p.open?'Open':'Closed'}</span></div>`).join('')}</div>`;
}
function announcementsHtml(){
  if(!state.announcements.length) return '<p class="hint">No announcements yet.</p>';
  return `<div class="feed">${[...state.announcements].reverse().map(a=>
    `<div>${esc(a.text)}<time>${new Date(a.at).toLocaleTimeString()}</time></div>`).join('')}</div>`;
}

function renderHost(){
  const pending=state.players.filter(p=>p.status==='pending');
  const others=state.players.filter(p=>p.status!=='pending');
  const personHtml=p=>`<div class="person">
    <div><b>${esc(p.name)}</b> <span class="badge badge-${p.status}">${p.status}</span>
      <div class="meta">${p.connected?'Online':'Offline'} · ${p.tickets.length} ticket(s)${p.mobile?` · ${esc(p.mobile)}`:''} · joined ${new Date(p.joinedAt).toLocaleTimeString()}</div></div>
    <div class="actions">
      ${p.status==='pending'?`<button class="btn btn-sm btn-green" data-host="approve" data-id="${p.id}">Approve</button>
        <button class="btn btn-sm btn-orange" data-host="reject" data-id="${p.id}">Reject</button>`:''}
      ${state.status==='lobby'&&p.status==='approved'?`<input type="number" min="1" max="6" value="${p.tickets.length}" id="tc-${p.id}" aria-label="Tickets for ${esc(p.name)}">
        <button class="btn btn-sm" data-host="setTickets" data-id="${p.id}">Set tickets</button>`:''}
      ${!['blocked','removed'].includes(p.status)?`<button class="btn btn-sm" data-host="remove" data-id="${p.id}">Remove</button>
        <button class="btn btn-sm btn-red" data-host="block" data-id="${p.id}">Block</button>`:''}
    </div></div>`;
  const claims=[...state.claims].reverse();
  $('#gameRoot').innerHTML=`
    ${headHtml('Host dashboard')}
    ${statsHtml()}
    <div class="host-layout"><div>
      <div class="card"><h2>Caller board</h2>${currentHtml()}
        <div class="controls">
          ${state.status==='lobby'?'<button class="btn btn-green" data-host="start">Start game</button>':''}
          ${state.status==='playing'?'<button class="btn btn-primary" data-host="callNext">Call next number</button>':''}
          ${state.status==='playing'?'<button class="btn btn-orange" data-host="pause">Pause</button>':''}
          ${state.status==='paused'?'<button class="btn btn-green" data-host="resume">Resume</button>':''}
          <button class="btn" data-host="repeat" ${state.called.length?'':'disabled'}>Repeat last</button>
          <button class="btn" data-host="undo" ${state.called.length?'':'disabled'}>Undo last</button>
          ${state.status!=='ended'?'<button class="btn btn-red" data-host="end">End game</button>':''}
        </div>
        <div class="controls">
          <button class="btn ${state.autoEnabled?'btn-orange':''}" data-host="autoToggle">
            ${state.autoEnabled?`Auto-call ON (${state.settings.autoIntervalSec}s) — tap to stop`:'Start auto-call'}</button>
          <select id="autoInterval" style="width:auto;margin:0" aria-label="Auto-call interval">
            ${[3,5,7,10,15].map(s=>`<option value="${s}" ${s===state.settings.autoIntervalSec?'selected':''}>${s}s</option>`).join('')}
          </select>
        </div>
        <p class="hint">Tip: while playing, tap any uncalled number on the board to call it manually.</p>
        ${boardHtml(true)}
      </div>
      <div class="card"><h2>Claims</h2>
        ${claims.length?`<div class="list">${claims.map(c=>`<div class="person ${c.valid?'claim-valid':'claim-invalid'}">
          <div><b>${esc(c.playerName)}</b> — ${esc(c.patternName)}
            <div class="meta">Ticket ${esc(c.ticketId)} · ${c.valid?'VALID':'INVALID'} · ${esc(c.reason)} · ${new Date(c.at).toLocaleTimeString()} · Status: ${esc(c.status)}</div></div>
          ${c.status==='pending'?`<div class="actions">
            <button class="btn btn-sm btn-green" data-claim="approve" data-id="${c.id}">Approve winner</button>
            <button class="btn btn-sm btn-red" data-claim="reject" data-id="${c.id}">Reject</button></div>`
          :`<span class="badge ${c.status==='approved'?'badge-approved':'badge-rejected'}">${esc(c.status)}</span>`}
        </div>`).join('')}</div>`:'<p class="hint">No claims yet. Valid claims appear here instantly for your approval.</p>'}
      </div>
      <div class="card"><h2>Winners &amp; prizes</h2>${winnersHtml()}<h3>Patterns</h3>${patternsHtml()}</div>
    </div><div>
      <div class="card qr-box"><h2>Scan to join</h2>
        <img src="/api/games/${state.code}/qr" alt="QR code to join game ${esc(state.code)}">
        <div class="join-link" id="joinLink">${esc(joinUrl||'Loading join link…')}</div>
        <div class="controls">
          <button class="btn btn-primary" data-action="copy-link">Copy invite link</button>
          <button class="btn" data-action="share-link">Share</button>
          <button class="btn" data-action="projector">Projector view</button>
        </div>
        <p class="hint">${state.counts.players} approved · ${state.counts.pending} waiting · max ${state.settings.maxPlayers}</p>
      </div>
      <div class="card"><h2>Waiting for approval (${pending.length})</h2>
        ${pending.length?`<div class="list">${pending.map(personHtml).join('')}</div>`:'<p class="hint">Nobody waiting. New join requests appear here with a sound.</p>'}
        <h3>Players</h3>
        ${others.length?`<div class="list">${others.map(personHtml).join('')}</div>`:'<p class="hint">No players yet.</p>'}
      </div>
      <div class="card"><h2>Announcement</h2>
        <div class="row" style="grid-template-columns:1fr auto">
          <input id="announceText" placeholder="e.g. Game starting in 2 minutes" maxlength="200" style="margin:0">
          <button class="btn btn-primary" data-action="announce">Send</button>
        </div>${announcementsHtml()}
      </div>
      ${audioBarHtml()}
      <div class="card"><h2>Results &amp; history</h2>
        <p class="hint">Started: ${state.startedAt?new Date(state.startedAt).toLocaleString():'—'}<br>
        Ended: ${state.endedAt?new Date(state.endedAt).toLocaleString():'—'}<br>
        Call sequence: ${state.called.join(', ')||'—'}</p>
        <a class="btn btn-primary" style="display:inline-block;text-decoration:none"
           href="/api/games/${state.code}/export.csv?hostToken=${encodeURIComponent(session.token)}">Download results CSV</a>
        <h3>Event log</h3>
        <div class="feed">${[...state.events].reverse().slice(0,40).map(e=>
          `<div>${esc(e.detail)}<time>${new Date(e.at).toLocaleTimeString()} · ${esc(e.type)}</time></div>`).join('')}</div>
      </div>
    </div></div>`;
  bindCommon();
}

function ticketHtml(ticket,marks,bestId){
  const ticked=new Set((marks&&marks[ticket.id])||[]);
  const tickedCount=ticket.numbers.filter(n=>ticked.has(n)).length;
  const pct=Math.round(tickedCount/15*100);
  return `<div class="ticket ${ticket.id===bestId?'best':''}">
    <div class="ticket-head"><b>Ticket ${esc(ticket.id)}</b>
      <span>${tickedCount}/15 ticked · ${15-tickedCount} remaining · ${pct}%${tickedCount===15?' · FULL HOUSE READY':''}</span></div>
    <div class="progress"><i style="width:${pct}%"></i></div>
    <div class="ticket-grid">${ticket.grid.flat().map(v=>{
      if(v===null) return '<span class="tcell blank" aria-hidden="true"></span>';
      const isTicked=ticked.has(v);
      return `<button type="button" class="tcell ${isTicked?'ticked':''}"
        data-tick-number="${v}" data-ticket="${ticket.id}" aria-pressed="${isTicked}"
        aria-label="Number ${v}${isTicked?', ticked':', not ticked'}">${v}</button>`;
    }).join('')}</div>
    <div class="claim-row">
      ${state.settings.patterns.filter(p=>p.open).map(p=>
        `<button class="btn btn-sm ${p.id.startsWith('fullHouse')?'btn-green':'btn-primary'}"
           data-claim-pattern="${p.id}" data-ticket="${ticket.id}">Claim ${esc(p.name)}${p.prize?` (${esc(p.prize)})`:''}</button>`).join('')
        ||'<span class="hint" style="color:#6b5a2a">All patterns are closed.</span>'}
    </div></div>`;
}

function renderPlayer(){
  const me=state.me;
  if(me.status==='pending'){
    $('#gameRoot').innerHTML=`${headHtml('Player')}
      <div class="card waiting"><div class="spinner"></div>
      <h2>Waiting for host approval</h2>
      <p class="hint">Your request has been sent to the host, ${esc(me.name)}. Keep this page open — your ticket(s) will appear here automatically once approved.</p></div>
      ${audioBarHtml()}`;
    bindCommon(); return;
  }
  if(me.status!=='approved'){
    $('#gameRoot').innerHTML=`${headHtml('Player')}
      <div class="card waiting"><h2>You are not in this game</h2>
      <p class="hint">Status: ${esc(me.status)}. Please speak to the host, or leave and join again with a new request.</p></div>`;
    return;
  }
  const marks=me.marks||{};
  const progress=me.tickets.map(t=>t.numbers.filter(n=>(marks[t.id]||[]).includes(n)).length);
  const bestId=me.tickets.length>1?me.tickets[progress.indexOf(Math.max(...progress))].id:null;
  $('#gameRoot').innerHTML=`
    ${headHtml(`Player · ${esc(me.name)}`)}
    ${statsHtml()}
    <div class="card"><h2>Now calling</h2>${currentHtml()}
      ${state.status==='lobby'?'<p class="hint">You are in. The host will start the game soon — keep this page open.</p>':''}
      ${state.status==='paused'?'<p class="hint">Game paused by the host.</p>':''}
      ${state.status==='ended'?'<p class="hint">Game ended. Thanks for playing.</p>':''}
    </div>
    <p class="hint" style="text-align:center">Tap numbers on your ticket to tick them as they're called. Tap again to untick. Only called numbers can be ticked — tick your pattern before claiming.</p>
    ${me.tickets.map(t=>ticketHtml(t,marks,bestId)).join('')}
    ${audioBarHtml()}
    <div class="host-layout"><div>
      <div class="card"><h2>Called numbers</h2>${boardHtml(false)}
        <p class="hint">Sequence: ${state.called.join(', ')||'—'}</p></div>
    </div><div>
      <div class="card"><h2>Winners</h2>${winnersHtml()}<h3>Patterns &amp; prizes</h3>${patternsHtml()}</div>
      <div class="card"><h2>Announcements</h2>${announcementsHtml()}
        ${state.myClaims&&state.myClaims.length?`<h3>Your claims</h3><div class="list">
          ${[...state.myClaims].reverse().map(c=>`<div class="person"><div><b>${esc(c.patternName)}</b>
            <div class="meta">Ticket ${esc(c.ticketId)} · ${esc(c.reason)}</div></div>
            <span class="badge ${c.status==='approved'?'badge-approved':c.status==='pending'?'badge-pending':'badge-rejected'}">${esc(c.status)}</span></div>`).join('')}
        </div>`:''}
      </div>
    </div></div>`;
  bindCommon();
}

function renderDisplay(){
  $('#gameRoot').innerHTML=`<div class="display-mode">
    ${headHtml('Projector display')}
    ${statsHtml()}
    <div class="display-grid"><div>
      <div class="card qr-box"><h2>Scan to join</h2>
        <img src="/api/games/${state.code}/qr" alt="QR code to join">
        <div class="join-link" id="joinLink">${esc(joinUrl||'')}</div>
        <p class="hint">Room code <b>${esc(state.code)}</b> · ${state.counts.players} players in</p>
      </div>
      <div class="card"><h2>Winners</h2>${winnersHtml()}</div>
    </div><div>
      <div class="card">${currentHtml()}${boardHtml(false)}</div>
    </div></div></div>`;
  bindCommon();
}

/* ---------- Actions ---------- */
function hostEmit(event,extra={},cb){
  socket.emit(event,{code:session.code,hostToken:session.token,...extra},res=>{
    if(res&&res.error) toast(res.error);
    if(res&&res.state){ state=res.state; showGame(); }
    if(cb) cb(res);
  });
}
function bindCommon(){
  const root=$('#gameRoot');
  root.querySelectorAll('[data-call]').forEach(b=>b.addEventListener('click',async()=>{
    const ok=await confirmDialog(`Call ${b.dataset.call} manually?`,
      `Number ${b.dataset.call} will be announced to every player right away.`,'Call number');
    if(ok) hostEmit('host:callManual',{number:Number(b.dataset.call)});
  }));
  root.querySelectorAll('[data-host]').forEach(b=>b.addEventListener('click',async()=>{
    const a=b.dataset.host, id=b.dataset.id;
    if(a==='end'){
      const ok=await confirmDialog('End the game?',
        'The game will end for everyone. Results are saved and numbers can no longer be called.',
        'End game',true);
      if(!ok) return;
    }
    if(a==='undo'){
      const last=state.called[state.called.length-1];
      const ok=await confirmDialog('Undo last number?',
        `Number ${last} will be removed on every device, as if it was never called.`,'Undo',true);
      if(!ok) return;
    }
    if(a==='autoToggle'){
      const intervalSec=Number(($('#autoInterval')||{}).value||state.settings.autoIntervalSec);
      return hostEmit('host:auto',{enabled:!state.autoEnabled,intervalSec});
    }
    if(a==='setTickets') return hostEmit('host:setTickets',{playerId:id,count:Number(document.getElementById('tc-'+id).value)});
    if(['approve','reject','block','remove'].includes(a)) return hostEmit('host:'+a,{playerId:id});
    hostEmit('host:'+a);
  }));
  root.querySelectorAll('[data-claim]').forEach(b=>b.addEventListener('click',()=>{
    hostEmit('host:claimDecision',{claimId:b.dataset.id,approve:b.dataset.claim==='approve'});
  }));
  root.querySelectorAll('[data-tick-number]').forEach(b=>b.addEventListener('click',()=>{
    const number=Number(b.dataset.tickNumber);
    if(!calledSet().has(number)) return toast(`${number} hasn't been called yet`);
    socket.emit('player:toggleMark',{code:session.code,playerId:session.playerId,
      playerToken:session.token,ticketId:b.dataset.ticket,number},res=>{
      if(!res||res.error) return toast((res&&res.error)||'Could not tick that number');
      if(res.state){ state=res.state; showGame(); }
    });
  }));
  root.querySelectorAll('[data-claim-pattern]').forEach(b=>b.addEventListener('click',()=>{
    ensureAudio();
    socket.emit('player:claim',{code:session.code,playerId:session.playerId,
      playerToken:session.token,patternId:b.dataset.claimPattern,ticketId:b.dataset.ticket},res=>{
      if(!res||res.error) return toast((res&&res.error)||'Claim failed');
      if(res.state){ state=res.state; showGame(); }
      const c=res.claim;
      toast(c.status==='approved'?`You won ${c.patternName}!`
        :c.valid?`Valid claim sent to host: ${c.patternName}`
        :`Claim not valid yet: ${c.reason}`,5200);
    });
  }));
  root.querySelectorAll('[data-action]').forEach(b=>b.addEventListener('click',async()=>{
    const a=b.dataset.action;
    if(a==='copy-link'){
      try{ await navigator.clipboard.writeText(joinUrl); toast('Invite link copied'); }
      catch(e){ toast(joinUrl,7000); }
    }
    if(a==='share-link'){
      const data={title:state.name,text:`Join my Tambola game — room code ${state.code}`,url:joinUrl};
      if(navigator.share) navigator.share(data).catch(()=>{});
      else { try{ await navigator.clipboard.writeText(joinUrl); toast('Invite link copied'); }catch(e){ toast(joinUrl,7000); } }
    }
    if(a==='projector'){
      window.open(`${location.pathname}?display=${state.code}`,'_blank');
      toast('Projector view opened in a new tab. Put that tab full-screen on the TV.');
    }
    if(a==='announce'){
      const text=$('#announceText').value.trim();
      if(text) hostEmit('host:announce',{text});
    }
    if(a==='enable-audio') $('#audioBtn').click();
    if(a==='test-voice') testVoice();
  }));
  const autoInt=$('#autoInterval');
  if(autoInt) autoInt.addEventListener('change',()=>{
    if(state&&state.autoEnabled) hostEmit('host:auto',{enabled:true,intervalSec:Number(autoInt.value)});
  });
  const langSel=$('#langSel');
  if(langSel) langSel.addEventListener('change',()=>{ lang=langSel.value; toast('Announcement language updated'); });
  const vol=$('#volRange');
  if(vol) vol.addEventListener('input',()=>{ volume=Number(vol.value); });
  const music=$('#musicToggle');
  if(music) music.addEventListener('change',()=>toggleMusic(music.checked));
  const announce=$('#announceText');
  if(announce) announce.addEventListener('keydown',e=>{
    if(e.key==='Enter'){ e.preventDefault();
      const text=announce.value.trim();
      if(text) hostEmit('host:announce',{text});
    }
  });
}
