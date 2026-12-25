'use strict';
const test=require('node:test');
const assert=require('node:assert');
const {generateTicket,validateClaim,nextRandomNumber,NICKNAMES,COLUMN_RANGES}=require('../server/game');

test('ticket generation: 1000 tickets are authentic and unique',()=>{
  const sigs=new Set();
  for(let i=0;i<1000;i++){
    const t=generateTicket(sigs);
    assert.strictEqual(t.grid.length,3);
    assert.strictEqual(t.numbers.length,15);
    assert.strictEqual(new Set(t.numbers).size,15);
    for(const row of t.grid){
      assert.strictEqual(row.length,9);
      assert.strictEqual(row.filter(n=>n!==null).length,5,'5 numbers per row');
    }
    for(let c=0;c<9;c++){
      const col=[0,1,2].map(r=>t.grid[r][c]).filter(n=>n!==null);
      assert.ok(col.length>=1,`column ${c} has at least one number`);
      const [lo,hi]=COLUMN_RANGES[c];
      for(const n of col) assert.ok(n>=lo&&n<=hi,`${n} in column ${c} range ${lo}-${hi}`);
      assert.deepStrictEqual(col,[...col].sort((a,b)=>a-b),'ascending in column');
    }
  }
  assert.strictEqual(sigs.size,1000,'all tickets unique');
});

test('pattern validation: lines, corners, full house, early five, custom',()=>{
  const grid=[[1,null,21,null,41,null,61,null,81],
              [3,11,null,31,null,51,null,71,null],
              [5,null,25,null,45,null,65,null,90]];
  const ticket={id:'T001',grid,numbers:grid.flat().filter(Boolean)};
  const top=[1,21,41,61,81];
  assert.strictEqual(validateClaim(ticket,{id:'topLine'},top).valid,true);
  assert.strictEqual(validateClaim(ticket,{id:'topLine'},top.slice(0,4)).valid,false);
  assert.strictEqual(validateClaim(ticket,{id:'fourCorners'},[1,81,5,90]).valid,true);
  assert.strictEqual(validateClaim(ticket,{id:'fourCorners'},[1,81,5]).valid,false);
  assert.strictEqual(validateClaim(ticket,{id:'early5'},top).valid,true);
  assert.strictEqual(validateClaim(ticket,{id:'early5'},top.slice(0,4)).valid,false);
  assert.strictEqual(validateClaim(ticket,{id:'early7'},[...top,11,31]).valid,true);
  assert.strictEqual(validateClaim(ticket,{id:'fullHouse'},ticket.numbers).valid,true);
  assert.strictEqual(validateClaim(ticket,{id:'fullHouse'},ticket.numbers.slice(0,14)).valid,false);
  assert.strictEqual(validateClaim(ticket,{id:'star'},[41,3,11,31,51,71,45]).valid,true);
  assert.strictEqual(validateClaim(ticket,{id:'pyramid'},[41,11,31,51,5,25,45,65,90]).valid,true);
  const custom={id:'custom-x',cells:[[0,0],[0,2],[2,8]]};
  assert.strictEqual(validateClaim(ticket,custom,[1,21,90]).valid,true);
  assert.strictEqual(validateClaim(ticket,custom,[1,21]).valid,false);
});

test('manual ticking: claim needs numbers called AND ticked',()=>{
  const grid=[[1,null,21,null,41,null,61,null,81],
              [3,11,null,31,null,51,null,71,null],
              [5,null,25,null,45,null,65,null,90]];
  const ticket={id:'T001',grid,numbers:grid.flat().filter(Boolean)};
  const top=[1,21,41,61,81];
  // called but not ticked -> invalid, told what to tick
  let r=validateClaim(ticket,{id:'topLine'},top,top.slice(0,4));
  assert.strictEqual(r.valid,false);
  assert.match(r.reason,/Tick these called numbers first: 81/);
  // called and ticked -> valid
  assert.strictEqual(validateClaim(ticket,{id:'topLine'},top,top).valid,true);
  // ticked cannot substitute for called
  r=validateClaim(ticket,{id:'topLine'},top.slice(0,4),top);
  assert.strictEqual(r.valid,false);
  assert.match(r.reason,/Missing called numbers: 81/);
  // early five: 5 called, only 4 ticked -> invalid; tick the 5th -> valid
  r=validateClaim(ticket,{id:'early5'},top,top.slice(0,4));
  assert.strictEqual(r.valid,false);
  assert.match(r.reason,/Tick these called numbers first/);
  assert.strictEqual(validateClaim(ticket,{id:'early5'},top,top).valid,true);
  // legacy call without ticked set still validates on called numbers
  assert.strictEqual(validateClaim(ticket,{id:'topLine'},top).valid,true);
});

test('calling never repeats and covers 1-90',()=>{
  const called=[];
  for(let i=0;i<90;i++){ const n=nextRandomNumber(called); assert.ok(n>=1&&n<=90); called.push(n); }
  assert.strictEqual(new Set(called).size,90);
  assert.strictEqual(nextRandomNumber(called),null);
});

test('nicknames cover all 90 numbers including spec examples',()=>{
  for(let n=1;n<=90;n++) assert.ok(NICKNAMES[n],`nickname for ${n}`);
  assert.strictEqual(NICKNAMES[1],"Kelly's Eye");
  assert.strictEqual(NICKNAMES[11],'Legs Eleven');
  assert.strictEqual(NICKNAMES[22],'Two Little Ducks');
  assert.strictEqual(NICKNAMES[88],'Two Fat Ladies');
  assert.strictEqual(NICKNAMES[90],'Top of the House');
});
