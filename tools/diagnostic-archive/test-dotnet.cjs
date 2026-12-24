// Exercise the tray entry point with a synthetic Drive and an isolated pre-upgrade database.
'use strict';
const fs=require('node:fs'), path=require('node:path'), os=require('node:os'), assert=require('node:assert/strict');
const tmp=fs.mkdtempSync(path.join(os.tmpdir(),'osoo-dotnet-archive-'));
const rel=path.join('diagnostic-analysis','collector-runtime','node-'+process.versions.node,'node_modules','better-sqlite3');
const sqlite=path.join(process.env.APPDATA,'Osoo_Handle_App',rel);
process.env.JINDAN_ARCHIVE_FIXTURE_ROOT=tmp;
const mod=path.join(tmp,rel);
fs.mkdirSync(mod,{recursive:true});
fs.writeFileSync(path.join(mod,'index.js'),'module.exports=require('+JSON.stringify(sqlite)+');');
const batch='a'.repeat(32),site='A'.repeat(24);
const body=['LoginReady','LocalSaveFailed'].map((action,i)=>JSON.stringify({
  id:i+1,created_at:'2026-12-31T07:00:00Z',level:i?'error':'info',area:'dotnet',action,
  result:i?'failed':'ok',message:action,details:{batch_id:batch,day:'2026-12-31',count:i?100:1,
  first:'2026-12-31T16:00:00+09:00',last:'2026-12-31T16:00:00+09:00',total_ms:i?0:714},
  site_id:site,site_name:'',app_version:'2.0.1',machine:'b'.repeat(32),runtime:'dotnet'
})).join('\n')+'\n';
const folder=(name,id)=>({name,id,mimeType:'application/vnd.google-apps.folder'});
const dot={id:'dot',name:'2026-12-31_'+batch+'_diagnostics.jsonl',mimeType:'application/jsonl'};
const legacy={id:'old',name:'test_diagnostics.jsonl',mimeType:'application/jsonl'};
const tree={root:[folder('2026','a'),folder('2027','b'),folder('other','invalid')],
  a:[folder('12','dec')],b:[folder('01','jan'),folder('02','feb')],
  dec:[dot], jan:[legacy,{name:'ignored.jsonl',id:'bad'}],feb:[dot]};
let raw=body;
const drive={files:{
  list:async x=>({data:{files:tree[x.q.split("'")[1]]}}),
  get:async({fileId})=>({data:fileId==='old'?JSON.stringify({runtime:'node',site_name:'fixture',
    level:'warn',result:'failed',details:{count:999}}):raw}),
  delete:async()=>{throw Error('Unexpected deletion');}
}};
function stub(name,exports){const id=require.resolve(name);require.cache[id]={id,filename:id,loaded:true,exports};}
stub('../../server/config/runtimeConfig.cjs',{APP_DATA_ROOT:tmp});
stub('../../server/services/driveService.cjs',{isDriveConfigured:()=>true,getDriveClient:()=>drive,
  getDriveRootFolderId:()=>'fake',findFolderPath:async(_,parts)=>parts[0]==='앱진단로그'?{id:'root'}:null});
const m=require('./import-drive-diagnostics.cjs');
const {main}=require('./collect-both.cjs');
const run=()=>main(['--year','2027','--month','01','--include-backlog','--exit-if-empty','--keep-drive-files']);
async function test(){
  let db=m.openIsolatedDatabase(m.ARCHIVE_DB_PATH);
  const schema=fs.readFileSync(path.join(__dirname,'import-drive-diagnostics.cjs'),'utf8').match(/db\.exec\(`([\s\S]*?)`\)/)[1];
  db.exec(schema);
  db.exec("INSERT INTO drive_diagnostic_events(drive_file_id,source_file_name,source_year,source_month,line_number,message) VALUES ('before','legacy','2025','12',1,'preserved')");
  db.close();
  const r=await run();
  assert.deepEqual([r.wastewater.failed,r.wastewater.files,r.wastewater.records,r.wastewater.events],[false,2,3,102]);
  const report=JSON.parse(fs.readFileSync(r.wastewater.reportPath,'utf8'));
  assert.equal(report.monthly.byRuntime.electron,1);
  db=m.openArchiveDatabase();
  assert.equal(db.prepare('SELECT message FROM drive_diagnostic_events WHERE id=1').get().message,'preserved');
  assert.equal(db.prepare("SELECT sum(occurrence_count) n FROM drive_diagnostic_events WHERE runtime='dotnet'").get().n,101);
  assert.equal(db.prepare("SELECT total_ms t FROM drive_diagnostic_events WHERE action='LoginReady'").get().t,714);
  db.prepare('INSERT INTO diagnostic_site_aliases VALUES (?,?)').run(site,'테스트 현장');
  db.close();
  const opts={...m.parseArgs(['--year','2026','--month','12','--keep-drive-files']),archiveFolder:{id:'dec'}};
  assert.equal((await m.run({...opts,site:'테스트 현장',listOnly:true})).selectedFileCount,1);
  assert.equal((await m.run({...opts,site:site,listOnly:true})).selectedFileCount,1);
  assert.equal((await m.run({...opts,site:'다른 현장',listOnly:true})).selectedFileCount,0);
  const {monthly}=await m.run(opts);
  assert.equal(monthly.issueCount,100);
  assert.equal(monthly.bySite['테스트 현장'],101);
  assert.equal(monthly.issuesByRuntime.dotnet,100);
  assert.equal(monthly.issueRecordCount,1);
  dot.id='different-drive-id';
  assert.equal((await run()).wastewater.events,0);
  raw=body.replace('"count":100','"count":101');
  await assert.rejects(m.run(opts),/Conflicting/);
  raw='broken';
  await assert.rejects(m.run(opts),/Incomplete/);
  db=m.openArchiveDatabase();
  assert.equal(db.prepare('SELECT count(*) n FROM drive_diagnostic_events').get().n,4);
  assert.equal(db.pragma('quick_check',{simple:true}),'ok');
  db.close();
  console.log('PASS: migration, December backlog in January, Electron + .NET, aliases, aggregate counts, duplicate IDs, conflicts, malformed input.');
}
test().catch(e=>{console.error(e);process.exitCode=1;});
