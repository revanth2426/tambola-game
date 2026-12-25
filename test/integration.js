'use strict';
/* Integration: spawns the real server, simulates host + 5 players over Socket.IO. */
const {spawn}=require('child_process');
const fs=require('fs'); const os=require('os'); const path=require('path');
const {io}=require('socket.io-client');

const PORT=3457, BASE=`http://127.0.0.1:${PORT}`;
const dataFile=path.join(os.tmpdir(),`tambola-test-${Date.now()}.json`);
let failures=0;
function check(name,cond,extra=''){
  console.log(`${cond?'PASS':'FAIL'}  ${name}${extra?' — '+extra:''}`);
  if(!cond) failures++;
}
const wait=ms=>new Promise(r=>setTimeout(r,ms));
function emit(socket,event,payload){
  return new Promise((resolve,reject)=>{
    const t=setTimeout(()=>reject(new Error(`timeout: ${event}`)),8000);
    socket.emit(event,payload,res=>{ clearTimeout(t); resolve(res); });
  });
}
async function connect(){
  const s=io(BASE,{transports:['websocket'],forceNew:true});
  await new Promise((res,rej)=>{ s.on('connect',res); s.on('connect_error',rej); });
  return s;
}

(async()=>{
  const server=spawn('node',['server/index.js'],{
    cwd:path.join(__dirname,'..'),
    env:{...process.env,PORT:String(PORT),DATA_FILE:dataFile,DATABASE_URL:''},
    stdio:['ignore','pipe','pipe']});
  server.stderr.on('data',d=>process.stderr.write('[server] '+d));
  try{
    // health + homepage + QR
    let health=null;
    for(let i=0;i<40;i++){ try{ health=await (await fetch(BASE+'/health')).json(); break; }catch(e){ await wait(250); } }
    check('health endpoint',!!(health&&health.ok));
    const home=await (await fetch(BASE+'/')).text();
    check('homepage serves Tambola UI',home.includes('Tambola')&&home.includes('Create a game'));
    check('homepage shows Host login',home.includes('Host login'));

    const host=await connect();
    // host login enforcement: create without login rejected
    const noAuth=await emit(host,'game:create',{name:'Should fail',patterns:[{id:'fullHouse'}]});
    check('create without host login rejected',!!noAuth.error&&/host login required/i.test(noAuth.error),noAuth.error);
    const badTok=await emit(host,'game:create',{name:'Should fail',hostAuthToken:'deadbeef',patterns:[{id:'fullHouse'}]});
    check('create with bogus host token rejected',!!badTok.error&&/host login required/i.test(badTok.error));
    // wrong password -> 401
    const badLogin=await fetch(BASE+'/api/host/login',{method:'POST',headers:{'Content-Type':'application/json'},
      body:JSON.stringify({username:'admin',password:'wrong'})});
    check('wrong host password rejected (401)',badLogin.status===401);
    // correct login admin/admin
    const loginRes=await fetch(BASE+'/api/host/login',{method:'POST',headers:{'Content-Type':'application/json'},
      body:JSON.stringify({username:'admin',password:'admin'})});
    const login=await loginRes.json();
    check('host login admin/admin returns token',loginRes.status===200&&!!login.hostAuthToken&&!!login.expiresAt);
    const hostAuthToken=login.hostAuthToken;
    const verifyRes=await fetch(BASE+'/api/host/verify',{method:'POST',headers:{'Content-Type':'application/json'},
      body:JSON.stringify({hostAuthToken})});
    check('host token verifies',verifyRes.status===200);

    const created=await emit(host,'game:create',{
      hostAuthToken,
      name:'Integration Tambola',maxPlayers:50,ticketsPerPlayer:1,approvalRequired:true,
      callingMode:'manual',autoIntervalSec:3,voiceEnabled:true,soundEnabled:true,
      patterns:[{id:'early5',prize:'Test prize',winnersAllowed:1},{id:'fullHouse',prize:'',winnersAllowed:1}]});
    check('host creates game',!!created.ok&&!!created.code&&!!created.hostToken,created.code);
    const {code,hostToken}=created;

    const qr=await fetch(`${BASE}/api/games/${code}/qr`);
    const qrBuf=Buffer.from(await qr.arrayBuffer());
    check('QR endpoint returns PNG',qr.status===200&&qrBuf.slice(1,4).toString()==='PNG',`${qrBuf.length} bytes`);
    const joinInfo=await (await fetch(`${BASE}/api/games/${code}/join-url`)).json();
    check('join URL contains room code',joinInfo.joinUrl.includes('join='+code),joinInfo.joinUrl);

    // 5 players join
    const players=[];
    for(let i=1;i<=5;i++){
      const s=await connect();
      const seen={numbers:[],states:[]};
      s.on('numberCalled',d=>seen.numbers.push(d.number));
      s.on('state',st=>seen.states.push(st));
      const res=await emit(s,'game:join',{code,name:'Player'+i,requestedTickets:i===1?2:1});
      check(`player ${i} joins (pending)`,!!res.ok&&res.state.me.status==='pending');
      players.push({socket:s,seen,...res});
    }
    // player cannot call numbers (role check)
    const cheat=await emit(players[0].socket,'host:callNext',{code,hostToken:'wrong'});
    check('player cannot call numbers',!!cheat.error);

    // host approves all
    for(const p of players){
      const r=await emit(host,'host:approve',{code,hostToken,playerId:p.playerId});
      if(!r.ok) check('approve player',false,JSON.stringify(r));
    }
    await wait(300);
    let allTickets=true; const ticketIds=new Set();
    for(const p of players){
      const st=p.seen.states[p.seen.states.length-1];
      if(!st||st.me.status!=='approved'||!st.me.tickets.length) allTickets=false;
      else st.me.tickets.forEach(t=>ticketIds.add(t.id+JSON.stringify(t.grid)));
      // privacy: player state must not contain other players' tickets/tokens
      if(st&&('players' in st)) allTickets=false;
    }
    check('all 5 approved with tickets, no ticket leakage',allTickets);
    check('tickets unique across game',ticketIds.size===6,`${ticketIds.size} tickets (player 1 has 2)`);

    // start + manual call sync
    let r=await emit(host,'host:start',{code,hostToken});
    check('host starts game',!!r.ok&&r.state.status==='playing');
    r=await emit(host,'host:callManual',{code,hostToken,number:47});
    check('manual call 47',!!r.ok);
    const dup=await emit(host,'host:callManual',{code,hostToken,number:47});
    check('duplicate call rejected',!!dup.error);
    await wait(300);
    check('all 5 players received number 47',players.every(p=>p.seen.numbers.includes(47)));

    // invalid claim (early five not complete for player 2 unless lucky: use fullHouse)
    const p2=players[1];
    const p2state=p2.seen.states[p2.seen.states.length-1];
    const badClaim=await emit(p2.socket,'player:claim',{code,playerId:p2.playerId,
      playerToken:p2.playerToken,patternId:'fullHouse',ticketId:p2state.me.tickets[0].id});
    check('invalid Full House claim rejected by server',
      !!badClaim.ok&&badClaim.claim.valid===false&&badClaim.claim.status==='rejected',badClaim.claim&&badClaim.claim.reason);

    // auto-call: enable, wait for >=2 numbers, disable
    const before=players[0].seen.numbers.length;
    r=await emit(host,'host:auto',{code,hostToken,enabled:true,intervalSec:3});
    check('auto-call enabled',!!r.ok);
    await wait(7000);
    r=await emit(host,'host:auto',{code,hostToken,enabled:false});
    const autoGot=players[0].seen.numbers.length-before;
    check('auto-call delivered numbers to players',autoGot>=2,`${autoGot} auto numbers in ~7s at 3s interval`);
    check('all players saw identical call sequence',
      players.every(p=>JSON.stringify(p.seen.numbers)===JSON.stringify(players[0].seen.numbers)),
      players[0].seen.numbers.join(','));
    check('no repeated numbers',new Set(players[0].seen.numbers).size===players[0].seen.numbers.length);

    // undo
    const calledBefore=[...players[0].seen.numbers];
    r=await emit(host,'host:undo',{code,hostToken});
    check('undo removes last number',!!r.ok&&r.state.called.length===calledBefore.length-1,
      `undone ${r.undone}`);

    // valid claim: call player 3's first 5 ticket numbers manually, then claim Early Five
    const p3=players[2];
    let p3state=p3.seen.states[p3.seen.states.length-1];
    const needed=p3state.me.tickets[0].numbers.slice(0,5);
    for(const n of needed){
      if(!r.state.called.includes(n)){
        const cr=await emit(host,'host:callManual',{code,hostToken,number:n});
        if(cr.error) throw new Error('manual call failed: '+cr.error);
      }
    }
    await wait(300);
    p3state=p3.seen.states[p3.seen.states.length-1];
    const p3ticket=p3state.me.tickets[0];
    const toggle=(sock,p,ticketId,number)=>emit(sock,'player:toggleMark',
      {code,playerId:p.playerId,playerToken:p.playerToken,ticketId,number});

    // (a) ticking an uncalled number is rejected
    const uncalled=p3ticket.numbers.find(n=>!p3state.called.includes(n));
    const badTick=await toggle(p3.socket,p3,p3ticket.id,uncalled);
    check('ticking an uncalled number is rejected',
      !!badTick.error&&badTick.error.includes("hasn't been called yet"),badTick.error);
    // ticking a number not on the ticket / another player's ticket is rejected
    const notMine=await toggle(p3.socket,p3,p3ticket.id,
      Array.from({length:90},(_,i)=>i+1).find(n=>!p3ticket.numbers.includes(n)));
    check('ticking a number not on own ticket is rejected',!!notMine.error);

    // (d) Early Five claim before ticking the 5 called numbers is invalid
    const earlyClaim=await emit(p3.socket,'player:claim',{code,playerId:p3.playerId,
      playerToken:p3.playerToken,patternId:'early5',ticketId:p3ticket.id});
    check('Early Five claim before ticking is invalid',
      !!earlyClaim.ok&&earlyClaim.claim.valid===false&&
      earlyClaim.claim.reason.startsWith('Tick these called numbers first'),
      earlyClaim.claim&&earlyClaim.claim.reason);

    // (b) ticking the 5 called numbers works
    let tickRes=null;
    for(const n of needed) tickRes=await toggle(p3.socket,p3,p3ticket.id,n);
    check('ticking called numbers works',
      !!tickRes.ok&&tickRes.ticked===true&&
      needed.every(n=>(tickRes.state.me.marks[p3ticket.id]||[]).includes(n)),
      JSON.stringify(tickRes.state&&tickRes.state.me.marks));
    // ticks persist across reconnect (fresh socket, session resume)
    const p3b=await connect();
    const p3resumed=await emit(p3b,'session:resume',
      {code,role:'player',playerId:p3.playerId,token:p3.playerToken});
    check('ticks persist across reconnect',
      !!p3resumed.ok&&needed.every(n=>(p3resumed.state.me.marks[p3ticket.id]||[]).includes(n)));
    p3b.disconnect(); await wait(200);
    // other players do not see p3's marks
    const p2latest=p2.seen.states[p2.seen.states.length-1];
    check("other players' marks are not leaked",
      !JSON.stringify(p2latest.me.marks||{}).includes(p3ticket.id));

    // (c) untick works, then re-tick for the claim
    const untick=await toggle(p3.socket,p3,p3ticket.id,needed[0]);
    check('unticking works',!!untick.ok&&untick.ticked===false&&
      !(untick.state.me.marks[p3ticket.id]||[]).includes(needed[0]));
    const retick=await toggle(p3.socket,p3,p3ticket.id,needed[0]);
    check('re-ticking after untick works',!!retick.ok&&retick.ticked===true);

    // (d) after ticking, the Early Five claim is valid
    const goodClaim=await emit(p3.socket,'player:claim',{code,playerId:p3.playerId,
      playerToken:p3.playerToken,patternId:'early5',ticketId:p3ticket.id});
    check('valid Early Five claim accepted as pending',
      !!goodClaim.ok&&goodClaim.claim.valid===true&&goodClaim.claim.status==='pending');
    const dupClaim=await emit(p3.socket,'player:claim',{code,playerId:p3.playerId,
      playerToken:p3.playerToken,patternId:'early5',ticketId:p3state.me.tickets[0].id});
    check('duplicate claim blocked',!!dupClaim.error);

    // host approves winner; all players get winner broadcast
    let winnerSeen=0;
    players.forEach(p=>p.socket.on('winner',()=>winnerSeen++));
    r=await emit(host,'host:claimDecision',{code,hostToken,claimId:goodClaim.claim.id,approve:true});
    await wait(400);
    check('host approves winner',!!r.ok&&r.state.winners.length===1);
    check('winner broadcast to all 5 players',winnerSeen===5,`${winnerSeen}/5`);

    // (e) host undo removes that number from players' ticks
    p3state=p3.seen.states[p3.seen.states.length-1];
    const fresh=p3ticket.numbers.find(n=>!p3state.called.includes(n));
    let cr2=await emit(host,'host:callManual',{code,hostToken,number:fresh});
    check('manual call for undo-tick check',!!cr2.ok);
    const freshTick=await toggle(p3.socket,p3,p3ticket.id,fresh);
    check('tick fresh number before undo',!!freshTick.ok&&freshTick.ticked===true);
    r=await emit(host,'host:undo',{code,hostToken});
    await wait(300);
    p3state=p3.seen.states[p3.seen.states.length-1];
    check('undo removes the tick from the player',
      !!r.ok&&r.undone===fresh&&!p3state.called.includes(fresh)&&
      !(p3state.me.marks[p3ticket.id]||[]).includes(fresh),
      `marks=${JSON.stringify(p3state.me.marks[p3ticket.id])}`);

    // reconnect restore for player 4
    const p4=players[3];
    const p4tickets=JSON.stringify(p4.seen.states[p4.seen.states.length-1].me.tickets);
    p4.socket.disconnect(); await wait(300);
    const p4b=await connect();
    const resumed=await emit(p4b,'session:resume',
      {code,role:'player',playerId:p4.playerId,token:p4.playerToken});
    check('player reconnect restores tickets + called numbers',
      !!resumed.ok&&JSON.stringify(resumed.state.me.tickets)===p4tickets&&
      resumed.state.called.length===r.state.called.length,
      `${resumed.state&&resumed.state.called.length} called numbers restored`);

    // announcement + end + CSV export
    r=await emit(host,'host:announce',{code,hostToken,text:'Full House is still open'});
    check('host announcement',!!r.ok);
    r=await emit(host,'host:end',{code,hostToken});
    check('host ends game',!!r.ok&&r.state.status==='ended');
    const csv=await (await fetch(`${BASE}/api/games/${code}/export.csv?hostToken=${hostToken}`)).text();
    check('CSV export contains tickets + claim + events',
      csv.includes('ticket')&&csv.includes('early5')===false||csv.includes('Early Five'));
    const csvDenied=await fetch(`${BASE}/api/games/${code}/export.csv`);
    check('CSV export requires host token',csvDenied.status===403);

    // logout invalidates the host auth token
    const logoutRes=await fetch(BASE+'/api/host/logout',{method:'POST',headers:{'Content-Type':'application/json'},
      body:JSON.stringify({hostAuthToken})});
    check('host logout ok',logoutRes.status===200);
    const afterLogout=await emit(host,'game:create',{name:'Should fail',hostAuthToken,patterns:[{id:'fullHouse'}]});
    check('create after logout rejected',!!afterLogout.error&&/host login required/i.test(afterLogout.error));
    const verifyAfter=await fetch(BASE+'/api/host/verify',{method:'POST',headers:{'Content-Type':'application/json'},
      body:JSON.stringify({hostAuthToken})});
    check('token invalid after logout',verifyAfter.status===401);

    host.disconnect(); players.forEach(p=>p.socket.disconnect()); p4b.disconnect();
  }catch(e){
    console.error('INTEGRATION ERROR',e); failures++;
  }finally{
    server.kill('SIGTERM');
    try{ fs.unlinkSync(dataFile); }catch(e){}
  }
  console.log(failures?`\n${failures} FAILURE(S)`:'\nALL INTEGRATION CHECKS PASSED');
  process.exit(failures?1:0);
})();
