'use strict';
// Offline integration test. No Google config, user DB or QnTECH endpoint is used.
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const db = new (require('better-sqlite3'))(':memory:');
db.exec(`
  CREATE TABLE app_settings(id,site_id,site_name,qntech_site_id);
  INSERT INTO app_settings VALUES(1,'one','Demo','42');
  CREATE TABLE web_app_credentials(service_key,service_name,service_url,user_id,password,updated_at);
  INSERT INTO web_app_credentials VALUES('water_analysis_app','test','https://eco.qntech.co.kr','legacy','original',NULL);
  CREATE TABLE site_web_app_credentials(site_id,service_key,user_id,password,updated_at,PRIMARY KEY(site_id,service_key));
  INSERT INTO site_web_app_credentials VALUES('one','water_analysis_app','user','old',NULL),('two','water_analysis_app','other','untouched',NULL);
`);
const sheetRanges = [
  [['id','site_name','water_analysis_user_id','water_analysis_password'],['one','Demo','user','old']],
  [['place name','id name','password','qntech_site_id'],['Demo','user','old','42']],
];
const runtime = require.resolve('../server/config/runtimeConfig.cjs');
require.cache[runtime] = { exports: { loadRuntimeEnv(){}, getGoogleServiceAccountPath:()=>__filename } };
process.env.GOOGLE_MEMBERS_SHEET_ID = 'fixture';
let writes = 0, logins = 0;
const api = {
  batchGet: async()=>({ data: { valueRanges: sheetRanges.map(values=>({ values })) } }),
  batchUpdate: async({requestBody:b})=>{
    assert.equal(b.valueInputOption, 'RAW');
    assert.deepEqual(b.data.map(v=>v.range), ['Wastewater_Sites!D2','KMSC!C2']);
    assert(b.data.every(v=>v.values[0][0]==='valid'));
    writes++;
    return {data:{totalUpdatedCells:2}};
  },
};
require.cache[require.resolve('googleapis')] = { exports: { google: {
  auth:{ GoogleAuth:class {} }, sheets:()=>({ spreadsheets:{ values:api } }),
} } };
let allowed = false;
require('node:https').request = (opts, callback) => {
  const handle = new EventEmitter();
  let body;
  handle.write = str => { body = JSON.parse(str); };
  handle.setTimeout = ()=>{};
  handle.end = ()=>{
    const response = Object.assign(new EventEmitter(),{ headers:{'set-cookie':['fixture=test']},statusCode:200 });
    callback(response);
    let data = {};
    if (body?.variables?.password) {
      logins++;
      assert.equal(body.variables.userId,'user');
      if(body.variables.password === 'valid') data.signIn={id:1};
    } else if(body) data.me={id:1,sites:[{id:allowed?42:77}]};
    response.emit('data', Buffer.from(JSON.stringify({data})));
    response.emit('end');
  };
  return handle;
};
const auth = require('../server/services/qntechAuthService.cjs');
const service = require('../server/services/settings/externalCredentialService.cjs');
const site = {siteId:'one',siteName:'Demo'};
const save = password=>auth.verifyAndSavePassword(db,site,password);
const stored = id=>service.getCredential(db,'water_analysis_app',id).password;
(async()=>{
  await assert.rejects(save('bad'), /로그인 실패/);
  await assert.rejects(save('valid'), /현장/);
  assert.equal(writes,0);
  assert.equal(stored('one'),'old');
  allowed = true;
  assert.deepEqual(await save('valid'),{success:true,synced:true});
  assert.equal(writes,1);
  assert.equal(stored('one'),'valid');
  const client = await auth.createAuthenticatedClient(db,site);
  assert.equal(client.qntechSiteId,'42');
  assert.equal(logins,3);
  await assert.rejects(save('bad'), /로그인 실패/);
  assert.equal(stored('one'),'valid');
  sheetRanges[1].push(sheetRanges[1][1]);
  assert.equal((await save('valid')).synced,false);
  assert.equal(writes,1);
  assert.equal(stored('two'),'untouched');
  assert.equal(db.prepare('SELECT password FROM web_app_credentials').get().password,'original');
  console.log('PASS QnTECH login, site membership, both sheet targets, immediate fetch, duplicate rejection, isolation');
})().catch(error=>{ console.error(error); process.exitCode=1; });
