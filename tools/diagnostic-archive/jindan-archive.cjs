'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const fileName = /^(\d{4})-(\d{2})-\d{2}_[a-f0-9]{32}_jindan-diag\.jsonl$/;
const modules = new Set('host studio projects processes photos files tasks board members dashboard report-studio editor worker updater cloud login runtime other'.split(' '));
const events = new Set('app.start app.exit app.failure module.version environment exception process.exit document.open document.save document.import document.export cloud.call page.select item.select editor.command worker.run project.file.export project.file.import project.window project.list project.create project.selected login.window login.submit login.success modules.loaded module.load module.open drive.connect drive.list drive.download board.connect board.list board.comments cloud.disconnect studio.open update.check update.download update.apply update.verify update.rollback upload recovery other'.split(' '));
const phases = new Set(['start','success','failure','cancelled','info','other']);
const reasons = new Set('Unexpected Unresponsive Terminated Crashed LaunchFailed OutOfMemory ProfileDeleted Unknown Normal'.split(' '));
const known = (v, allowed) => allowed.has(v) ? v : 'other';
const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
function classify(line) {
  try {
    const e = JSON.parse(line);
    if (e.schema !== 'jindan-diag/1' || !['host','studio'].includes(e.app) ||
        !phases.has(e.phase) || !Number.isSafeInteger(e.seq) || e.seq < 1 ||
        typeof e.runId !== 'string' || !uuid.test(e.runId) || typeof e.time !== 'string' ||
        !Number.isFinite(Date.parse(e.time)) || typeof e.module !== 'string' || typeof e.event !== 'string' ||
        !Number.isSafeInteger(e.elapsedMs) || e.elapsedMs < 0 || !e.ctx || typeof e.ctx !== 'object' ||
        !(e.flow == null || (Array.isArray(e.flow) && e.flow.every(f=>f && Number.isSafeInteger(f.seq) && phases.has(f.phase)))))
      return null;
    // Store only operational metadata. A malformed line is counted without retaining its body.
    const symbol = v => typeof v === 'string' && /^[a-zA-Z0-9_.-]{1,72}$/.test(v) ? v : 'other';
    const version = v => typeof v==='string' && /^\d+(?:\.\d+){1,3}$/.test(v) ? v : 'unknown';
    return {runId:e.runId,seq:e.seq,time:new Date(e.time).toISOString(),elapsedMs:e.elapsedMs,app:e.app,module:known(e.module,modules),appVersion:version(e.appVersion),moduleVersion:version(e.moduleVersion),
      event:known(e.event,events),phase:e.phase,code:e.code==null?null:symbol(e.code),
      reason:known(e.ctx?.reason,reasons),exitCode:Number.isInteger(e.ctx?.processExitCode)?e.ctx.processExitCode:null,
      flow:(Array.isArray(e.flow)?e.flow:[]).slice(-200).map(f=>({seq:f.seq,event:known(f.event,events),phase:f.phase}))};
  } catch { return null; }
}

async function collect({files,read,remove,open,reportDir,year,month,keep=true}) {
  const selected=files.filter(f=>{const m=fileName.exec(f.name);return m && m[1]===year && m[2]===month;});
  if(!selected.length)return {selectedFileCount:0,insertedEventCount:0,mismatches:0,driveFilesDeleted:0};
  const db=open();let inserted=0,mismatches=0;
  try {
    db.exec(`CREATE TABLE IF NOT EXISTS jindan_diagnostic_events
      (period TEXT NOT NULL, digest TEXT NOT NULL, line_number INTEGER NOT NULL, record_kind TEXT NOT NULL,
       metadata TEXT NOT NULL, PRIMARY KEY(period,digest,line_number));
      CREATE INDEX IF NOT EXISTS jindan_period ON jindan_diagnostic_events(period);`);
    const period=year+'-'+month;
    const add=db.prepare('INSERT OR IGNORE INTO jindan_diagnostic_events VALUES(?,?,?,?,?)');
    for(const file of selected){
      const data=await read(file), digest=crypto.createHash('sha256').update(data).digest('hex');
      const lines=data.toString('utf8').replace(/^\uFEFF/,'').split(/\r?\n/);
      if(lines.length>1 && lines.at(-1)==='')lines.pop();
      db.transaction(()=>{lines.forEach((line,index)=>{
        const metadata=classify(line);
        if(!metadata)mismatches++;
        inserted+=add.run(period,digest,index+1,metadata?'event':'schema-mismatch',JSON.stringify(metadata??{})).changes;
      });})();
    }
    const monthly={events:0,mismatches:0,failuresByVersion:Object.create(null),failureKinds:Object.create(null),abnormalExits:[],failures:[]};
    for(const row of db.prepare('SELECT record_kind,metadata FROM jindan_diagnostic_events WHERE period=? ORDER BY digest,line_number').iterate(period)){
      if(row.record_kind!=='event'){monthly.mismatches++;continue;}
      const e=JSON.parse(row.metadata);monthly.events++;
      if(e.phase==='failure'){
        const key=[e.app,e.appVersion,e.module,e.moduleVersion].join('/');
        monthly.failuresByVersion[key]=(monthly.failuresByVersion[key]??0)+1;
        const code=e.code??'other';monthly.failureKinds[code]=(monthly.failureKinds[code]??0)+1;
        monthly.failures.push(e);
        if(['process.exit','app.failure'].includes(e.event))monthly.abnormalExits.push(e);
      }
    }
    fs.mkdirSync(reportDir,{recursive:true});
    const out=path.join(reportDir,'jindan-'+period+'.json'),tmp=out+'.'+crypto.randomUUID()+'.tmp';
    fs.writeFileSync(tmp,JSON.stringify(monthly,null,2),{flag:'wx'});fs.renameSync(tmp,out);
  } finally {db.close();}
  let deleted=0;
  if(!keep)for(const file of selected){await remove(file);deleted++;}
  return {selectedFileCount:selected.length,insertedEventCount:inserted,mismatches,driveFilesDeleted:deleted};
}

module.exports={collect,fileName};
