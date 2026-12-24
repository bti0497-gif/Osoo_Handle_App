const crypto = require('node:crypto');

const additions = {
  runtime: "TEXT NOT NULL DEFAULT 'electron'",
  occurrence_count: 'INTEGER NOT NULL DEFAULT 1',
  batch_id: 'TEXT',
  installation_id: 'TEXT',
  event_day: 'TEXT',
  first_seen: 'TEXT',
  last_seen: 'TEXT',
  total_ms: 'INTEGER',
};

function fields(event) {
  const dotnet = event.runtime === 'dotnet' || event.area === 'dotnet';
  const d = event.details || {};
  const count = dotnet ? d.count ?? 1 : 1;
  if (!Number.isSafeInteger(count) || count < 1) throw Error('Invalid diagnostic occurrence count');
  return {
    runtime: dotnet ? 'dotnet' : 'electron',
    occurrences: count,
    batchId: dotnet && /^[a-f0-9]{32}$/i.test(d.batch_id || '') ? d.batch_id.toLowerCase() : null,
    installation: dotnet && /^[a-f0-9]{32}$/i.test(event.machine || '') ? event.machine : null,
    day: dotnet && /^\d{4}-\d{2}-\d{2}$/.test(d.day || '') ? d.day : null,
    first: dotnet ? d.first || null : null,
    last: dotnet ? d.last || null : null,
    elapsed: dotnet && Number.isSafeInteger(d.total_ms) && d.total_ms >= 0 ? d.total_ms : null,
  };
}

function migrate(db) {
  db.transaction(() => {
    const columns = new Set(db.pragma('table_info(drive_diagnostic_events)').map(c => c.name));
    for (const [name,type] of Object.entries(additions)) {
      if (!columns.has(name)) db.exec('ALTER TABLE drive_diagnostic_events ADD COLUMN '+name+' '+type);
    }
    if (!columns.has('runtime')) {
      // The old importer kept area and details but discarded the machine key.
      const patch = db.prepare(`UPDATE drive_diagnostic_events SET runtime=@runtime,
        occurrence_count=@occurrences,batch_id=@batchId,event_day=@day,first_seen=@first,
        last_seen=@last,total_ms=@elapsed WHERE id=@id`);
      for (const row of db.prepare("SELECT id,details_json FROM drive_diagnostic_events WHERE feature_name='dotnet'").all()) {
        let details;
        try { details=JSON.parse(row.details_json); } catch { continue; }
        patch.run({id:row.id,...fields({area:'dotnet',details})});
      }
    }
    db.exec(`CREATE INDEX IF NOT EXISTS idx_diagnostic_batch ON drive_diagnostic_events(batch_id,line_number)
              WHERE batch_id IS NOT NULL;
             CREATE TABLE IF NOT EXISTS diagnostic_site_aliases(site_id TEXT PRIMARY KEY, label TEXT NOT NULL);`);
  }).immediate();
}

function siteLabel(row) {
  if (row.site_name) return row.site_name;
  if (row.runtime !== 'dotnet') return 'unknown-site';
  if (row.installation_id && crypto.createHash('sha256').update(row.installation_id+'|').digest('hex').slice(0,24).toUpperCase() === row.site_id)
    return '로그인 전 · '+row.installation_id.slice(0,12);
  return '현장 · '+(row.site_id || row.installation_id || '미확인');
}
module.exports={migrate,fields,siteLabel};
