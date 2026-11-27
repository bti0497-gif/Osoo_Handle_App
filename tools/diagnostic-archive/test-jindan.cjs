'use strict';
const fs=require('node:fs'),path=require('node:path'),os=require('node:os'),assert=require('node:assert/strict');
const {collect}=require('./jindan-archive.cjs'),legacy=require('./import-drive-diagnostics.cjs');

// The active tray and its DB are outside this synthetic test. Only inspect diagnostic file metadata.
function productionLogSnapshot() {
 const paths=[['Deojon','Jindan','diagnostics'],['ReportStudio','logs'],['Deojon','Jindan','Wpf','diagnostics']];
 return paths.flatMap(parts=>{
   const base=path.join(process.env.LOCALAPPDATA||os.tmpdir(),...parts);
   function snapshot(folder) {
     return fs.readdirSync(folder,{withFileTypes:true}).flatMap(entry=>{
       const file=path.join(folder,entry.name);
       if(entry.isSymbolicLink())return [];
       if(entry.isDirectory())return snapshot(file);
       const stat=fs.statSync(file);
       return [[parts.join('/'),path.relative(base,file),stat.size,stat.mtimeMs]];
     });
   }
   return fs.existsSync(base)?snapshot(base).sort((a,b)=>a[1].localeCompare(b[1])):[];
 });
}
async function test(source){
 const before=productionLogSnapshot();
 const tmp=fs.mkdtempSync(path.join(os.tmpdir(),'jindan-archive-test-'));
 if(source && fs.statSync(source).isDirectory()) {
   const root=path.join(source,'진단앱로그'),matches=[];
   for(const year of fs.readdirSync(root).filter(n=>/^\d{4}$/.test(n))) {
     for(const month of fs.readdirSync(path.join(root,year)).filter(n=>/^(0[1-9]|1[0-2])$/.test(n))) {
       const folder=path.join(root,year,month);
       for(const name of fs.readdirSync(folder).filter(n=>require('./jindan-archive.cjs').fileName.test(n)))
         matches.push(path.join(folder,name));
     }
   }
   assert.equal(matches.length,1,'expected one closed segment in the fake upload directory');
   source=matches[0];
 }
 const database=path.join(tmp,'diagnostics.db'),destination=path.join(tmp,'reports');
 const db=legacy.openArchiveDatabase(database);
 legacy.persistRecords(db,[{file:{id:'legacy',name:'synthetic_diagnostics.jsonl'},records:legacy.parseJsonl('{"feature_name":"synthetic","result":"ok"}')}],'2026','11');db.close();
 const date=source?path.basename(source).slice(0,10):'2026-11-27',year=date.slice(0,4),month=date.slice(5,7);
 const name=source?path.basename(source):date+'_'+'1'.repeat(32)+'_jindan-diag.jsonl';
 const body=source?fs.readFileSync(source,'utf8'):JSON.stringify({schema:'jindan-diag/1',runId:'00000000-0000-4000-8000-000000000001',time:'2026-11-27T01:00:00Z',elapsedMs:0,seq:1,app:'studio',module:'editor',moduleVersion:'1.0',appVersion:'1.0',event:'process.exit',phase:'failure',code:'WEBVIEW_PROCESS_EXIT',ctx:{processExitCode:3},flow:[{seq:1,event:'document.open',phase:'start'}]});
 const files=[{name,body},{name:date+'_'+'2'.repeat(32)+'_jindan-diag.jsonl',body:'{"schema":"wrong","secret":"DO_NOT_STORE"}\nbroken'},
   {name:'synthetic_diagnostics.jsonl',body:'legacy'}];
 const fixture=path.join(tmp,'files');fs.mkdirSync(fixture);
 for(const file of files)fs.writeFileSync(path.join(fixture,file.name),file.body);
 const deleted=[];
 const options={files,read:async f=>fs.readFileSync(path.join(fixture,f.name)),remove:async f=>{fs.unlinkSync(path.join(fixture,f.name));deleted.push(f.name);},open:()=>legacy.openIsolatedDatabase(database),year,month,reportDir:destination,keep:false};
 fs.writeFileSync(destination,'simulate report-write failure');
 await assert.rejects(collect(options));assert.equal(deleted.length,0);fs.unlinkSync(destination);
 const result=await collect(options);assert.equal(result.selectedFileCount,2);assert.equal(result.insertedEventCount,0);assert.equal(result.mismatches,2);assert.equal(deleted.length,2);
 const report=fs.readFileSync(path.join(destination,'jindan-'+year+'-'+month+'.json'),'utf8');
 assert(fs.existsSync(path.join(fixture,"synthetic_diagnostics.jsonl")));
 assert(!report.includes('DO_NOT_STORE'));const monthly=JSON.parse(report);
 assert(monthly.events>=1);assert(monthly.failures.some(f=>f.flow.length));assert.equal(monthly.mismatches,2);
 const verify=legacy.openIsolatedDatabase(database);
 assert.equal(verify.prepare('SELECT COUNT(*) AS n FROM drive_diagnostic_events').get().n,1);
 verify.close();assert.deepEqual(productionLogSnapshot(),before);console.log(JSON.stringify({source:source?'fake-host-upload':'synthetic',legacyRows:1,events:monthly.events,mismatches:monthly.mismatches,failures:monthly.failures.length,deletedOnlyAfterReport:true}));
}
test(process.argv[2]).catch(e=>{console.error(e);process.exitCode=1;});
