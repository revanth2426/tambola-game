'use strict';
const fs=require('fs');
const path=require('path');

/**
 * Persistence: Postgres snapshot when DATABASE_URL is set, else local JSON file.
 * On Render free tier the filesystem is ephemeral and free Postgres expires
 * after 30 days — see README. A snapshot of all games is stored as one JSONB row;
 * this is deliberate: single-instance, server-authoritative, simple to upgrade.
 */
class Store{
  constructor(){
    this.databaseUrl=process.env.DATABASE_URL||'';
    this.file=process.env.DATA_FILE||path.join(__dirname,'..','data','state.json');
    this.pool=null; this.timer=null; this.pending=null; this.saving=false;
  }
  async init(){
    if(this.databaseUrl){
      const {Pool}=require('pg');
      this.pool=new Pool({connectionString:this.databaseUrl,
        ssl: /localhost|127\.0\.0\.1/.test(this.databaseUrl)?false:{rejectUnauthorized:false}});
      await this.pool.query(`CREATE TABLE IF NOT EXISTS tambola_state(
        id INT PRIMARY KEY, data JSONB NOT NULL, updated_at TIMESTAMPTZ NOT NULL DEFAULT now())`);
      console.log('[store] using Postgres persistence');
    } else {
      fs.mkdirSync(path.dirname(this.file),{recursive:true});
      console.log('[store] using local JSON persistence at',this.file);
    }
  }
  async load(){
    try{
      if(this.pool){
        const r=await this.pool.query('SELECT data FROM tambola_state WHERE id=1');
        return r.rows[0]?r.rows[0].data:null;
      }
      if(fs.existsSync(this.file)) return JSON.parse(fs.readFileSync(this.file,'utf8'));
    }catch(e){ console.error('[store] load failed:',e.message); }
    return null;
  }
  save(snapshot){
    this.pending=snapshot;
    if(this.timer) return;
    this.timer=setTimeout(()=>{ this.timer=null; this.flush().catch(e=>console.error('[store] save failed:',e.message)); },250);
  }
  async flush(){
    if(!this.pending || this.saving) return;
    const data=this.pending; this.pending=null; this.saving=true;
    try{
      if(this.pool){
        await this.pool.query(
          `INSERT INTO tambola_state(id,data,updated_at) VALUES(1,$1,now())
           ON CONFLICT(id) DO UPDATE SET data=EXCLUDED.data, updated_at=now()`,
          [JSON.stringify(data)]);
      } else {
        const tmp=this.file+'.tmp';
        fs.writeFileSync(tmp,JSON.stringify(data));
        fs.renameSync(tmp,this.file);
      }
    } finally { this.saving=false; if(this.pending) this.save(this.pending); }
  }
}
module.exports={Store};
