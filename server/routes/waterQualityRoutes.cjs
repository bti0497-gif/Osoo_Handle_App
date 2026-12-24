const express = require('express');
const { importQntechWaterValues, importQntechWaterPhotos, importQntechWaterAll, importQntechWaterRange } = require('../services/qntechWaterImportService.cjs');
const { getCurrentRecordMetadata } = require('../services/syncMetadataService.cjs');
const { syncAnalysisKitUsageForRange } = require('../services/kitUsageSyncService.cjs');
const { isAdminSessionActive } = require('../services/activeUserSessionService.cjs');
const { recordDiagnostic } = require('../services/diagnosticLogService.cjs');

const router = express.Router();

const WATER_ITEM_DEFINITIONS = [
  { itemCode: 'nh3_n', itemName: '암모니아성질소(NH3-N)', unit: 'mg/L' },
  { itemCode: 'no3_n', itemName: '질산성질소(NO3-N)', unit: 'mg/L' },
  { itemCode: 'po4_p', itemName: '인산염인(PO4-P)', unit: 'mg/L' },
  { itemCode: 'alkalinity', itemName: '알칼리도(ALK)', unit: 'mg/L' },
  { itemCode: 'tn', itemName: 'TN', unit: 'mg/L' },
  { itemCode: 'tp', itemName: 'TP', unit: 'mg/L' },
  { itemCode: 'cod', itemName: 'COD', unit: 'mg/L' },
  { itemCode: 'ss', itemName: 'SS', unit: 'mg/L' },
];

function normalizeMeasurementGroup(item = {}) {
  const date = String(item.date || '').trim().slice(0, 10);
  const rawGroup = String(item.measurement_group || '').trim();
  if (rawGroup) return rawGroup;

  const projectId = String(item.qntech_project_id || '').trim();
  if (projectId) return `qntech:${projectId}`;

  return `manual:${date}`;
}

function normalizeMeasurementOrder(item = {}) {
  const numeric = Number(item.measurement_order);
  if (Number.isFinite(numeric) && numeric > 0) return Math.floor(numeric);
  return 1;
}

function normalizeSourceType(item = {}) {
  const sourceType = String(item.source_type || '').trim();
  if (sourceType) return sourceType;
  return item.qntech_project_id ? 'qntech' : 'manual';
}

function toNumeric(value) {
  const numeric = Number(value);
  return Number.isFinite(numeric) ? numeric : null;
}

function pivotWaterRows(rows = []) {
  const grouped = new Map();
  for (const row of rows) {
    const key = [row.date, row.measurement_group || '', row.location || ''].join('|');
    const target = grouped.get(key) || {
      id: row.id,
      date: row.date,
      measurement_group: row.measurement_group,
      measurement_order: row.measurement_order,
      source_type: row.source_type,
      source_label: row.source_label,
      qntech_project_id: row.qntech_project_id,
      location: row.location,
      site_id: row.site_id,
      site_name: row.site_name,
      author: row.author,
      created_at: row.created_at,
      last_modified: row.last_modified,
      is_synced: row.is_synced,
    };
    if (row.item_code) target[row.item_code] = row.result_value;
    grouped.set(key, target);
  }
  return Array.from(grouped.values());
}

function buildWaterItemRows(item, metadata) {
  const base = {
    date: item.date,
    measurement_group: normalizeMeasurementGroup(item),
    measurement_order: normalizeMeasurementOrder(item),
    source_type: normalizeSourceType(item),
    input_status: String(item.input_status || item.inputStatus || (item.qntech_project_id ? 'imported' : 'manual')).trim() || 'manual',
    source_label: item.source_label ?? null,
    qntech_project_id: item.qntech_project_id ?? null,
    location: item.location || '유입수',
    site_id: metadata.siteId,
    site_name: metadata.siteName,
    author: metadata.author,
    created_at: metadata.createdAt,
    last_modified: metadata.lastModified,
    is_synced: metadata.isSynced,
  };

  return WATER_ITEM_DEFINITIONS
    .filter((definition) => item[definition.itemCode] !== undefined && item[definition.itemCode] !== null && item[definition.itemCode] !== '')
    .map((definition) => ({
      ...base,
      item_name: definition.itemName,
      item_code: definition.itemCode,
      result_value: String(item[definition.itemCode]),
      result_numeric: toNumeric(item[definition.itemCode]),
      unit: definition.unit,
    }));
}

function createUpsertStatement(db) {
  return db.prepare(`
    INSERT INTO qntech_water_quality (
      date, measurement_group, measurement_order, source_type, source_label, qntech_project_id,
      location, item_name, item_code, result_value, result_numeric, unit,
      input_status, site_id, site_name, author, created_at, last_modified, is_synced
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(site_id, date, measurement_group, location, item_code) DO UPDATE SET
      measurement_order = excluded.measurement_order,
      source_type = excluded.source_type,
      input_status = excluded.input_status,
      source_label = excluded.source_label,
      qntech_project_id = excluded.qntech_project_id,
      item_name = excluded.item_name,
      result_value = excluded.result_value,
      result_numeric = excluded.result_numeric,
      unit = excluded.unit,
      site_id = excluded.site_id,
      site_name = excluded.site_name,
      author = excluded.author,
      last_modified = excluded.last_modified,
      is_synced = excluded.is_synced
  `);
}

function runUpsert(stmt, row) {
  return stmt.run(
    row.date,
    row.measurement_group,
    row.measurement_order,
    row.source_type,
    row.source_label,
    row.qntech_project_id,
    row.location,
    row.item_name,
    row.item_code,
    row.result_value,
    row.result_numeric,
    row.unit,
    row.input_status,
    row.site_id,
    row.site_name,
    row.author,
    row.created_at,
    row.last_modified,
    row.is_synced
  );
}

function collectDateRangeFromItems(items = []) {
  const dates = (Array.isArray(items) ? items : [])
    .map((item) => String(item?.date || '').trim().slice(0, 10))
    .filter((date) => /^\d{4}-\d{2}-\d{2}$/.test(date))
    .sort((a, b) => a.localeCompare(b));

  if (dates.length === 0) return null;
  return { startDate: dates[0], endDate: dates[dates.length - 1] };
}

function getInputStatusFromPayload(payload = {}) {
  return String(
    payload.input_status
    || payload.inputStatus
    || payload.save_status_mode
    || payload.saveStatusMode
    || ''
  ).trim().toLowerCase();
}

function getKitUsageSyncSkipReason(payload = {}) {
  if (isAdminSessionActive()) {
    return 'admin-session-active';
  }

  const inputStatus = getInputStatusFromPayload(payload);
  if (inputStatus === 'baseline' || inputStatus === 'imported') {
    return `input-status:${inputStatus}`;
  }

  return null;
}

function maybeSyncAnalysisKitUsageForRange(db, startDate, endDate, metadata, payload = {}) {
  const skipReason = getKitUsageSyncSkipReason(payload);
  if (skipReason) {
    return { skipped: true, reason: skipReason, startDate, endDate };
  }

  return syncAnalysisKitUsageForRange(db, startDate, endDate, metadata);
}

module.exports = function (db, baseDir, appDataPath) {
  const recordPhotoPreparation = ({ source, date, siteContext = {}, site = {}, photoPreparation, error }) => {
    const status = error ? 'failed' : String(photoPreparation?.status || 'unknown');
    const level = error || !['ready', 'none'].includes(status) ? 'warn' : 'info';
    recordDiagnostic(db, appDataPath, {
      level,
      area: 'qntech-photo-preparation',
      action: 'prepare-roadwork-analysis-photos',
      result: status,
      message: error
        ? 'QnTECH 수질사진 준비 명세 생성 실패'
        : `QnTECH 수질사진 준비 결과: ${status}`,
      siteId: String(siteContext.siteId || siteContext.site_id || '').trim() || null,
      siteName: String(site.name || siteContext.siteName || siteContext.site_name || '').trim() || null,
      details: {
        source,
        date: String(date || '').slice(0, 10),
        selectedProjectIndex: photoPreparation?.selectedProjectIndex ?? null,
        readyPhotoCount: Number(photoPreparation?.readyPhotoCount || 0),
        missingPhotoCount: Number(photoPreparation?.missingPhotoCount || 0),
        identifiedPhotoCount: Number(photoPreparation?.identifiedPhotoCount || 0),
        downloadFailureCount: Number(photoPreparation?.downloadFailureCount || 0),
        localSaveFailureCount: Number(photoPreparation?.localSaveFailureCount || 0),
        downloadErrors: Array.isArray(photoPreparation?.downloadErrors)
          ? photoPreparation.downloadErrors.slice(0, 4)
          : [],
        localSaveErrors: Array.isArray(photoPreparation?.localSaveErrors)
          ? photoPreparation.localSaveErrors.slice(0, 4)
          : [],
        resizeDiagnostics: photoPreparation?.resizeDiagnostics || [],
        error: error || null,
      },
    });
  };

  let rangeImportProgress = {
    jobId: null,
    status: 'idle',
    totalDates: 0,
    completedDates: 0,
    currentDate: null,
    message: '',
    result: null
  };

  router.get('/api/water-quality', (req, res) => {
    const { date, site_id } = req.query;
    const rows = site_id
      ? db.prepare('SELECT * FROM qntech_water_quality WHERE date = ? AND site_id = ? ORDER BY measurement_order ASC, created_at ASC, id ASC, location ASC, item_code ASC').all(date, String(site_id))
      : db.prepare('SELECT * FROM qntech_water_quality WHERE date = ? ORDER BY measurement_order ASC, created_at ASC, id ASC, location ASC, item_code ASC').all(date);
    res.json(pivotWaterRows(rows));
  });

  router.get('/api/water-quality/history', (req, res) => {
    try {
      const { site_id, fromDate, toDate } = req.query;
      const clauses = [];
      const params = [];
      if (site_id) { clauses.push('site_id = ?'); params.push(String(site_id)); }
      if (fromDate) { clauses.push('date >= ?'); params.push(String(fromDate)); }
      if (toDate) { clauses.push('date <= ?'); params.push(String(toDate)); }
      const whereSql = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
      const rows = db.prepare(`SELECT * FROM qntech_water_quality ${whereSql} ORDER BY date ASC, measurement_order ASC, created_at ASC, id ASC, location ASC, item_code ASC`).all(...params);
      const hasOlder = fromDate
        ? Boolean(site_id
          ? db.prepare('SELECT 1 FROM qntech_water_quality WHERE site_id = ? AND date < ? LIMIT 1').get(String(site_id), String(fromDate))
          : db.prepare('SELECT 1 FROM qntech_water_quality WHERE date < ? LIMIT 1').get(String(fromDate)))
        : false;
      res.json({ success: true, history: pivotWaterRows(rows), fromDate: fromDate || null, toDate: toDate || null, hasOlder });
    } catch (err) {
      res.status(500).json({ success: false, message: err.message, error: err.message });
    }
  });

  router.get('/api/water-quality/import-range-progress', (req, res) => {
    res.json({ success: true, progress: rangeImportProgress });
  });

  router.post('/api/water-quality/bulk', (req, res) => {
    const { items = [] } = req.body || {};
    try {
      const metadata = getCurrentRecordMetadata(db, req.body);
      const stmt = createUpsertStatement(db);
      const insertMany = db.transaction((rows) => {
        for (const item of rows) {
          for (const row of buildWaterItemRows(item, metadata)) {
            runUpsert(stmt, row);
          }
        }
      });
      insertMany(Array.isArray(items) ? items : []);
      const range = collectDateRangeFromItems(items);
      const kitUsageSync = range
        ? maybeSyncAnalysisKitUsageForRange(db, range.startDate, range.endDate, metadata, req.body)
        : null;
      res.json({ success: true, kitUsageSync });
    } catch (err) {
      res.status(500).json({ success: false, message: err.message, error: err.message });
    }
  });

  router.post('/api/water-quality/qntech-password', require('../services/activeUserSessionService.cjs').requireActiveUser, async (req, res) => {
    res.set('Cache-Control', 'no-store');
    try {
      const { verifyAndSavePassword } = require('../services/qntechAuthService.cjs');
      res.json(await verifyAndSavePassword(db, req.siteContext, req.body?.password));
    } catch (error) {
      const message = /^(현장과 새|이미 로그인|수질분석 앱 계정|관리자에게 큐앤테크|큐앤테크 로그인 실패|계정에서 이 현장|계정이 변경)/.test(error.message)
        ? error.message : '비밀번호를 저장하지 못했습니다. 관리자에게 문의하세요.';
      res.status(400).json({ success: false, message });
    }
  });

  router.post('/api/water-quality/import-values-from-qntech', async (req, res) => {
    const { date } = req.body || {};
    try {
      const result = await importQntechWaterValues(db, date, req.siteContext);
      res.json({ success: true, ...result });
    } catch (err) {
      res.status(500).json({ success: false, message: err.message, error: err.message });
    }
  });

  router.post('/api/water-quality/import-photos-from-qntech', async (req, res) => {
    const { date } = req.body || {};
    try {
      const result = await importQntechWaterPhotos(db, baseDir, date, req.siteContext);
      recordPhotoPreparation({
        source: 'photo-only-import',
        date: result.date,
        siteContext: req.siteContext,
        site: result.site,
        photoPreparation: result.photoPreparation,
      });
      res.json({ success: true, ...result });
    } catch (err) {
      recordPhotoPreparation({ source: 'photo-only-import', date, siteContext: req.siteContext, error: err });
      res.status(500).json({ success: false, message: err.message, error: err.message });
    }
  });

  router.post('/api/water-quality/import-from-qntech', async (req, res) => {
    const { date } = req.body || {};
    try {
      const result = await importQntechWaterAll(db, baseDir, date, req.siteContext);
      recordPhotoPreparation({
        source: 'combined-import',
        date: result.date,
        siteContext: req.siteContext,
        site: result.site,
        photoPreparation: result.photoPreparation,
      });
      const metadata = getCurrentRecordMetadata(db, req.body);
      const kitUsageSync = result?.date && !result?.summary?.matchedExistingData
        ? maybeSyncAnalysisKitUsageForRange(db, result.date, result.date, metadata, req.body)
        : null;
      res.json({
        ...result,
        kitUsageSync,
        kitUsageSkipped: Boolean(result?.summary?.matchedExistingData) || Boolean(kitUsageSync?.skipped),
      });
    } catch (err) {
      recordPhotoPreparation({ source: 'combined-import', date, siteContext: req.siteContext, error: err });
      res.status(500).json({ success: false, message: err.message, error: err.message });
    }
  });

  router.post('/api/water-quality/import-range-from-qntech', async (req, res) => {
    const { startDate, endDate } = req.body || {};
    if (rangeImportProgress.status === 'processing') {
      return res.json({
        success: true,
        accepted: false,
        alreadyProcessing: true,
        jobId: rangeImportProgress.jobId,
        progress: rangeImportProgress
      });
    }

    const jobId = `qntech-range-${Date.now()}`;
    const payload = { ...(req.body || {}) };
    const metadata = getCurrentRecordMetadata(db, payload);
    const rangePhotoPreparations = [];
    rangeImportProgress = {
      jobId,
      status: 'processing',
      totalDates: 0,
      completedDates: 0,
      currentDate: startDate || null,
      message: '기간 데이터를 준비하는 중...',
      result: null
    };

    res.status(202).json({
      success: true,
      accepted: true,
      jobId,
      progress: rangeImportProgress
    });

    void (async () => {
      try {
        const result = await importQntechWaterRange(db, baseDir, startDate, endDate, {
          // 범위 불러오기도 요청 본문(site_id) 대신 미들웨어가 검증한 동일한
          // camelCase 현장 컨텍스트를 사용한다. 양방향 보조 현장이 기본 방향으로
          // 되돌아가는 일을 막고 사진 명세의 siteId와 수치 저장 siteId를 맞춘다.
          siteContext: req.siteContext,
          onProgress: (progress) => {
            rangeImportProgress = { ...rangeImportProgress, ...progress, jobId };
          },
          onPhotoPrepared: (entry) => rangePhotoPreparations.push({
            date: entry.date,
            status: entry.photoPreparation?.status || 'unknown',
            readyPhotoCount: Number(entry.photoPreparation?.readyPhotoCount || 0),
            missingPhotoCount: Number(entry.photoPreparation?.missingPhotoCount || 0),
            downloadFailureCount: Number(entry.photoPreparation?.downloadFailureCount || 0),
            localSaveFailureCount: Number(entry.photoPreparation?.localSaveFailureCount || 0),
            resizeDiagnostics: entry.photoPreparation?.resizeDiagnostics || [],
          }),
        });
        const photoStatusCounts = rangePhotoPreparations.reduce((counts, entry) => {
          counts[entry.status] = (counts[entry.status] || 0) + 1;
          return counts;
        }, {});
        const rangePhotoResult = photoStatusCounts.failed
          ? 'failed'
          : photoStatusCounts.partial
            ? 'partial'
            : 'completed';
        recordDiagnostic(db, appDataPath, {
          level: rangePhotoResult === 'completed' ? 'info' : 'warn',
          area: 'qntech-photo-preparation',
          action: 'prepare-roadwork-analysis-photo-range',
          result: rangePhotoResult,
          message: `QnTECH 기간 수질사진 준비 결과: ${rangePhotoResult}`,
          siteId: req.siteContext?.siteId || null,
          siteName: req.siteContext?.siteName || null,
          details: {
            source: 'range-import',
            startDate,
            endDate,
            processedDateCount: rangePhotoPreparations.length,
            statusCounts: photoStatusCounts,
            preparedPhotoCount: rangePhotoPreparations.reduce((sum, entry) => sum + entry.readyPhotoCount, 0),
            downloadFailureCount: rangePhotoPreparations.reduce((sum, entry) => sum + entry.downloadFailureCount, 0),
            localSaveFailureCount: rangePhotoPreparations.reduce((sum, entry) => sum + entry.localSaveFailureCount, 0),
            problemDates: rangePhotoPreparations
              .filter((entry) => ['failed', 'partial', 'unknown'].includes(entry.status))
              .slice(0, 31),
          },
        });
        const kitUsageSync = (result.kitSyncDates || []).map((syncDate) => (
          maybeSyncAnalysisKitUsageForRange(db, syncDate, syncDate, metadata, payload)
        ));
        const completedResult = { ...result, kitUsageSync };

        rangeImportProgress = {
          ...rangeImportProgress,
          jobId,
          status: 'completed',
          totalDates: result.processedDates || rangeImportProgress.totalDates,
          completedDates: result.processedDates || rangeImportProgress.completedDates,
          currentDate: result.endDate || rangeImportProgress.currentDate,
          message: '기간 데이터 불러오기가 완료되었습니다.',
          result: completedResult
        };
      } catch (err) {
        recordPhotoPreparation({
          source: 'range-import',
          date: rangeImportProgress.currentDate || startDate,
          siteContext: payload,
          error: err,
        });
        rangeImportProgress = {
          ...rangeImportProgress,
          jobId,
          status: 'error',
          message: err.message,
          result: null
        };
      }
    })();
  });

  router.post('/api/water-quality', (req, res) => {
    try {
      const metadata = getCurrentRecordMetadata(db, req.body);
      const stmt = createUpsertStatement(db);
      let lastId = null;
      for (const row of buildWaterItemRows(req.body || {}, metadata)) {
        const info = runUpsert(stmt, row);
        lastId = info.lastInsertRowid;
      }
      const date = String(req.body?.date || '').trim().slice(0, 10);
      const kitUsageSync = /^\d{4}-\d{2}-\d{2}$/.test(date)
        ? maybeSyncAnalysisKitUsageForRange(db, date, date, metadata, req.body)
        : null;
      res.json({ success: true, id: lastId, kitUsageSync });
    } catch (err) {
      res.status(500).json({ success: false, message: err.message, error: err.message });
    }
  });

  return router;
};
