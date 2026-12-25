'use strict';
const path=require('path');
const crypto=require('crypto');
const express=require('express');
const http=require('http');
const {Server}=require('socket.io');
const QRCode=require('qrcode');
const {NICKNAMES,STANDARD_PATTERNS,generateTicket,validateClaim,nextRandomNumber,
  token,hashToken,tokenMatches,roomCode}=require('./game');
const {Store}=require('./store');

const PORT=process.env.PORT||3000;
const app=express();
app.set('trust proxy',1);
app.use(express.json({limit:'64kb'}));
app.use(express.static(path.join(__dirname,'..','public')));
const server=http.createServer(app);
const io=new Server(server,{cors:{origin:false}});

const store=new Store();
const games=new Map();          // code -> game (authoritative)
const autoTimers=new Map();     // code -> interval (runtime only)
const connections=new Set();    // {socket,code,role,playerId}
const rateBuckets=new Map();    // key -> [timestamps]

/* Host login: only a logged-in host may create games. Players need no login.
   Credentials come from env, defaulting to admin/admin — change them in
   production via HOST_USERNAME / HOST_PASSWORD. */
const HOST_USERNAME=process.env.HOST_USERNAME||'admin';
const HOST_PASSWORD=process.env.HOST_PASSWORD||'admin';
const HOST_AUTH_TTL_MS=12*60*60*1000; // 12 hours
const hostAuthTokens=new Map();       // token -> expiresAt (ms epoch)
const failedLogins=new Map();         // ip -> [timestamps of failed logins]
const sha256=v=>crypto.createHash('sha256').update(String(v??'')).digest();
function safeEqual(a,b){ return crypto.timingSafeEqual(sha256(a),sha256(b)); }
function validHostAuth(tok){
  if(!tok||typeof tok!=='string') return false;
  const exp=hostAuthTokens.get(tok);
  if(!exp) return false;
  if(Date.now()>exp){ hostAuthTokens.delete(tok); return false; }
  return true;
}

const clean=(v,max=80)=>String(v??'').replace(/[<>"'`]/g,'').trim().slice(0,max);
const clampInt=(v,min,max,def)=>{const n=parseInt(v,10);return Number.isFinite(n)?Math.min(max,Math.max(min,n)):def;};
const nowISO=()=>new Date().toISOString();

function rateLimited(key,limit=12,windowMs=60000){
  const t=Date.now(); const arr=(rateBuckets.get(key)||[]).filter(x=>t-x<windowMs);
  arr.push(t); rateBuckets.set(key,arr); return arr.length>limit;
}
function snapshot(){
  return {games:[...games.values()].map(g=>({...g,
    players:g.players.map(p=>({...p,connected:false}))}))};
}
function persist(){ store.save(snapshot()); }
function logEvent(game,type,detail){
  game.events.push({at:nowISO(),type,detail:String(detail).slice(0,300)});
  if(game.events.length>500) game.events=game.events.slice(-500);
}

function sanitisePatterns(input){
  const byId=new Map(STANDARD_PATTERNS.map(p=>[p.id,p]));
  const out=[];
  for(const raw of (Array.isArray(input)?input:[]).slice(0,20)){
    if(raw && typeof raw.id==='string' && raw.id.startsWith('custom')){
      const cells=(Array.isArray(raw.cells)?raw.cells:[])
        .filter(c=>Array.isArray(c)&&c.length===2&&c[0]>=0&&c[0]<=2&&c[1]>=0&&c[1]<=8)
        .map(c=>[c[0]|0,c[1]|0]);
      const uniq=[...new Map(cells.map(c=>[c.join(','),c])).values()];
      if(uniq.length>=3) out.push({id:'custom-'+token(4),name:clean(raw.name,40)||'Custom Pattern',
        prize:clean(raw.prize,60),winnersAllowed:clampInt(raw.winnersAllowed,1,10,1),cells:uniq,custom:true});
      continue;
    }
    const std=raw&&byId.get(raw.id);
    if(std && !out.some(p=>p.id===std.id))
      out.push({id:std.id,name:std.name,description:std.description,
        prize:clean(raw.prize,60),winnersAllowed:clampInt(raw.winnersAllowed,1,10,1)});
  }
  if(!out.length) out.push({id:'fullHouse',name:'Full House',description:'All 15 numbers marked',prize:'',winnersAllowed:1});
  return out;
}

function createGame(raw={}){
  let code=roomCode(); while(games.has(code)) code=roomCode();
  const hostToken=token();
  const game={
    id:token(9), code, name:clean(raw.name,60)||'Tambola Game',
    hostTokenHash:hashToken(hostToken), createdAt:nowISO(), startedAt:null, endedAt:null,
    status:'lobby', called:[], autoEnabled:false,
    settings:{
      maxPlayers:clampInt(raw.maxPlayers,2,500,50),
      ticketsPerPlayer:clampInt(raw.ticketsPerPlayer,1,6,1),
      allowMultipleTickets:raw.allowMultipleTickets!==false,
      approvalRequired:raw.approvalRequired!==false,
      lateJoining:raw.lateJoining===true,
      callingMode:raw.callingMode==='auto'?'auto':'manual',
      autoIntervalSec:clampInt(raw.autoIntervalSec,3,60,5),
      voiceEnabled:raw.voiceEnabled!==false,
      soundEnabled:raw.soundEnabled!==false,
      autoApproveClaims:raw.autoApproveClaims===true,
      patterns:sanitisePatterns(raw.patterns),
    },
    players:[], claims:[], announcements:[], events:[], ticketCounter:0,
  };
  games.set(code,game);
  logEvent(game,'game_created',`Game "${game.name}" created (${code})`);
  persist();
  return {game,hostToken};
}

function ticketSignatures(game){
  const s=new Set();
  for(const p of game.players) for(const t of p.tickets) s.add(JSON.stringify(t.grid));
  return s;
}
function ensureMarks(player){
  // Old saved games predate manual ticking and have no marks object.
  if(!player.marks || typeof player.marks!=='object' || Array.isArray(player.marks)) player.marks={};
  return player.marks;
}
function allocateTickets(game,player,count){
  const sigs=ticketSignatures(game);
  player.tickets=[];
  player.marks={}; // fresh tickets start unticked
  for(let i=0;i<count;i++){
    const t=generateTicket(sigs);
    game.ticketCounter+=1;
    player.tickets.push({id:'T'+String(game.ticketCounter).padStart(3,'0'),grid:t.grid,numbers:t.numbers});
  }
}
function approvedWinners(game){
  return game.claims.filter(c=>c.status==='approved')
    .map(c=>({playerName:c.playerName,ticketId:c.ticketId,patternId:c.patternId,
      patternName:c.patternName,prize:c.prize||'',at:c.decidedAt||c.at}));
}
function patternStatus(game){
  return game.settings.patterns.map(p=>{
    const won=game.claims.filter(c=>c.patternId===p.id&&c.status==='approved').length;
    return {...p,winnersSoFar:won,open:won<p.winnersAllowed};
  });
}
function baseState(game){
  const approved=game.players.filter(p=>p.status==='approved');
  return {
    code:game.code,name:game.name,status:game.status,createdAt:game.createdAt,
    startedAt:game.startedAt,endedAt:game.endedAt,called:game.called,
    current:game.called.length?game.called[game.called.length-1]:null,
    nickname:game.called.length?NICKNAMES[game.called[game.called.length-1]]:null,
    autoEnabled:game.autoEnabled,
    settings:{...game.settings,patterns:patternStatus(game)},
    counts:{players:approved.length,pending:game.players.filter(p=>p.status==='pending').length,
      tickets:approved.reduce((s,p)=>s+p.tickets.length,0),
      called:game.called.length,remaining:90-game.called.length,
      winners:approvedWinners(game).length},
    winners:approvedWinners(game),
    announcements:game.announcements.slice(-20),
  };
}
function hostState(game){
  return {...baseState(game),role:'host',
    players:game.players.map(p=>({id:p.id,name:p.name,mobile:p.mobile||'',status:p.status,
      requestedTickets:p.requestedTickets,joinedAt:p.joinedAt,connected:!!p.connected,
      tickets:p.tickets})),
    claims:game.claims, events:game.events.slice(-100)};
}
function playerState(game,player){
  return {...baseState(game),role:'player',
    me:{id:player.id,name:player.name,status:player.status,tickets:player.tickets,
      marks:JSON.parse(JSON.stringify(ensureMarks(player))),
      requestedTickets:player.requestedTickets},
    myClaims:game.claims.filter(c=>c.playerId===player.id)};
}
function publicState(game){ return {...baseState(game),role:'display'}; }

function emitState(game){
  for(const conn of connections){
    if(conn.code!==game.code) continue;
    if(conn.role==='host') conn.socket.emit('state',hostState(game));
    else if(conn.role==='display') conn.socket.emit('state',publicState(game));
    else if(conn.role==='player'){
      const p=game.players.find(x=>x.id===conn.playerId);
      if(p) conn.socket.emit('state',playerState(game,p));
    }
  }
}
function emitToGame(game,event,payload){
  for(const conn of connections) if(conn.code===game.code) conn.socket.emit(event,payload);
}
function setConnection(socket,code,role,playerId){
  for(const c of [...connections]) if(c.socket===socket) connections.delete(c);
  connections.add({socket,code,role,playerId:playerId||null});
  socket.data.code=code; socket.data.role=role; socket.data.playerId=playerId||null;
}
function getGame(code){ return games.get(clean(code,10).toUpperCase())||null; }
function requireHost(game,hostToken){ return game && tokenMatches(hostToken,game.hostTokenHash); }
function requirePlayer(game,playerId,playerToken){
  const p=game?game.players.find(x=>x.id===playerId):null;
  return (p && tokenMatches(playerToken,p.tokenHash))?p:null;
}

function callNumber(game,number,source){
  if(game.status!=='playing') return {error:'Game is not playing'};
  if(!Number.isInteger(number)||number<1||number>90) return {error:'Number must be 1-90'};
  if(game.called.includes(number)) return {error:`${number} has already been called`};
  game.called.push(number);
  logEvent(game,'number_called',`${number} (${NICKNAMES[number]}) via ${source}`);
  persist();
  emitToGame(game,'numberCalled',{number,nickname:NICKNAMES[number],called:game.called,repeat:false});
  emitState(game);
  return {ok:true,number};
}
function stopAuto(game){
  const t=autoTimers.get(game.code); if(t) clearInterval(t);
  autoTimers.delete(game.code); game.autoEnabled=false;
}
function startAuto(game){
  stopAuto(game); game.autoEnabled=true;
  const tick=()=>{
    if(game.status!=='playing'){ stopAuto(game); emitState(game); return; }
    const n=nextRandomNumber(game.called);
    if(n===null){ stopAuto(game); emitState(game); return; }
    callNumber(game,n,'auto');
  };
  autoTimers.set(game.code,setInterval(tick,game.settings.autoIntervalSec*1000));
}

/* ---------- HTTP ---------- */
app.post('/api/host/login',(req,res)=>{
  const ip=req.headers['x-forwarded-for']||req.ip||'unknown';
  const recent=(failedLogins.get(ip)||[]).filter(t=>Date.now()-t<60000);
  failedLogins.set(ip,recent);
  if(recent.length>=10)
    return res.status(429).json({error:'Too many failed login attempts; wait a minute and try again'});
  const {username,password}=req.body||{};
  // Evaluate both comparisons always (constant-time, no user-enumeration timing).
  const userOk=safeEqual(username,HOST_USERNAME);
  const passOk=safeEqual(password,HOST_PASSWORD);
  if(!userOk||!passOk){
    recent.push(Date.now()); failedLogins.set(ip,recent);
    return res.status(401).json({error:'Invalid host username or password'});
  }
  failedLogins.delete(ip);
  const hostAuthToken=crypto.randomBytes(32).toString('hex');
  const expiresAt=Date.now()+HOST_AUTH_TTL_MS;
  hostAuthTokens.set(hostAuthToken,expiresAt);
  res.json({ok:true,hostAuthToken,expiresAt:new Date(expiresAt).toISOString()});
});
app.post('/api/host/logout',(req,res)=>{
  const tok=(req.body||{}).hostAuthToken;
  if(tok) hostAuthTokens.delete(tok);
  res.json({ok:true});
});
app.post('/api/host/verify',(req,res)=>{
  const tok=(req.body||{}).hostAuthToken;
  if(!validHostAuth(tok)) return res.status(401).json({error:'Host login required'});
  res.json({ok:true,expiresAt:new Date(hostAuthTokens.get(tok)).toISOString()});
});
app.get('/health',(req,res)=>res.json({ok:true,games:games.size,uptime:process.uptime()}));
app.get('/api/patterns',(req,res)=>res.json(STANDARD_PATTERNS));
app.get('/api/games/:code/public',(req,res)=>{
  const game=getGame(req.params.code);
  if(!game) return res.status(404).json({error:'Game not found'});
  res.json(publicState(game));
});
function joinUrl(req,code){
  const proto=req.headers['x-forwarded-proto']||req.protocol;
  return `${proto}://${req.get('host')}/?join=${code}`;
}
app.get('/api/games/:code/qr',async(req,res)=>{
  const game=getGame(req.params.code);
  if(!game) return res.status(404).json({error:'Game not found'});
  try{
    const png=await QRCode.toBuffer(joinUrl(req,game.code),{width:640,margin:2});
    res.type('png').send(png);
  }catch(e){ res.status(500).json({error:'QR generation failed'}); }
});
app.get('/api/games/:code/join-url',(req,res)=>{
  const game=getGame(req.params.code);
  if(!game) return res.status(404).json({error:'Game not found'});
  res.json({code:game.code,joinUrl:joinUrl(req,game.code)});
});
app.get('/api/games/:code/export.csv',(req,res)=>{
  const game=getGame(req.params.code);
  if(!game) return res.status(404).send('Game not found');
  const tok=req.headers['x-host-token']||req.query.hostToken;
  if(!requireHost(game,tok)) return res.status(403).send('Host token required');
  const esc=v=>`"${String(v??'').replace(/"/g,'""')}"`;
  const lines=[['section','name','ticket','pattern','prize','detail','time'].join(',')];
  lines.push(['game',game.name,'','','',`code=${game.code} status=${game.status} called=${game.called.join(' ')}`,game.createdAt].map(esc).join(','));
  for(const p of game.players) for(const t of p.tickets)
    lines.push(['ticket',p.name,t.id,'','',t.numbers.join(' '),p.joinedAt].map(esc).join(','));
  for(const c of game.claims)
    lines.push(['claim',c.playerName,c.ticketId,c.patternName,c.prize||'',`${c.status}; valid=${c.valid}; ${c.reason}`,c.at].map(esc).join(','));
  for(const e of game.events) lines.push(['event','','','', '',`${e.type}: ${e.detail}`,e.at].map(esc).join(','));
  res.type('text/csv').set('Content-Disposition',`attachment; filename="tambola-${game.code}.csv"`).send(lines.join('\n'));
});
app.get('*',(req,res)=>{
  if(req.path.startsWith('/api/')) return res.status(404).json({error:'Not found'});
  res.sendFile(path.join(__dirname,'..','public','index.html'));
});

/* ---------- Socket.IO ---------- */
io.on('connection',socket=>{
  const ip=socket.handshake.headers['x-forwarded-for']||socket.handshake.address||'unknown';
  const ack=(cb,payload)=>{ if(typeof cb==='function') cb(payload); };

  socket.on('game:create',(raw,cb)=>{
    raw=raw||{};
    if(!validHostAuth(raw.hostAuthToken))
      return ack(cb,{error:'Host login required'});
    if(rateLimited('create:'+ip,10)) return ack(cb,{error:'Too many games created; wait a minute'});
    const {game,hostToken}=createGame(raw||{});
    setConnection(socket,game.code,'host');
    ack(cb,{ok:true,code:game.code,hostToken,state:hostState(game)});
  });

  socket.on('game:join',(raw,cb)=>{
    raw=raw||{};
    if(rateLimited('join:'+ip,20)) return ack(cb,{error:'Too many join attempts; wait a minute'});
    const game=getGame(raw.code);
    if(!game) return ack(cb,{error:'Game not found. Check the room code.'});
    const name=clean(raw.name,40);
    if(name.length<2) return ack(cb,{error:'Please enter your name'});
    if(game.status==='ended') return ack(cb,{error:'This game has ended'});
    if(game.status!=='lobby' && !game.settings.lateJoining)
      return ack(cb,{error:'This game has already started and late joining is off'});
    const active=game.players.filter(p=>['pending','approved'].includes(p.status)).length;
    if(active>=game.settings.maxPlayers) return ack(cb,{error:'This game is full'});
    const maxTickets=game.settings.allowMultipleTickets?6:game.settings.ticketsPerPlayer;
    const requested=clampInt(raw.requestedTickets,1,maxTickets,game.settings.ticketsPerPlayer);
    const playerToken=token();
    const player={id:token(9),name,mobile:clean(raw.mobile,20),tokenHash:hashToken(playerToken),
      status:game.settings.approvalRequired?'pending':'approved',
      requestedTickets:requested,tickets:[],marks:{},joinedAt:nowISO(),connected:true};
    if(player.status==='approved') allocateTickets(game,player,requested);
    game.players.push(player);
    logEvent(game,'player_joined',`${name} ${player.status==='pending'?'requested to join':'joined'} (${requested} ticket(s))`);
    setConnection(socket,game.code,'player',player.id);
    persist(); emitState(game);
    emitToGame(game,'notice',{type:'join',message:`${name} ${player.status==='pending'?'is waiting for approval':'joined the game'}`});
    ack(cb,{ok:true,code:game.code,playerId:player.id,playerToken,state:playerState(game,player)});
  });

  socket.on('session:resume',(raw,cb)=>{
    raw=raw||{}; const game=getGame(raw.code);
    if(!game) return ack(cb,{error:'Game not found'});
    if(raw.role==='host'){
      if(!requireHost(game,raw.token)) return ack(cb,{error:'Invalid host session'});
      setConnection(socket,game.code,'host');
      return ack(cb,{ok:true,state:hostState(game)});
    }
    if(raw.role==='display'){
      setConnection(socket,game.code,'display');
      return ack(cb,{ok:true,state:publicState(game)});
    }
    const player=requirePlayer(game,raw.playerId,raw.token);
    if(!player) return ack(cb,{error:'Invalid player session'});
    player.connected=true;
    setConnection(socket,game.code,'player',player.id);
    persist(); emitState(game);
    ack(cb,{ok:true,state:playerState(game,player)});
  });

  // Host-only helper: wraps auth + game lookup.
  const hostEvent=(name,fn)=>socket.on(name,(raw,cb)=>{
    raw=raw||{}; const game=getGame(raw.code);
    if(!game) return ack(cb,{error:'Game not found'});
    if(!requireHost(game,raw.hostToken)) return ack(cb,{error:'Host authorisation required'});
    try{ const r=fn(game,raw)||{ok:true}; persist(); emitState(game);
      ack(cb,{...r,state:hostState(game)}); }
    catch(e){ ack(cb,{error:e.message}); }
  });

  const playerAction=(game,raw,action)=>{
    const p=game.players.find(x=>x.id===raw.playerId);
    if(!p) return {error:'Player not found'};
    if(action==='approve'){
      if(p.status==='blocked') return {error:'Player is blocked'};
      p.status='approved'; allocateTickets(game,p,p.requestedTickets);
      logEvent(game,'player_approved',`${p.name} approved with ${p.tickets.length} ticket(s)`);
      emitToGame(game,'notice',{type:'approved',playerId:p.id,message:`${p.name} approved`});
    } else if(action==='reject'){ p.status='rejected'; p.tickets=[]; p.marks={}; logEvent(game,'player_rejected',p.name); }
    else if(action==='block'){ p.status='blocked'; p.tickets=[]; p.marks={}; logEvent(game,'player_blocked',p.name); }
    else if(action==='remove'){ p.status='removed'; p.tickets=[]; p.marks={}; logEvent(game,'player_removed',p.name); }
    else if(action==='setTickets'){
      if(game.status!=='lobby') return {error:'Ticket counts can only change before the game starts'};
      const count=clampInt(raw.count,1,6,p.requestedTickets);
      p.requestedTickets=count;
      if(p.status==='approved') allocateTickets(game,p,count); else p.marks={};
      logEvent(game,'tickets_changed',`${p.name}: ${count} ticket(s)`);
    }
    return {ok:true};
  };
  hostEvent('host:approve',(g,r)=>playerAction(g,r,'approve'));
  hostEvent('host:reject',(g,r)=>playerAction(g,r,'reject'));
  hostEvent('host:block',(g,r)=>playerAction(g,r,'block'));
  hostEvent('host:remove',(g,r)=>playerAction(g,r,'remove'));
  hostEvent('host:setTickets',(g,r)=>playerAction(g,r,'setTickets'));

  hostEvent('host:start',game=>{
    if(game.status==='playing') return {error:'Already playing'};
    if(game.status==='ended') return {error:'Game has ended; create a new game'};
    game.status='playing'; game.startedAt=game.startedAt||nowISO();
    logEvent(game,'game_started','Game started');
    if(game.settings.callingMode==='auto') startAuto(game);
    return {ok:true};
  });
  hostEvent('host:pause',game=>{ if(game.status!=='playing') return {error:'Not playing'};
    game.status='paused'; stopAuto(game); logEvent(game,'game_paused','Paused'); return {ok:true}; });
  hostEvent('host:resume',game=>{ if(game.status!=='paused') return {error:'Not paused'};
    game.status='playing'; logEvent(game,'game_resumed','Resumed');
    if(game.settings.callingMode==='auto') startAuto(game); return {ok:true}; });
  hostEvent('host:end',game=>{ game.status='ended'; game.endedAt=nowISO(); stopAuto(game);
    logEvent(game,'game_ended',`Ended with ${game.called.length} numbers called`);
    emitToGame(game,'notice',{type:'ended',message:'The host has ended the game'}); return {ok:true}; });

  // Call events emit their own state/announcement, so they bypass hostEvent's emit.
  socket.on('host:callNext',(raw,cb)=>{
    raw=raw||{}; const game=getGame(raw.code);
    if(!requireHost(game,raw.hostToken)) return ack(cb,{error:'Host authorisation required'});
    const n=nextRandomNumber(game.called);
    if(n===null) return ack(cb,{error:'All 90 numbers have been called'});
    ack(cb,callNumber(game,n,'random'));
  });
  socket.on('host:callManual',(raw,cb)=>{
    raw=raw||{}; const game=getGame(raw.code);
    if(!requireHost(game,raw.hostToken)) return ack(cb,{error:'Host authorisation required'});
    ack(cb,callNumber(game,parseInt(raw.number,10),'manual'));
  });
  hostEvent('host:undo',game=>{
    if(!game.called.length) return {error:'No number to undo'};
    const n=game.called.pop();
    for(const p of game.players){
      const marks=ensureMarks(p);
      for(const ticketId of Object.keys(marks))
        if(Array.isArray(marks[ticketId])) marks[ticketId]=marks[ticketId].filter(x=>x!==n);
    }
    logEvent(game,'number_undone',`${n} undone`);
    emitToGame(game,'notice',{type:'undo',message:`Number ${n} was undone by the host`});
    return {ok:true,undone:n};
  });
  socket.on('host:repeat',(raw,cb)=>{
    raw=raw||{}; const game=getGame(raw.code);
    if(!requireHost(game,raw.hostToken)) return ack(cb,{error:'Host authorisation required'});
    if(!game.called.length) return ack(cb,{error:'No number called yet'});
    const n=game.called[game.called.length-1];
    emitToGame(game,'numberCalled',{number:n,nickname:NICKNAMES[n],called:game.called,repeat:true});
    ack(cb,{ok:true,number:n});
  });
  hostEvent('host:auto',(game,raw)=>{
    if(raw.enabled){ if(game.status!=='playing') return {error:'Start the game first'};
      game.settings.callingMode='auto';
      if(raw.intervalSec) game.settings.autoIntervalSec=clampInt(raw.intervalSec,3,60,5);
      startAuto(game);
    } else { stopAuto(game); game.settings.callingMode='manual'; }
    logEvent(game,'auto_call',game.autoEnabled?`Auto-call on (${game.settings.autoIntervalSec}s)`:'Auto-call off');
    return {ok:true,autoEnabled:game.autoEnabled};
  });
  hostEvent('host:announce',(game,raw)=>{
    const text=clean(raw.text,200);
    if(!text) return {error:'Announcement is empty'};
    game.announcements.push({text,at:nowISO()});
    logEvent(game,'announcement',text);
    emitToGame(game,'notice',{type:'announcement',message:text});
    return {ok:true};
  });

  socket.on('player:toggleMark',(raw,cb)=>{
    raw=raw||{};
    if(rateLimited('mark:'+ip+':'+String(raw.playerId||''),120)) return ack(cb,{error:'Too many taps; slow down'});
    const game=getGame(raw.code);
    if(!game) return ack(cb,{error:'Game not found'});
    const player=requirePlayer(game,raw.playerId,raw.playerToken);
    if(!player) return ack(cb,{error:'Player authorisation required'});
    if(player.status!=='approved') return ack(cb,{error:'Only approved players can tick numbers'});
    const ticket=player.tickets.find(t=>t.id===raw.ticketId);
    if(!ticket) return ack(cb,{error:'Ticket not found'});
    const number=parseInt(raw.number,10);
    if(!Number.isInteger(number)||!ticket.numbers.includes(number))
      return ack(cb,{error:'That number is not on this ticket'});
    const marks=ensureMarks(player);
    const ticked=new Set(Array.isArray(marks[ticket.id])?marks[ticket.id]:[]);
    let nowTicked;
    if(ticked.has(number)){ ticked.delete(number); nowTicked=false; }
    else {
      if(!game.called.includes(number)) return ack(cb,{error:`${number} hasn't been called yet`});
      ticked.add(number); nowTicked=true;
    }
    marks[ticket.id]=[...ticked].sort((a,b)=>a-b);
    persist(); emitState(game);
    ack(cb,{ok:true,ticketId:ticket.id,number,ticked:nowTicked,
      marks:JSON.parse(JSON.stringify(marks)),state:playerState(game,player)});
  });

  socket.on('player:claim',(raw,cb)=>{
    raw=raw||{};
    if(rateLimited('claim:'+ip,30)) return ack(cb,{error:'Too many claims; slow down'});
    const game=getGame(raw.code);
    if(!game) return ack(cb,{error:'Game not found'});
    const player=requirePlayer(game,raw.playerId,raw.playerToken);
    if(!player) return ack(cb,{error:'Player authorisation required'});
    if(player.status!=='approved') return ack(cb,{error:'Only approved players can claim'});
    const pattern=game.settings.patterns.find(p=>p.id===raw.patternId);
    if(!pattern) return ack(cb,{error:'That pattern is not active in this game'});
    const ticket=player.tickets.find(t=>t.id===raw.ticketId)||player.tickets[0];
    if(!ticket) return ack(cb,{error:'No ticket found'});
    const dup=game.claims.some(c=>c.playerId===player.id&&c.ticketId===ticket.id&&
      c.patternId===pattern.id&&['pending','approved'].includes(c.status));
    if(dup) return ack(cb,{error:'You already have a claim for this pattern on this ticket'});
    const approvedCount=game.claims.filter(c=>c.patternId===pattern.id&&c.status==='approved').length;
    const result=validateClaim(ticket,pattern,game.called,ensureMarks(player)[ticket.id]||[]);
    let valid=result.valid, reason=result.reason;
    if(approvedCount>=pattern.winnersAllowed){ valid=false; reason='This pattern is already closed'; }
    if(pattern.id.startsWith('fullHouse') &&
       game.claims.some(c=>c.ticketId===ticket.id&&c.playerId===player.id&&
         c.patternId.startsWith('fullHouse')&&c.status==='approved')){
      valid=false; reason='This ticket already won a Full House prize';
    }
    const claim={id:token(8),playerId:player.id,playerName:player.name,ticketId:ticket.id,
      patternId:pattern.id,patternName:pattern.name,prize:pattern.prize||'',
      valid,reason,matched:result.matched||[],at:nowISO(),
      status:!valid?'rejected':(game.settings.autoApproveClaims?'approved':'pending'),
      decidedAt:(!valid||game.settings.autoApproveClaims)?nowISO():null};
    game.claims.push(claim);
    logEvent(game,'claim',`${player.name} claimed ${pattern.name} on ${ticket.id}: ${valid?'VALID':'INVALID'} (${reason})`);
    persist(); emitState(game);
    if(claim.status==='approved')
      emitToGame(game,'winner',{playerName:player.name,ticketId:ticket.id,patternName:pattern.name,prize:claim.prize});
    else if(valid)
      emitToGame(game,'notice',{type:'claim',message:`Claim received: ${player.name} — ${pattern.name}`});
    ack(cb,{ok:true,claim,state:playerState(game,player)});
  });

  hostEvent('host:claimDecision',(game,raw)=>{
    const claim=game.claims.find(c=>c.id===raw.claimId);
    if(!claim) return {error:'Claim not found'};
    if(claim.status!=='pending') return {error:'Claim already decided'};
    if(raw.approve){
      if(!claim.valid) return {error:'Cannot approve an invalid claim'};
      const pattern=game.settings.patterns.find(p=>p.id===claim.patternId);
      const approvedCount=game.claims.filter(c=>c.patternId===claim.patternId&&c.status==='approved').length;
      if(pattern&&approvedCount>=pattern.winnersAllowed) return {error:'Pattern already closed'};
      claim.status='approved';
    } else claim.status='rejected';
    claim.decidedAt=nowISO();
    logEvent(game,'claim_decision',`${claim.playerName} ${claim.patternName}: ${claim.status}`);
    if(claim.status==='approved')
      emitToGame(game,'winner',{playerName:claim.playerName,ticketId:claim.ticketId,
        patternName:claim.patternName,prize:claim.prize});
    return {ok:true};
  });

  socket.on('disconnect',()=>{
    for(const c of [...connections]) if(c.socket===socket) connections.delete(c);
    const {code,role,playerId}=socket.data||{};
    if(role==='player'&&code){
      const game=games.get(code);
      const p=game&&game.players.find(x=>x.id===playerId);
      // Only mark offline if no other live socket for this player.
      const still=[...connections].some(c=>c.code===code&&c.playerId===playerId);
      if(p&&!still){ p.connected=false; persist(); emitState(game); }
    }
  });
});

async function main(){
  await store.init();
  const saved=await store.load();
  if(saved&&Array.isArray(saved.games)){
    for(const g of saved.games){ g.autoEnabled=false;
      for(const p of g.players||[]) ensureMarks(p);
      games.set(g.code,g); }
    console.log(`[store] restored ${games.size} game(s)`);
  }
  server.listen(PORT,()=>console.log(`Tambola listening on http://localhost:${PORT}`));
}
if(require.main===module) main().catch(e=>{console.error(e);process.exit(1);});
module.exports={app,server,games,createGame};
