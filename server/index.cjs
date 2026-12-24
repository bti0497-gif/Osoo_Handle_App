const express = require('express');
const path = require('path');
const fs = require('fs');
const cors = require('cors');
const { loadRuntimeEnv } = require('./config/runtimeConfig.cjs');
const dotenvResult = loadRuntimeEnv();
if (dotenvResult.error) {
  console.warn('[dotenv] 런타임 환경설정 로드 실패:', dotenvResult.envPath, dotenvResult.error.message);
} else {
  console.log('[dotenv] 런타임 환경설정 로드 성공:', dotenvResult.envPath);
}
const routeRegistry = require('./routeRegistry.cjs');
const { TOKEN_HEADER, tokensMatch, createLocalApiAuthMiddleware, isAllowedLocalOrigin } = require('./middleware/localApiSecurity.cjs');

const BASE_DIR = path.join(__dirname, '..');
const IS_MINIMAL_BUILD = String(process.env.OSOO_MINIMAL_BUILD || '0') === '1';
let runtimePerformanceDiagnostics = null;

function resolveAppDataPathForPort() {
  return process.env.OSOO_APP_DATA_PATH
    || path.join(process.env.APPDATA || process.env.LOCALAPPDATA || BASE_DIR, 'Osoo_Handle_App');
}

function writePortFileEarly(port) {
  try {
    const dir = resolveAppDataPathForPort();
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'server.port'), String(port), 'utf8');
  } catch (e) {
    console.warn('[Server] server.port 기록 실패:', e.message);
  }
}

// stdout is already forwarded to Electron; persist only bounded stderr locally.
const { createBoundedServerLog } = require('./services/boundedServerLogService.cjs');
const serverLog = createBoundedServerLog(resolveAppDataPathForPort());
process.stderr.write = ((orig) => function(chunk, encoding, cb) {
  serverLog.append(chunk);
  return orig.call(process.stderr, chunk, encoding, cb);
})(process.stderr.write);

const app = express();
let serverReady = false;
app.use(cors({
  origin(origin, callback) {
    callback(isAllowedLocalOrigin(origin) ? null : new Error('허용되지 않은 API 출처입니다.'), isAllowedLocalOrigin(origin));
  },
  // The renderer attaches the immutable site scope to every API request.
  // Keep this in the explicit CORS allow-list so the Vite renderer (18735)
  // can call the local bridge (18731) during development as well as Electron.
  allowedHeaders: ['Content-Type', 'x-user-name', 'x-user-role', 'x-user-site', 'x-user-sites', 'x-osoo-site-id', TOKEN_HEADER],
}));
app.use(express.json({ limit: '50mb' }));
app.use(express.urlencoded({ limit: '50mb', extended: true }));
app.use(createLocalApiAuthMiddleware(process.env.OSOO_SERVER_TOKEN));

process.on('uncaughtException', (err) => {
  serverReady = false;
  runtimePerformanceDiagnostics?.recordFatal('uncaught-exception', err);
  console.error('[UncaughtException]', err.message);
  console.error(err.stack);
  setTimeout(() => process.exit(1), 100);
});
process.on('unhandledRejection', (reason) => {
  runtimePerformanceDiagnostics?.recordFatal(
    'unhandled-rejection',
    reason instanceof Error ? reason : new Error(String(reason))
  );
  console.error('[UnhandledRejection]', reason instanceof Error ? reason.message : reason);
});

app.get('/', (req, res) => {
  res.send(`
    <div style="font-family: sans-serif; padding: 2rem; line-height: 1.6;">
      <h1 style="color: #1e293b;">Osoo Handle App - Local Bridge Server</h1>
      <p>로컬 API 서버가 정상적으로 동작 중입니다.</p>
      <p><strong>참고:</strong> 사용자 인터페이스(UI)를 사용하려면 프론트엔드 개발 서버(포트 18735)를 실행해야 합니다.</p>
      <div style="background: #f1f5f9; padding: 1rem; border-radius: 8px; display: inline-block;">
        <code>npm run dev</code> 를 터미널에서 실행하세요.
      </div>
    </div>
  `);
});

app.get('/api/ping', (req, res) => {
  const expectedToken = process.env.OSOO_SERVER_TOKEN || '';
  const suppliedToken = req.get(TOKEN_HEADER) || '';
  res.json({
    ok: true,
    app: 'osoo-handle-app',
    ready: serverReady,
    instanceVerified: !expectedToken || tokensMatch(expectedToken, suppliedToken),
  });
});


let postStartupTasksScheduled = false;
let postStartupCtx = null;
let activeServerPort = null;

/**
 * makeLazy 시 첫 HTTP 요청 시 모듈을 로드하는 Lazy Loader
 * 에러 발생 시 'error' 상태를 저장하여 무한 재시도를 방지합니다
 */
function makeLazy(modulePath, ...args) {
  let router = null;
  let loadError = null;
  return (req, res, next) => {
    if (loadError) {
      return res.status(500).json({ ok: false, error: `Module previously failed: ${modulePath}: ${loadError}` });
    }
    if (!router) {
      try {
        router = require(modulePath)(...args);
      } catch (e) {
        loadError = e.message;
        console.error(`[Lazy] Tier2 로드 실패 ${modulePath}:`, e.message);
        return res.status(500).json({ ok: false, error: `Module load failed: ${modulePath}: ${e.message}` });
      }
    }
    router(req, res, next);
  };
}

/**
 * resolveArgs는 routeRegistry의 args 문자열 배열을 실제 ctx 값으로 매핑합니다.
 */
function resolveArgs(argNames, ctx) {
  return argNames.map(name => {
    if (name === 'db') return ctx.db;
    if (name === 'appDataPath') return ctx.appDataPath;
    if (name === 'BASE_DIR') return ctx.BASE_DIR;
    return name;
  });
}

function getTier1EntryKey(entry) {
  return `${entry.path}::${entry.module}`;
}

function schedulePostStartupTasks() {
  if (postStartupTasksScheduled || !postStartupCtx) return;
  postStartupTasksScheduled = true;

  const { appDataPath, normalizeLegacyPhotoFiles } = postStartupCtx;

  if (String(process.env.PHOTO_NORMALIZE_ON_STARTUP || 'false') === 'true') {
    setTimeout(() => {
      normalizeLegacyPhotoFiles(appDataPath)
        .then((result) => {
          if (result.totalConverted > 0) {
            console.log(`[Photo Normalize] 총 ${result.totalConverted}개 변환 완료 (약품: ${result.medicineConverted}, 슬러지: ${result.sludgeConverted})`);  
          }
        })
        .catch((error) => {
          console.warn(`[Photo Normalize Error] ${error.message}`);
        });
    }, 45_000);
  }
}

function registerLazyApplication() {
  const initializationStartedAt = Date.now();
  const initializationTimings = {};
  let phaseStartedAt = Date.now();
  const { db, appDataPath } = require('./database.cjs');
  initializationTimings.databaseLoadMs = Date.now() - phaseStartedAt;
  phaseStartedAt = Date.now();
  const quickCheck = db.pragma('quick_check');
  if (!Array.isArray(quickCheck) || quickCheck.some((row) => String(row.quick_check || '').toLowerCase() !== 'ok')) {
    throw new Error(`SQLite quick_check 실패: ${JSON.stringify(quickCheck)}`);
  }
  const requiredTables = ['members', 'app_settings', 'flow_readings', 'medicine_logs', 'water_quality', 'kit_logs'];
  const existingTables = new Set(db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all().map((row) => row.name));
  const missingTables = requiredTables.filter((name) => !existingTables.has(name));
  if (missingTables.length > 0) {
    throw new Error(`필수 SQLite 테이블 누락: ${missingTables.join(', ')}`);
  }
  db.exec('BEGIN IMMEDIATE; ROLLBACK;');
  initializationTimings.databaseValidationMs = Date.now() - phaseStartedAt;
  const coreServiceLoadStartedAt = Date.now();
  phaseStartedAt = Date.now();
  const { normalizeLegacyPhotoFiles } = require('./services/localPhotoNormalizationService.cjs');
  initializationTimings.photoNormalizationServiceLoadMs = Date.now() - phaseStartedAt;
  phaseStartedAt = Date.now();
  const {
    buildDatabaseDiagnosticDetails,
    cleanupLocalDiagnosticRetention,
    isDriveServiceLoaded,
    recordDiagnostic,
    sanitize,
    setDiagnosticRecordedNotifier,
    uploadPendingDiagnostics,
  } = require('./services/diagnosticLogService.cjs');
  initializationTimings.diagnosticServiceLoadMs = Date.now() - phaseStartedAt;
  phaseStartedAt = Date.now();
  const { createServerPerformanceDiagnosticService } = require('./services/serverPerformanceDiagnosticService.cjs');
  initializationTimings.performanceDiagnosticServiceLoadMs = Date.now() - phaseStartedAt;
  initializationTimings.coreServiceLoadMs = Date.now() - coreServiceLoadStartedAt;
  const ctx = { db, appDataPath, BASE_DIR };
  const { createSiteContextMiddleware } = require('./middleware/siteContext.cjs');
  const { importWatchdogDiagnostics } = require('./services/watchdogDiagnosticImportService.cjs');
  // Stable releases keep high-volume successful read diagnostics off by default.
  // Set DIAGNOSTIC_VERBOSE_INITIAL=true temporarily when a field investigation
  // needs every successful API read. Failures and mutation/sync routes are
  // always recorded regardless of this switch.
  const DIAGNOSTIC_VERBOSE_INITIAL = process.env.DIAGNOSTIC_VERBOSE_INITIAL === 'true';
  const runLocalLogCleanup = () => {
    try {
      const result = cleanupLocalDiagnosticRetention(db, appDataPath);
      if (result.uploadedRows || result.pendingRows || result.files) {
        console.log('[diagnostic] local log retention:', JSON.stringify(result));
      }
    } catch (error) {
      console.error('[diagnostic] local log retention failed:', error);
    }
  };
  runLocalLogCleanup();
  const localLogCleanupTimer = setInterval(runLocalLogCleanup, 6 * 60 * 60 * 1000);
  localLogCleanupTimer.unref?.();
  const recordServerRuntimeTelemetry = () => {
    const memory = process.memoryUsage();
    recordDiagnostic(db, appDataPath, {
      level: 'info',
      area: 'server',
      action: 'runtime-telemetry',
      result: 'observed',
      message: 'local server runtime telemetry',
      details: {
        serverUptimeSeconds: Math.round(process.uptime()),
        pid: process.pid,
        memory: {
          rss: memory.rss,
          heapTotal: memory.heapTotal,
          heapUsed: memory.heapUsed,
          external: memory.external,
          arrayBuffers: memory.arrayBuffers,
        },
      },
    });
    scheduleDiagnosticUpload();
  };
  recordDiagnostic(db, appDataPath, {
    level: 'info',
    area: 'server',
    action: 'startup',
    result: 'ok',
    message: 'local server initialized',
    details: buildDatabaseDiagnosticDetails(db, appDataPath),
  });
  const markBackgroundTaskPending = (taskType) => {
    try {
      const now = new Date().toISOString();
      db.prepare(`
        INSERT INTO background_tasks (task_type, status, attempts, next_run_at, updated_at)
        VALUES (?, 'pending', 0, ?, ?)
        ON CONFLICT(task_type) DO UPDATE SET
          status = 'pending', next_run_at = excluded.next_run_at, updated_at = excluded.updated_at
      `).run(taskType, now, now);
    } catch (_) {
      // The local diagnostic rows remain the durable source of pending work.
    }
  };
  const scheduleDiagnosticUpload = () => markBackgroundTaskPending('diagnostic-sync');
  const NORMAL_DIAGNOSTIC_UPLOAD_DELAY_MS = 30 * 60 * 1000;
  let immediateDiagnosticTimer = null;
  let immediateDiagnosticUploadRunning = false;
  let immediateDiagnosticUploadRequested = false;
  let normalDiagnosticUploadTimer = null;

  const diagnosticRequiresImmediateUpload = ({ level, result, action } = {}) => {
    const normalizedLevel = String(level || '').toLowerCase();
    const normalizedResult = String(result || '').toLowerCase();
    const normalizedAction = String(action || '').toLowerCase();
    const actionSignalsFailure = normalizedAction.includes('failed')
      || normalizedAction.includes('failure')
      || normalizedAction.includes('timeout')
      || normalizedAction.includes('unexpected-login-page');
    return normalizedLevel === 'error'
      || ['failed', 'rejected', 'error'].includes(normalizedResult)
      || actionSignalsFailure
      || normalizedAction.includes('workspace-render-failed')
      || normalizedAction.includes('emergency-recovery');
  };

  const requestNormalDiagnosticUpload = () => {
    scheduleDiagnosticUpload();
    if (normalDiagnosticUploadTimer) return;

    normalDiagnosticUploadTimer = setTimeout(() => {
      normalDiagnosticUploadTimer = null;
      // 실제 업로드는 렌더러가 30분 유휴를 확인한 뒤 영구 백그라운드
      // 작업으로 실행한다. 활동 중인 서버에서 Drive 모듈을 처음 불러오지 않는다.
      scheduleDiagnosticUpload();
    }, NORMAL_DIAGNOSTIC_UPLOAD_DELAY_MS);
    normalDiagnosticUploadTimer.unref?.();
  };

  const requestImmediateDiagnosticUpload = (delayMs = 1500) => {
    immediateDiagnosticUploadRequested = true;
    scheduleDiagnosticUpload();
    if (immediateDiagnosticUploadRunning || immediateDiagnosticTimer) return;

    immediateDiagnosticTimer = setTimeout(async () => {
      immediateDiagnosticTimer = null;
      if (immediateDiagnosticUploadRunning) return;
      immediateDiagnosticUploadRunning = true;
      immediateDiagnosticUploadRequested = false;
      let retryDelayMs = null;
      try {
        const result = await uploadPendingDiagnostics(db, appDataPath, { limit: 1000 });
        if (!result?.success && !result?.skipped) {
          retryDelayMs = 60 * 1000;
        }
      } catch (error) {
        console.warn('[diagnostic] immediate upload failed:', error.message);
        retryDelayMs = 60 * 1000;
      } finally {
        immediateDiagnosticUploadRunning = false;
        if (retryDelayMs !== null && !immediateDiagnosticTimer) {
          requestImmediateDiagnosticUpload(retryDelayMs);
        } else if (immediateDiagnosticUploadRequested && !immediateDiagnosticTimer) {
          requestImmediateDiagnosticUpload(1500);
        }
      }
    }, Math.max(0, delayMs));
    immediateDiagnosticTimer.unref?.();
  };

  // Normal operations stay local-first and are delivered after the renderer's
  // 30-minute idle check. Errors bypass the bundle only when Drive is already
  // loaded; first-time external module loading must never block field recovery.
  setDiagnosticRecordedNotifier((event) => {
    if (diagnosticRequiresImmediateUpload(event) && isDriveServiceLoaded()) {
      requestImmediateDiagnosticUpload();
      return;
    }
    requestNormalDiagnosticUpload();
  });
  runtimePerformanceDiagnostics = createServerPerformanceDiagnosticService({
    recordDiagnostic,
    db,
    appDataPath,
    scheduleDiagnosticUpload,
  });
  runtimePerformanceDiagnostics.start();
  // 정상 부팅 진단은 30분 묶음 대상으로 둔다. 서버가 ready가 된 직후
  // Google Drive 모듈을 동기 로드해 로그인과 첫 업무 요청을 막지 않는다.
  requestNormalDiagnosticUpload();
  require('./cron/dailyRecordFinalizationScheduler.cjs').start({
    db,
    markPending: markBackgroundTaskPending,
    reportDiagnostic(event) {
      recordDiagnostic(db, appDataPath, event);
      scheduleDiagnosticUpload();
    },
  });
  require('./services/attendanceAutoLogoutService.cjs').start({
    db,
    markPending: markBackgroundTaskPending,
    reportDiagnostic(event) {
      recordDiagnostic(db, appDataPath, event);
    },
  });
  recordServerRuntimeTelemetry();
  const serverRuntimeTelemetryTimer = setInterval(recordServerRuntimeTelemetry, 6 * 60 * 60 * 1000);
  serverRuntimeTelemetryTimer.unref?.();
  try {
    const watchdogImport = importWatchdogDiagnostics(db, appDataPath);
    if (watchdogImport.imported > 0) scheduleDiagnosticUpload();
  } catch (error) {
    recordDiagnostic(db, appDataPath, {
      level: 'error',
      area: 'watchdog',
      action: 'diagnostic-import',
      result: 'failed',
      message: 'watchdog diagnostic import failed',
      details: { errorName: error.name, errorMessage: error.message },
    });
    scheduleDiagnosticUpload();
  }
  const watchdogDiagnosticTimer = setInterval(() => {
    try {
      importWatchdogDiagnostics(db, appDataPath);
    } catch (error) {
      recordDiagnostic(db, appDataPath, {
        level: 'error',
        area: 'watchdog',
        action: 'diagnostic-import',
        result: 'failed',
        message: 'watchdog diagnostic import failed',
        details: { errorName: error.name, errorMessage: error.message },
      });
    }
  }, 5000);
  watchdogDiagnosticTimer.unref?.();
  app.use(createSiteContextMiddleware(db, {
    reportDiagnostic(event) {
      recordDiagnostic(db, appDataPath, event);
      scheduleDiagnosticUpload();
    },
  }));
  app.use(runtimePerformanceDiagnostics.middleware);

  // --- 초기 배포 진단 로그 ---
  // 1.0.x 현장 안정화 기간에는 /api/ping을 제외한 API 흐름을 넓게 기록한다.
  // 운영 기본값은 정상 조회를 생략하고 실패·이상 진단을 유지한다.
  const BIGQUERY_IMMEDIATE_SYNC_PREFIXES = routeRegistry
    .filter(r => r.watch)
    .map(r => r.path);
  // 현장 안정화 로그에서 반복 검증된 일상 저장은 성공 여부가 이미 화면과
  // BigQuery 동기화 로그로 확인되므로, API 성공 진단만 생략한다.
  // 실패 응답과 동기화 예약은 아래 공통 흐름에서 그대로 유지한다.
  const STABLE_SUCCESS_MUTATION_PATHS = new Set([
    '/api/flows/bulk',
    '/api/medicines/bulk',
    '/api/kits/bulk',
    '/api/water-quality/bulk',
    '/api/operation-status',
  ]);
  const ROADWORK_HELPER_DATA_PATH = '/api/roadwork-helper/all';

  // 작업 저장 성공과 공사입력 도우미 조회가 같은 날짜/현장 자료를
  // 보고 있는지 확인하기 위한 최소 요약만 진단로그에 남긴다(업무 수치 제외).
  const TRACKED_ROADWORK_INPUT_PATHS = new Set([
    '/api/flows/bulk',
    '/api/medicines/bulk',
    '/api/kits/bulk',
    '/api/water-quality/bulk',
    '/api/operation-status',
  ]);

  function summarizeRoadworkPayload(payload) {
    const groups = {
      flow: Array.isArray(payload?.flow) ? payload.flow : [],
      electricity: Array.isArray(payload?.electricity) ? payload.electricity : [],
      medicine: Array.isArray(payload?.medicine) ? payload.medicine : [],
      kit: Array.isArray(payload?.kit) ? payload.kit : [],
    };
    const hasReading = (row) => row?.todayReading !== null
      && row?.todayReading !== undefined
      && row?.todayReading !== '';
    const fillableRowCounts = {
      flow: groups.flow.filter((row) => hasReading(row) || Number(row.todayFlow || 0) !== 0).length,
      electricity: groups.electricity.filter((row) => hasReading(row) || Number(row.usage || 0) !== 0).length,
      medicine: groups.medicine.filter((row) => Number(row.purchase || 0) !== 0 || Number(row.usage || 0) !== 0).length,
      kit: groups.kit.filter((row) => Number(row.purchase || 0) !== 0 || Number(row.usage || 0) !== 0).length,
    };
    return {
      responseDate: String(payload?.date || '').slice(0, 10),
      rowCounts: Object.fromEntries(Object.entries(groups).map(([key, rows]) => [key, rows.length])),
      fillableRowCounts,
      hasFillData: Object.values(fillableRowCounts).some((count) => count > 0),
    };
  }

  function summarizeRoadworkInput(method, pathName, body) {
    const items = Array.isArray(body?.items) ? body.items : [];
    const dates = [...new Set([
      body?.date,
      ...items.map((item) => item?.date),
    ].map((value) => String(value || '').slice(0, 10)).filter(Boolean))].slice(0, 8);
    return {
      category: pathName.split('/')[2] || 'unknown',
      method,
      dates,
      recordCount: pathName === '/api/operation-status' ? 1 : items.length,
    };
  }

  app.use((req, res, next) => {
    const method = String(req.method || '').toUpperCase();
    const pathName = String(req.path || '');
    const isApiPath = pathName.startsWith('/api/');
    const isRoadworkDiagnosticRequest = method === 'POST'
      && pathName === '/api/roadwork-helper/diagnostic';
    const isRoadworkDataRead = method === 'GET' && pathName === ROADWORK_HELPER_DATA_PATH;
    const isTrackedRoadworkInput = method === 'POST' && TRACKED_ROADWORK_INPUT_PATHS.has(pathName);
    // Credential checks neither change measurements nor belong in request diagnostics.
    if (pathName === '/api/water-quality/qntech-password') return next();
    const shouldWatchMethod = method === 'POST' || method === 'PUT' || method === 'DELETE';
    const shouldWatchPath = BIGQUERY_IMMEDIATE_SYNC_PREFIXES.some((prefix) => pathName.startsWith(prefix));
    const shouldTriggerSync = shouldWatchMethod
      && shouldWatchPath
      && !pathName.startsWith('/api/auth')
      && pathName !== '/api/preload-trigger';
    const shouldInspect = isApiPath && pathName !== '/api/ping';
    const shouldLogSuccessfulResponse = shouldInspect
      && (DIAGNOSTIC_VERBOSE_INITIAL
        || isRoadworkDiagnosticRequest
        || isRoadworkDataRead
        || isTrackedRoadworkInput
        || (shouldTriggerSync && !STABLE_SUCCESS_MUTATION_PATHS.has(pathName)));

    if (!shouldInspect && !shouldTriggerSync) return next();

    const startedAt = Date.now();
    const requestBody = sanitize(req.body || {});
    const originalEnd = res.end;
    res.end = function wrappedEnd(...args) {
      if (res.statusCode >= 200 && res.statusCode < 400 && shouldTriggerSync) {
        markBackgroundTaskPending('data-sync');
      }

      const shouldLogResponse = shouldLogSuccessfulResponse || (shouldInspect && res.statusCode >= 400);
      if (shouldLogResponse) {
        try {
          const rawResponseText = args?.[0] ? String(args[0]) : '';
          const isSafeSummaryOnly = isRoadworkDataRead || isTrackedRoadworkInput;
          const responseText = pathName === '/api/settings/web-app-credentials'
            ? '<redacted credential response>'
            : isSafeSummaryOnly
              ? '<omitted from minimized diagnostic summary>'
              : rawResponseText.slice(0, 2000);
          let parsedResponse = null;
          let responseCount;
          try {
            parsedResponse = rawResponseText ? JSON.parse(rawResponseText) : null;
            if (Array.isArray(parsedResponse)) {
              responseCount = parsedResponse.length;
            } else if (Array.isArray(parsedResponse?.history)) {
              responseCount = parsedResponse.history.length;
            } else if (Array.isArray(parsedResponse?.data)) {
              responseCount = parsedResponse.data.length;
            } else if (Array.isArray(parsedResponse?.items)) {
              responseCount = parsedResponse.items.length;
            }
          } catch (_) {
            responseCount = undefined;
          }
          const roadworkDataSummary = isRoadworkDataRead && res.statusCode >= 200 && res.statusCode < 400
            ? summarizeRoadworkPayload(parsedResponse)
            : undefined;
          const inputSummary = isTrackedRoadworkInput
            ? summarizeRoadworkInput(method, pathName, req.body || {})
            : undefined;
          const responseError = res.statusCode >= 400 && parsedResponse && typeof parsedResponse === 'object'
            ? String(parsedResponse.userMessage || parsedResponse.message || parsedResponse.error || '').slice(0, 300)
            : undefined;
          const roadworkDiagnosticEvent = isRoadworkDiagnosticRequest
            ? String(requestBody?.event || '').trim().slice(0, 80)
            : '';
          if (roadworkDiagnosticEvent && res.statusCode >= 200 && res.statusCode < 400) {
            const eventDetails = requestBody?.details && typeof requestBody.details === 'object'
              ? requestBody.details
              : {};
            const requestSiteContext = {
              serverRequestedSiteId: String(req.get('x-osoo-site-id') || '').trim(),
              serverResolvedSiteId: String(req.siteContext?.siteId || '').trim(),
              serverResolvedSiteName: String(req.siteContext?.siteName || '').trim(),
            };
            const itemResult = String(eventDetails.result || '').trim().toLowerCase();
            const roadworkDiagnosticFailed = roadworkDiagnosticEvent.endsWith('-failed')
              || roadworkDiagnosticEvent === 'session-unexpected-login-page'
              || ['board-not-found', 'file-injection-failed', 'photo-row-timeout'].includes(itemResult)
              || (roadworkDiagnosticEvent === 'photo-stage-started' && eventDetails.discoverySuccess === false)
              || (roadworkDiagnosticEvent === 'photo-stage-completed' && Number(eventDetails.failedCount || 0) > 0);
            recordDiagnostic(db, appDataPath, {
              level: roadworkDiagnosticFailed ? 'warn' : 'info',
              area: 'roadwork-helper',
              action: roadworkDiagnosticEvent,
              result: roadworkDiagnosticFailed
                ? 'failed'
                : (roadworkDiagnosticEvent === 'photo-stage-completed' ? 'ok' : (itemResult || 'observed')),
              message: 'roadwork helper diagnostic event',
              details: {
                statusCode: res.statusCode,
                durationMs: Date.now() - startedAt,
                ...requestSiteContext,
                ...eventDetails,
              },
            });
          } else {
            recordDiagnostic(db, appDataPath, {
              level: res.statusCode >= 400 ? 'error' : 'info',
              area: 'api',
              action: `${method} ${pathName}`,
              result: res.statusCode >= 400 ? 'failed' : 'ok',
              message: `${method} ${pathName} -> ${res.statusCode}`,
              details: {
                statusCode: res.statusCode,
                durationMs: Date.now() - startedAt,
                responseCount,
                requestSiteContext: {
                  requestedSiteId: String(req.get('x-osoo-site-id') || '').trim(),
                  resolvedSiteId: String(req.siteContext?.siteId || '').trim(),
                  resolvedSiteName: String(req.siteContext?.siteName || '').trim(),
                },
                query: sanitize(req.query || {}),
                body: isTrackedRoadworkInput
                  ? inputSummary
                  : requestBody,
                roadworkDataSummary,
                inputSummary,
                responseError,
                response: (DIAGNOSTIC_VERBOSE_INITIAL || res.statusCode >= 400) && !isSafeSummaryOnly
                  ? responseText
                  : undefined,
              },
            });
          }
          scheduleDiagnosticUpload();
        } catch (error) {
          console.warn('[diagnostic] request log failed:', error.message);
        }
      }
      return originalEnd.apply(this, args);
    };
    return next();
  });

  // --- Tier 0: 즉시 등록 (registry 기반) ---
  const tier0Entries = routeRegistry.filter(r => r.tier === 0);
  for (const entry of tier0Entries) {
    const router = require(entry.module)(...resolveArgs(entry.args, ctx));
    app.use(entry.path, router);
  }

  if (IS_MINIMAL_BUILD) {
    console.log('[Server] minimal build mode: auth routes only');
    return { appDataPath, normalizeLegacyPhotoFiles };
  }

  const workActivityLog = require('./services/workActivityLogService.cjs').createWorkActivityLogService(appDataPath);
  app.use(workActivityLog.middleware);
  const activityRetentionTimer = setInterval(() => {
    try { workActivityLog.prune(); } catch (error) {
      console.error('[activity-log] retention cleanup failed:', error.message);
    }
  }, 6 * 60 * 60 * 1000);
  activityRetentionTimer.unref?.();

  // --- Static file serving ---
  app.use('/uploads', express.static(path.join(appDataPath, 'uploads')));
  app.use('/사진관리', express.static(path.join(appDataPath, '사진관리')));
  // 장비이력 사진은 URL 인코딩/정규화 차이에 영향받지 않는 전용 ASCII 경로도 제공한다.
  app.use('/equipment-photos', express.static(path.join(appDataPath, '사진관리', '장비이력')));
  app.use('/work-record-photos', express.static(path.join(appDataPath, '사진관리', '업무기록')));

  // --- Tier 1: registry 기반 lazy wrapper 등록 ---
  const tier1Entries = routeRegistry.filter(r => r.tier === 1);
  const tier1RouterRefs = {};
  for (const entry of tier1Entries) {
    const entryKey = getTier1EntryKey(entry);
    tier1RouterRefs[entryKey] = null;
    app.use(entry.path, (req, res, next) => {
      if (!tier1RouterRefs[entryKey]) {
        try {
          tier1RouterRefs[entryKey] = require(entry.module)(...resolveArgs(entry.args, ctx));
        } catch (e) {
          console.error(`[Lazy] Tier1 로드 실패 ${entry.path}:`, e.message);
          tier1RouterRefs[entryKey] = 'error';
          return res.status(500).json({ ok: false, error: `Module load failed: ${entry.path}` });
        }
      }
      if (tier1RouterRefs[entryKey] === 'error') {
        return res.status(500).json({ ok: false, error: `Module previously failed: ${entry.path}` });
      }
      tier1RouterRefs[entryKey](req, res, next);
    });
  }

  // --- Tier 2: registry 기반 makeLazy 등록 ---
  for (const entry of routeRegistry.filter(r => r.tier === 2)) {
    app.use(entry.path, makeLazy(entry.module, ...resolveArgs(entry.args, ctx)));
  }

  // --- /api/preload-trigger: registry 기반 자동 로드 ---
  app.post('/api/preload-trigger', (req, res) => {
    res.json({ ok: true });
    setImmediate(() => {
      let i = 0;
      function loadNext() {
        if (i >= tier1Entries.length) return;
        const entry = tier1Entries[i++];
        const entryKey = getTier1EntryKey(entry);
        if (!tier1RouterRefs[entryKey]) {
          try {
            tier1RouterRefs[entryKey] = require(entry.module)(...resolveArgs(entry.args, ctx));
          } catch (e) {
            console.error(`[Preload] Tier1 로드 실패 ${entry.path}:`, e.message);
            tier1RouterRefs[entryKey] = 'error';
          }
        }
        setTimeout(loadNext, 200);
      }
      loadNext();
    });
  });

  const { uploadErrorMiddleware } = require('./middleware/uploadSecurity.cjs');
  app.use(uploadErrorMiddleware);

  initializationTimings.totalMs = Date.now() - initializationStartedAt;
  recordDiagnostic(db, appDataPath, {
    level: 'info',
    area: 'server',
    action: 'startup-ready',
    result: 'ok',
    message: 'local server routes ready',
    details: {
      pid: process.pid,
      timings: initializationTimings,
      tier0RouteCount: tier0Entries.length,
      tier1RouteCount: tier1Entries.length,
    },
  });
  scheduleDiagnosticUpload();

  return { appDataPath, normalizeLegacyPhotoFiles };
}

const API_PORT_MIN = Number(process.env.OSOO_API_PORT_MIN) || 18731;

function runDeferredFullStack() {
  try {
    console.time('[Server] full-stack-init');
    postStartupCtx = registerLazyApplication();
    serverReady = true;
    writePortFileEarly(activeServerPort);
    console.timeEnd('[Server] full-stack-init');
    
    if (!IS_MINIMAL_BUILD) {
      schedulePostStartupTasks();
    }
  } catch (e) {
    serverReady = false;
    runtimePerformanceDiagnostics?.recordFatal('full-stack-initialization-failed', e);
    console.error('[Server] full-stack-init 실패:', e);
    // ping만 살아 있는 반쪽 서버를 정상 서버로 오인하지 않도록 즉시 실패시킨다.
    process.exitCode = 1;
    setTimeout(() => process.exit(1), 100);
  }
}

function startListening(actualPort) {
  activeServerPort = actualPort;
  const server = app.listen(actualPort, '127.0.0.1', () => {
    console.log(`Local Bridge Server running at http://localhost:${actualPort}`);
    if (actualPort !== API_PORT_MIN) {
      console.warn(`[주의] 기본 포트(${API_PORT_MIN})가 이미 사용 중이어서 포트 ${actualPort}로 시작했습니다.`);
    }
    setImmediate(runDeferredFullStack);
  });
  server.on('error', (err) => {
    serverReady = false;
    runtimePerformanceDiagnostics?.recordFatal('server-listen-error', err, { port: actualPort });
    console.error('[Server Error]', err.message);
    if (process.env.ELECTRON === '1') process.exit(1);
  });
}

if (process.env.ELECTRON === '1') {
  const fixedPort = Number(process.env.OSOO_API_PORT) || API_PORT_MIN;
  startListening(fixedPort);
} else {
  const fixedPort = API_PORT_MIN;
  writePortFileEarly(fixedPort);
  const devServer = app.listen(fixedPort, '127.0.0.1', () => {
    console.log(`Local Bridge Server running at http://localhost:${fixedPort}`);
    setImmediate(runDeferredFullStack);
  });
  devServer.on('error', (err) => {
    runtimePerformanceDiagnostics?.recordFatal('server-listen-error', err, { port: fixedPort });
    console.error('[Server Error]', err.message);
    if (err.code === 'EADDRINUSE') {
      console.error(`[Server Error] 현재 환경에서는 로컬 포트 ${fixedPort}를 고정 사용합니다. 기존 프로세스를 종료하고 다시 시작해 주세요.`);
    }
    process.exit(1);
  });
}
