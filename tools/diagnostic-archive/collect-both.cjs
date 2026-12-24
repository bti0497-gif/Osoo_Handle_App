'use strict';
const path=require('node:path');
const {collect}=require('./jindan-archive.cjs');

async function main(args) {
  const legacy=require('./import-drive-diagnostics.cjs');
  const options=legacy.parseArgs(args.filter(arg=>arg!=='--include-backlog'));
  if(options.clearLocalArchive||options.listOnly||options.downloadDir||options.help||options.site!=='all')throw Error('Unsupported collector option');
  const {year,month}=options;
  const provider=require('../../server/services/driveService.cjs');
  const {APP_DATA_ROOT}=require('../../server/config/runtimeConfig.cjs');
  async function wastewater(){
    if(!args.includes('--include-backlog'))return legacy.run(options);
    if(!provider.isDriveConfigured())throw Error('Drive not configured');
    const drive=provider.getDriveClient();
    const root=await provider.findFolderPath(provider.getDriveRootFolderId(),['앱진단로그']);
    const totals={selectedFileCount:0,insertedEventCount:0,insertedOccurrenceCount:0,driveFilesDeleted:0,failed:false};
    if(!root)return totals;
    const folders=async parent=>(await legacy.listDriveFiles(drive,parent))
      .filter(f=>f.mimeType==='application/vnd.google-apps.folder');
    const periods=[];
    for(const y of await folders(root.id)){
      if(!/^\d{4}$/.test(y.name)||y.name>year)continue;
      for(const m of await folders(y.id)){
        if(!/^(0[1-9]|1[012])$/.test(m.name)||y.name+m.name>year+month)continue;
        periods.push({year:y.name,month:m.name,archiveFolder:m});
      }
    }
    // Give the current month priority even if a large historical backlog remains.
    periods.sort((a,b)=>(b.year+b.month).localeCompare(a.year+a.month));
    for(const period of periods){
      try {
        const r=await legacy.run({...options,...period,exitIfEmpty:true});
        for(const key of ['selectedFileCount','insertedEventCount','insertedOccurrenceCount','driveFilesDeleted'])
          totals[key]+=r[key]??0;
        if(r.reportPath&&!totals.reportPath)totals.reportPath=r.reportPath;
      }catch { totals.failed=true; }
    }
    return totals;
  }
  async function jindan(){
    const drive=provider.getDriveClient();
    const root=await provider.findFolderPath(provider.getDriveRootFolderId(),['진단앱로그']);
    const totals={selectedFileCount:0,insertedEventCount:0,mismatches:0,driveFilesDeleted:0};
    if(!root)return totals;
    const base=path.join(APP_DATA_ROOT,'diagnostic-analysis');
    const folders=async parent=>(await legacy.listDriveFiles(drive,parent)).filter(f=>f.mimeType==='application/vnd.google-apps.folder');
    const explicit=!args.includes('--include-backlog')&&(args.includes('--year')||args.includes('--month'));
    for(const y of await folders(root.id)){
      if(!/^\d{4}$/.test(y.name)||(explicit&&y.name!==year))continue;
      for(const m of await folders(y.id)){
        if(!/^(0[1-9]|1[012])$/.test(m.name)||(explicit&&m.name!==month))continue;
        const result=await collect({year:y.name,month:m.name,files:await legacy.listDriveFiles(drive,m.id),
          keep:options.keepDriveFiles,reportDir:path.join(base,y.name,m.name),
          open:()=>legacy.openIsolatedDatabase(path.join(base,'diagnostics.db')),
          read:f=>legacy.downloadDriveText(drive,f.id),remove:f=>drive.files.delete({fileId:f.id,supportsAllDrives:true})});
        for(const key of Object.keys(totals))totals[key]+=result[key];
      }
    }
    return totals;
  }
  const result={};
  for(const [app,run] of [['wastewater',wastewater],['jindan',jindan]]){
    try{const r=await run();result[app]={files:r.selectedFileCount,events:r.insertedOccurrenceCount??r.insertedEventCount??0,records:r.insertedEventCount??0,deleted:r.driveFilesDeleted??0,mismatches:r.mismatches??0,reportPath:r.reportPath??null,failed:!!r.failed};}
    catch{result[app]={files:0,events:0,deleted:0,failed:true};}
  }
  return result;
}
module.exports={main};
if(require.main===module)main(process.argv.slice(2)).then(result=>console.log(JSON.stringify(result))).catch(()=>{console.error('Collector initialization failed');process.exitCode=1;});
