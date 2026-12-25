'use strict';
const crypto = require('crypto');

const NICKNAMES = {
  1:"Kelly's Eye",2:'One Little Duck',3:'Cup of Tea',4:'Knock at the Door',5:'Man Alive',
  6:'Half a Dozen',7:'Lucky Seven',8:'Garden Gate',9:"Doctor's Orders",10:"Prime Minister's Den",
  11:'Legs Eleven',12:'One Dozen',13:'Unlucky for Some',14:'Valentine\'s Day',15:'Young and Keen',
  16:'Sweet Sixteen',17:'Dancing Queen',18:'Coming of Age',19:'Goodbye Teens',20:'One Score',
  21:'Key of the Door',22:'Two Little Ducks',23:'Thee and Me',24:'Two Dozen',25:'Duck and Dive',
  26:'Pick and Mix',27:'Gateway to Heaven',28:'In a State',29:'Rise and Shine',30:'Dirty Gertie',
  31:'Get Up and Run',32:'Buckle My Shoe',33:'All the Threes',34:'Ask for More',35:'Jump and Jive',
  36:'Three Dozen',37:'More than Eleven',38:'Christmas Cake',39:'Steps',40:'Life Begins',
  41:'Time for Fun',42:'Winnie the Pooh',43:'Down on Your Knees',44:'All the Fours',45:'Halfway There',
  46:'Up to Tricks',47:'Four and Seven',48:'Four Dozen',49:'PC (Police Constable)',50:'Half a Century',
  51:'Tweak of the Thumb',52:'Danny La Rue',53:'Stuck in a Tree',54:'Clean the Floor',55:'All the Fives',
  56:'Was She Worth It?',57:'Heinz Varieties',58:'Make Them Wait',59:'Brighton Line',60:'Five Dozen',
  61:"Baker's Bun",62:'Turn on the Screw',63:'Tickle Me',64:'Red Raw',65:'Old Age Pension',
  66:'Clickety Click',67:'Made in Heaven',68:'Saving Grace',69:'Any Way Round',70:'Three Score and Ten',
  71:'Bang on the Drum',72:'Six Dozen',73:'Queen Bee',74:'Hit the Floor',75:'Strive and Strive',
  76:'Trombones',77:'Sunset Strip',78:'Heaven\'s Gate',79:'One More Time',80:'Eight and Blank',
  81:'Stop and Run',82:'Straight on Through',83:'Time for Tea',84:'Seven Dozen',85:'Staying Alive',
  86:'Between the Sticks',87:'Torquay in Devon',88:'Two Fat Ladies',89:'Nearly There',90:'Top of the House'
};

const COLUMN_RANGES = [[1,9],[10,19],[20,29],[30,39],[40,49],[50,59],[60,69],[70,79],[80,90]];

const STANDARD_PATTERNS = [
  { id:'early5', name:'Early Five', description:'First five numbers marked on a ticket' },
  { id:'early7', name:'Early Seven', description:'First seven numbers marked on a ticket' },
  { id:'topLine', name:'Top Line', description:'All five numbers in the top row' },
  { id:'middleLine', name:'Middle Line', description:'All five numbers in the middle row' },
  { id:'bottomLine', name:'Bottom Line', description:'All five numbers in the bottom row' },
  { id:'fourCorners', name:'Four Corners', description:'First and last numbers of top and bottom rows' },
  { id:'star', name:'Star', description:'Whole middle row plus the middle number of top and bottom rows' },
  { id:'pyramid', name:'Pyramid', description:'Middle of top row, middle three of middle row, whole bottom row' },
  { id:'fullHouse', name:'Full House', description:'All 15 numbers marked' },
  { id:'fullHouse2', name:'Second Full House', description:'All 15 numbers marked (second prize slot)' },
  { id:'fullHouse3', name:'Third Full House', description:'All 15 numbers marked (third prize slot)' },
];

function randInt(n){ return crypto.randomInt(n); }
function shuffle(a){ const x=[...a]; for(let i=x.length-1;i>0;i--){const j=randInt(i+1);[x[i],x[j]]=[x[j],x[i]];} return x; }
function token(bytes=24){ return crypto.randomBytes(bytes).toString('base64url'); }
function hashToken(t){ return crypto.createHash('sha256').update(String(t)).digest('hex'); }
function tokenMatches(t, hash){
  if(!t || !hash) return false;
  const a = Buffer.from(hashToken(t)); const b = Buffer.from(hash);
  return a.length===b.length && crypto.timingSafeEqual(a,b);
}
function roomCode(){
  const chars='ABCDEFGHJKMNPQRSTUVWXYZ23456789';
  return Array.from({length:6},()=>chars[randInt(chars.length)]).join('');
}

function generateTicket(existingSignatures=new Set()){
  for(let attempt=0; attempt<500; attempt++){
    // Mask: each row picks 5 of 9 columns; every column must have >=1 number.
    let mask=null;
    for(let m=0;m<2000;m++){
      const rows=[0,1,2].map(()=>{ const cols=shuffle([0,1,2,3,4,5,6,7,8]).slice(0,5); const r=Array(9).fill(false); cols.forEach(c=>r[c]=true); return r; });
      const colCounts=Array.from({length:9},(_,c)=>rows.filter(r=>r[c]).length);
      if(colCounts.every(c=>c>=1)){ mask=rows; break; }
    }
    if(!mask) continue;
    const grid=[Array(9).fill(null),Array(9).fill(null),Array(9).fill(null)];
    for(let c=0;c<9;c++){
      const [lo,hi]=COLUMN_RANGES[c];
      const pool=shuffle(Array.from({length:hi-lo+1},(_,i)=>lo+i));
      const rowsWith=[0,1,2].filter(r=>mask[r][c]);
      const nums=pool.slice(0,rowsWith.length).sort((a,b)=>a-b);
      rowsWith.forEach((r,i)=>{ grid[r][c]=nums[i]; });
    }
    const sig=JSON.stringify(grid);
    if(existingSignatures.has(sig)) continue;
    existingSignatures.add(sig);
    const numbers=grid.flat().filter(n=>n!==null).sort((a,b)=>a-b);
    return { grid, numbers };
  }
  throw new Error('Could not generate a unique ticket');
}

function rowNumbers(ticket,row){ return ticket.grid[row].filter(n=>n!==null); }

/** Numbers a pattern requires on this ticket (for early5/7, returns marked subset logic separately). */
function patternRequiredNumbers(ticket, pattern){
  const id = pattern.id;
  if(id==='topLine') return rowNumbers(ticket,0);
  if(id==='middleLine') return rowNumbers(ticket,1);
  if(id==='bottomLine') return rowNumbers(ticket,2);
  if(id==='fourCorners'){
    const t=rowNumbers(ticket,0), b=rowNumbers(ticket,2);
    return [t[0],t[t.length-1],b[0],b[b.length-1]];
  }
  if(id==='star'){
    const t=rowNumbers(ticket,0), m=rowNumbers(ticket,1), b=rowNumbers(ticket,2);
    return [...new Set([t[2],...m,b[2]])];
  }
  if(id==='pyramid'){
    const t=rowNumbers(ticket,0), m=rowNumbers(ticket,1), b=rowNumbers(ticket,2);
    return [...new Set([t[2],m[1],m[2],m[3],...b])];
  }
  if(id.startsWith('fullHouse')) return [...ticket.numbers];
  if(id.startsWith('custom') && Array.isArray(pattern.cells)){
    const nums=[];
    for(const [r,c] of pattern.cells){
      const v=ticket.grid[r] && ticket.grid[r][c];
      if(v!==null && v!==undefined) nums.push(v);
    }
    return [...new Set(nums)];
  }
  return [];
}

/**
 * Validate a claim. Returns {valid, reason, matched, required}.
 * When tickedNumbers is provided (manual ticking), a number only counts if
 * it has been called AND the player has ticked it on this ticket. Omitting
 * tickedNumbers keeps the legacy called-only behaviour.
 */
function validateClaim(ticket, pattern, calledNumbers, tickedNumbers){
  const called=new Set(calledNumbers);
  const ticked=tickedNumbers===undefined||tickedNumbers===null ? null : new Set(tickedNumbers);
  const counts=n=>called.has(n) && (!ticked || ticked.has(n));
  const marked=ticket.numbers.filter(counts);
  if(pattern.id==='early5' || pattern.id==='early7'){
    const need=pattern.id==='early5'?5:7;
    if(marked.length>=need)
      return { valid:true, matched:marked.slice(0,need), requiredCount:need, reason:'Pattern complete' };
    const calledOnTicket=ticket.numbers.filter(n=>called.has(n));
    if(ticked && calledOnTicket.length>=need){
      const unticked=calledOnTicket.filter(n=>!ticked.has(n));
      return { valid:false, matched:marked, requiredCount:need, unticked,
        reason:`Tick these called numbers first: ${unticked.join(', ')}` };
    }
    return { valid:false, matched:marked, requiredCount:need,
      reason:`Only ${calledOnTicket.length} of ${need} numbers marked` };
  }
  const required=patternRequiredNumbers(ticket,pattern);
  if(required.length===0) return {valid:false,matched:[],required,reason:'This ticket has no numbers in the custom pattern cells'};
  if(pattern.id.startsWith('custom') && required.length<3)
    return {valid:false,matched:[],required,reason:'This ticket has fewer than 3 numbers in the custom pattern cells'};
  const matched=required.filter(counts);
  const missing=required.filter(n=>!called.has(n));
  const unticked=ticked ? required.filter(n=>called.has(n)&&!ticked.has(n)) : [];
  if(missing.length)
    return { valid:false, matched, required, missing, unticked,
      reason:`Missing called numbers: ${missing.join(', ')}` };
  if(unticked.length)
    return { valid:false, matched, required, missing, unticked,
      reason:`Tick these called numbers first: ${unticked.join(', ')}` };
  return { valid:true, matched, required, missing, unticked, reason:'Pattern complete' };
}

function nextRandomNumber(calledNumbers){
  const called=new Set(calledNumbers);
  const remaining=[];
  for(let n=1;n<=90;n++) if(!called.has(n)) remaining.push(n);
  if(!remaining.length) return null;
  return remaining[randInt(remaining.length)];
}

module.exports={ NICKNAMES, COLUMN_RANGES, STANDARD_PATTERNS, generateTicket, validateClaim,
  patternRequiredNumbers, nextRandomNumber, token, hashToken, tokenMatches, roomCode, shuffle };
