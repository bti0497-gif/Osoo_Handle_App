'use strict';

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn, spawnSync } = require('child_process');
const Database = require('better-sqlite3');
const { importWatchdogDiagnostics } = require('../server/services/watchdogDiagnosticImportService.cjs');
const { createServerRecoveryPolicy } = require('../electron/serverRecoveryPolicy.cjs');

const root = path.resolve(__dirname, '..');
const executable = path.join(root, 'watchdog', 'dist', 'OsooWatchdog.exe');
assert.ok(fs.existsSync(executable), 'watchdog executable is missing; run watchdog/build-watchdog.ps1');
const builderConfig = fs.readFileSync(path.join(root, 'electron-builder.config.cjs'), 'utf8');
const installerGuard = fs.readFileSync(path.join(root, 'scripts', 'installer-process-guard.nsh'), 'utf8');
const installerHooks = fs.readFileSync(path.join(root, 'scripts', 'installer-hooks.nsh'), 'utf8');
const integratedInstaller = fs.readFileSync(path.join(root, 'scripts', 'build-integrated-installer.ps1'), 'utf8');
const packageJson = fs.readFileSync(path.join(root, 'package.json'), 'utf8');
const mainProcess = fs.readFileSync(path.join(root, 'electron', 'main.cjs'), 'utf8');
const devRunner = fs.readFileSync(path.join(root, 'run-all.cjs'), 'utf8');
const appSource = fs.readFileSync(path.join(root, 'src', 'App.jsx'), 'utf8');
const watchdogSource = fs.readFileSync(path.join(root, 'watchdog', 'OsooWatchdog.cs'), 'utf8');
const serverIndex = fs.readFileSync(path.join(root, 'server', 'index.cjs'), 'utf8');
assert.ok(builderConfig.includes("watchdog/dist/OsooWatchdog.exe"), 'watchdog is not packaged as an extra resource');
assert.ok(builderConfig.includes("include: 'scripts/installer-hooks.nsh'"), 'normal installer does not use watchdog hooks');
assert.ok(installerHooks.includes('!insertmacro InstallOsooWatchdog'), 'normal installer does not install watchdog');
assert.ok(installerGuard.includes('schtasks /Create /F /SC ONLOGON'), 'watchdog scheduled task registration is missing');
assert.ok(installerGuard.includes('schtasks /Delete /F /TN "Osoo Handle App Watchdog"'), 'watchdog scheduled task cleanup is missing');
assert.ok(installerGuard.includes('taskkill /F /T /IM "OsooWatchdog.exe"'), 'installer does not stop watchdog before replacing the app');
assert.ok(installerGuard.includes('WriteRegStr HKLM "Software\\Microsoft\\Windows\\CurrentVersion\\Run"'), 'watchdog startup fallback is missing');
assert.ok(installerGuard.includes('application installation will continue without watchdog'), 'watchdog failure must not cancel application installation');
assert.ok(!installerGuard.includes('Abort "Failed to install Osoo Handle App watchdog."'), 'watchdog copy failure still cancels installation');
assert.ok(!installerGuard.includes('Abort "Failed to register Osoo Handle App watchdog task."'), 'watchdog registration failure still cancels installation');
assert.ok(integratedInstaller.includes("'  !insertmacro InstallOsooWatchdog'"), 'integrated installer does not install watchdog');
assert.ok(packageJson.includes('watchdog:build'), 'release scripts do not rebuild watchdog');
assert.ok(mainProcess.includes("app.exit(0)"), 'duplicate Electron instances are not terminated before initialization');
assert.ok(mainProcess.indexOf('app.exit(0)') < mainProcess.indexOf('app.whenReady()'), 'duplicate-instance exit must precede app initialization');
assert.ok(mainProcess.includes("['update', 'full-exit'].forEach((reason) =>"), 'manual relaunch does not clear a prior full-exit watchdog lock after the server is ready');
assert.ok(mainProcess.includes('waitForServerReadyAndClearMaintenanceLocks'), 'server-ready maintenance lock recovery contract is missing');
assert.ok(/catch\r?\n\s*\{/.test(watchdogSource) && watchdogSource.includes('return true;'), 'watchdog does not fail safe when process path inspection is denied');
assert.ok(watchdogSource.includes('TimeSpan.FromMinutes(1)') && watchdogSource.includes('lastStatusKey'), 'watchdog status writes are not throttled for always-on field PCs');
assert.ok(watchdogSource.includes('version=1.0.15'), 'watchdog behavioral changes did not bump the diagnostic version');
assert.ok(watchdogSource.includes('remote-input-state.json') && watchdogSource.includes('SetWindowsHookEx'), 'diagnostic-only input provenance monitor is missing');
assert.ok(!/VkCode\.ToString|ScanCode\.ToString|Position\.X\.ToString|Position\.Y\.ToString/.test(watchdogSource), 'input-monitor must not serialize keys or pointer coordinates');
assert.ok(watchdogSource.includes('remote-input-observation') && watchdogSource.includes('foreground-app-input-aggregate;origin-unverified'), 'watchdog does not persist low-volume, foreground-only input summaries');
assert.ok(watchdogSource.includes('nextInputObservationAtTicks = now.AddSeconds(30).Ticks'), 'watchdog input summaries are not rate-limited to 30-second windows');
assert.ok(watchdogSource.includes('mouseInjectedLast5Seconds') && watchdogSource.includes('mouseNonInjectedLast5Seconds'), 'watchdog mouse input summary lacks recent five-second counts');
assert.ok(watchdogSource.includes('lastInputAgeMs') && watchdogSource.includes('lastInjectedMouseAgeMs') && watchdogSource.includes('lastNonInjectedMouseAgeMs'), 'watchdog input summary lacks keyboard/mouse recency fields');
assert.ok(watchdogSource.includes('windowStartedAt') && watchdogSource.includes('lastMouseAgeMs'), 'watchdog observation lacks a time window anchor or mouse recency');
assert.ok(watchdogSource.includes('app-heartbeat.json') && watchdogSource.includes('TryGetFreshHeartbeatProcessId'), 'watchdog does not scope input observation to the fresh Electron app PID');
assert.ok(watchdogSource.includes('--monitor-only') && watchdogSource.includes('DiagnosticMonitorMutexName'), 'watchdog is missing its isolated, non-restarting diagnostic mode');
assert.ok(devRunner.includes('startDevelopmentInputMonitor') && devRunner.includes("'--monitor-only'"), 'dev:all does not start the diagnostic-only watchdog for remote input tests');
assert.ok(devRunner.includes('killProcessTree(diagnosticWatchdog)'), 'dev:all does not stop its diagnostic watchdog during shutdown');
assert.ok(watchdogSource.includes('RefreshRemoteSessionState()') && watchdogSource.includes('remote-session-state.json'), 'watchdog does not publish its remote-session signal');
assert.ok(watchdogSource.includes('DetectRustDeskSession') && watchdogSource.includes('DetectChromeRemoteDesktopSession'), 'watchdog remote detection sources are incomplete');
assert.ok(watchdogSource.includes('visible-remote-session-window') && watchdogSource.includes('client-connected-event'), 'watchdog remote evidence contract is incomplete');
assert.ok(!/teamviewer|anydesk|parsec|todesk|sunlogin|rdpclip/i.test(watchdogSource), 'watchdog still treats an excluded remote tool as a detection source');
assert.ok(watchdogSource.includes('update-uac-observation') && watchdogSource.includes('UpdateUacObservationPath'), 'watchdog does not persist update/UAC observation state');
assert.ok(watchdogSource.includes('Process.GetProcessesByName("Consent")'), 'watchdog does not observe the Windows UAC consent process during update maintenance');
assert.ok(mainProcess.includes("appendElectronRecoveryDiagnostic('runtime-telemetry', 'observed'") && mainProcess.includes('process.getProcessMemoryInfo()'), 'Electron runtime memory telemetry contract is missing');
assert.ok(serverIndex.includes("action: 'runtime-telemetry'") && serverIndex.includes('process.memoryUsage()'), 'embedded server runtime memory telemetry contract is missing');
assert.ok(watchdogSource.includes('MonitorEmbeddedServer(appPath)') && watchdogSource.includes('IsDedicatedServerReachable()'), 'watchdog does not verify the embedded server port while the app process is alive');
assert.ok(watchdogSource.includes('heartbeat.ServerReady') && watchdogSource.includes('IsFreshAppHeartbeat(heartbeat)'), 'watchdog may treat a merely listening port as login-ready');
assert.ok(watchdogSource.includes('server-recovery') && watchdogSource.includes('TryTerminateApp(appPath)'), 'watchdog cannot recover an app whose embedded server remains unavailable');
assert.ok(watchdogSource.includes('IsFreshAppHeartbeat') && watchdogSource.includes('LiveAppServerRecoveryGrace'), 'fresh Electron heartbeat is not given a server-only recovery grace period');
assert.ok(watchdogSource.includes('server-recovery-request.json') && watchdogSource.includes('RequestEmbeddedServerRecovery'), 'watchdog does not request server-only recovery before restarting Electron');
assert.ok(watchdogSource.includes('server-recovery-response.json') && watchdogSource.includes('ShouldWaitForElectronServerDecision'), 'watchdog does not wait for Electron recovery decisions');
assert.ok(watchdogSource.includes('heartbeat.SessionActive || heartbeat.WindowVisible'), 'watchdog may restart Electron during an active field workflow');
assert.ok(mainProcess.includes('app-heartbeat.json') && mainProcess.includes('startWatchdogHeartbeat()'), 'Electron does not publish its embedded-server heartbeat to the watchdog');
assert.ok(mainProcess.includes('writeWatchdogServerRecoveryResponse') && mainProcess.includes('serverHealthRetryAfterAt'), 'Electron does not answer watchdog recovery requests with retry state');
assert.ok(mainProcess.includes("notifyRendererServerRecovery('server-restarting')") && mainProcess.includes("notifyRendererServerRecovery('server-ready')"), 'Electron server recovery progress is not reported to the renderer');
assert.ok(mainProcess.includes('arbitrateEmbeddedServerHealth') && mainProcess.includes("source: 'watchdog-request'") && mainProcess.includes("source: 'electron-guard'"), 'watchdog and Electron health checks do not share one recovery arbiter');
assert.ok(mainProcess.includes('SERVER_TRANSIENT_HEALTH_GRACE_MS = 60_000'), 'low-spec live server delay grace is missing');
assert.ok(!/processWatchdogServerRecoveryRequest[\s\S]*?forceEmbeddedServerRecovery\('watchdog-server-only-request'/.test(mainProcess), 'watchdog request bypasses the shared server recovery priority policy');
assert.ok(appSource.includes("osoo:background-session-suspended") && appSource.includes("osoo:background-session-restored"), 'background tasks are not suspended until the recovered server session is restored');
assert.ok(mainProcess.includes('app:reportRendererReady') && mainProcess.includes('renderer-clean-boot'), 'Electron does not detect a renderer startup failure or request a clean recovery');
assert.ok(mainProcess.includes('electron-recovery-events.jsonl'), 'Electron renderer recovery diagnostics are not persisted for later upload');
assert.ok(mainProcess.includes('emergency-recovery-request.json') && mainProcess.includes('requestExternalEmergencyRecovery'), 'Electron cannot hand off a failed renderer recovery to the external watchdog');
assert.ok(watchdogSource.includes('TryReadEmergencyRecoveryRequest') && watchdogSource.includes('HandleEmergencyRecovery') && watchdogSource.includes('emergency-recovery'), 'watchdog does not process an explicit emergency recovery handoff');
assert.ok(serverIndex.includes('setInterval(() =>') && serverIndex.includes('importWatchdogDiagnostics(db, appDataPath)'), 'watchdog diagnostics are not imported while the app remains running');
assert.ok(serverIndex.includes('createServerPerformanceDiagnosticService') && serverIndex.includes('runtimePerformanceDiagnostics.middleware'), 'server event-loop and slow API diagnostics are not installed');
assert.ok(serverIndex.includes('coreServiceLoadMs') && serverIndex.includes('diagnosticServiceLoadMs'), 'server startup diagnostics do not identify slow core service loading');
assert.ok(mainProcess.includes(".slice(-4_000)") && mainProcess.includes("appendElectronRecoveryDiagnostic('embedded-server-process'"), 'server process exit diagnostics do not retain the final stderr trail');

const transientPolicy = createServerRecoveryPolicy({ transientGraceMs: 60_000, startupGraceMs: 120_000 });
assert.strictEqual(transientPolicy.evaluate({
  health: { healthy: false, reason: 'ping-timeout' },
  processAlive: true,
  serverAgeMs: 300_000,
  nowMs: 0,
}).decision, 'defer-transient-delay');
assert.strictEqual(transientPolicy.evaluate({
  health: { healthy: false, reason: 'request-error-ETIMEDOUT' },
  processAlive: true,
  serverAgeMs: 330_000,
  nowMs: 30_000,
}).decision, 'defer-transient-delay');
assert.strictEqual(transientPolicy.evaluate({
  health: { healthy: false, reason: 'ping-timeout' },
  processAlive: true,
  serverAgeMs: 360_000,
  nowMs: 60_000,
}).decision, 'recover-sustained-failure');

const resetPolicy = createServerRecoveryPolicy({ transientGraceMs: 60_000, startupGraceMs: 120_000 });
resetPolicy.evaluate({ health: { healthy: false, reason: 'ping-timeout' }, processAlive: true, serverAgeMs: 300_000, nowMs: 0 });
assert.strictEqual(resetPolicy.evaluate({
  health: { healthy: true, reason: 'ok' },
  processAlive: true,
  serverAgeMs: 310_000,
  nowMs: 10_000,
}).decision, 'healthy');
assert.strictEqual(resetPolicy.evaluate({
  health: { healthy: false, reason: 'ping-timeout' },
  processAlive: true,
  serverAgeMs: 370_000,
  nowMs: 70_000,
}).decision, 'defer-transient-delay');

const priorityPolicy = createServerRecoveryPolicy({ transientGraceMs: 60_000, startupGraceMs: 120_000 });
assert.strictEqual(priorityPolicy.evaluate({
  health: { healthy: false, reason: 'server-not-ready' },
  processAlive: true,
  serverAgeMs: 30_000,
  nowMs: 30_000,
}).decision, 'defer-startup');
assert.strictEqual(priorityPolicy.evaluate({
  health: { healthy: false, reason: 'instance-token-mismatch' },
  processAlive: true,
  serverAgeMs: 30_000,
  nowMs: 30_000,
}).decision, 'recover-hard-failure');
assert.strictEqual(priorityPolicy.evaluate({
  health: { healthy: false, reason: 'server-process-missing' },
  processAlive: false,
  serverAgeMs: Number.POSITIVE_INFINITY,
  recoveryInProgress: true,
  nowMs: 30_000,
}).decision, 'defer-recovery-in-progress');

require('./validate-field-transition.cjs');
const testRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'osoo-watchdog-'));
const fakeApp = path.join(testRoot, 'Osoo Handle App.exe');
fs.copyFileSync(executable, fakeApp);

function run(runtime, extraArgs) {
  const result = spawnSync(executable, [
    '--once', '--dry-run', '--no-delay', '--simulate-process-absent',
    '--app', fakeApp, '--runtime', runtime,
    ...(extraArgs || []),
  ], { windowsHide: true, timeout: 10_000 });
  assert.strictEqual(result.status, 0, result.error?.message || `watchdog exited ${result.status}`);
  return JSON.parse(fs.readFileSync(path.join(runtime, 'watchdog-status.json'), 'utf8'));
}

try {
  const transitionRuntime = path.join(testRoot, 'transition');
  const selection = path.join(transitionRuntime, 'Osoo_FieldApp_DotNet', 'active-app.txt');
  fs.mkdirSync(path.dirname(selection), { recursive: true });
  fs.writeFileSync(selection, 'dotnet');
  assert.strictEqual(run(transitionRuntime).state, 'maintenance');
  fs.writeFileSync(selection, 'electron');
  assert.strictEqual(run(transitionRuntime).state, 'dry-run-restart');
  const restartRuntime = path.join(testRoot, 'restart');
  const restartStatus = run(restartRuntime);
  assert.strictEqual(restartStatus.state, 'dry-run-restart');
  const remoteState = JSON.parse(fs.readFileSync(path.join(restartRuntime, 'remote-session-state.json'), 'utf8'));
  assert.strictEqual(remoteState.version, '1.0.15');
  assert.ok(watchdogSource.includes('entry.InstanceId & 0xFFFF'), 'Chrome Remote Desktop detector must extract the displayed event ID from InstanceId');
  assert.ok(watchdogSource.includes('hostProcessCount') && watchdogSource.includes('visibleSessionWindow'), 'remote observations must separate process presence from session evidence');
  assert.ok(['active', 'clear', 'unknown'].includes(remoteState.state));
  assert.ok(['active', 'clear', 'unknown'].includes(remoteState.sources.rustDesk));
  assert.ok(['active', 'clear', 'unknown'].includes(remoteState.sources.chromeRemoteDesktop));
  assert.ok(remoteState.observedTools.every((tool) => ['RustDesk', 'Chrome Remote Desktop'].includes(tool)));
  assert.ok(watchdogSource.includes('remote-session-observations.jsonl'), 'watchdog does not persist structured remote observations');
  assert.ok(!JSON.stringify(remoteState).match(/@|\b\d{1,3}(?:\.\d{1,3}){3}\b|TeamViewer/i), 'remote signal contains an identity, IP address, or excluded tool');
  const restartEvents = fs.readFileSync(path.join(restartRuntime, 'watchdog-events.jsonl'), 'utf8')
    .trim().split(/\r?\n/).map((line) => JSON.parse(line));
  const restartDiagnostic = restartEvents.find((event) => event.action === 'app-restart' && event.result === 'dry-run');
  assert.ok(restartDiagnostic?.details.includes('trigger=simulate-app-absent'), 'app restart diagnostic does not record its trigger');
  assert.ok(restartDiagnostic?.details.includes('observedAppProcesses='), 'app restart diagnostic does not record observed processes');
  assert.ok(restartDiagnostic?.details.includes('heartbeat='), 'app restart diagnostic does not record heartbeat state');

  const diagnosticOnlyRuntime = path.join(testRoot, 'diagnostic-only');
  const diagnosticOnlyRun = spawnSync(executable, [
    '--once', '--dry-run', '--no-delay', '--simulate-process-absent', '--monitor-only',
    '--app', fakeApp, '--runtime', diagnosticOnlyRuntime,
  ], { windowsHide: true, timeout: 10_000 });
  assert.strictEqual(diagnosticOnlyRun.status, 0, diagnosticOnlyRun.error?.message || 'diagnostic-only watchdog failed');
  assert.ok(['active', 'clear', 'unknown'].includes(JSON.parse(fs.readFileSync(path.join(diagnosticOnlyRuntime, 'remote-session-state.json'), 'utf8')).state));
  assert.ok(!fs.existsSync(path.join(diagnosticOnlyRuntime, 'watchdog-status.json')), 'diagnostic-only mode must not publish a supervisor restart status');
  assert.ok(!fs.readFileSync(path.join(diagnosticOnlyRuntime, 'watchdog-events.jsonl'), 'utf8').includes('app-restart'), 'diagnostic-only mode must never request an app restart');

  const lockedRuntime = path.join(testRoot, 'locked');
  fs.mkdirSync(lockedRuntime, { recursive: true });
  fs.writeFileSync(path.join(lockedRuntime, 'maintenance.json'), JSON.stringify({
    reason: 'update',
    createdAt: new Date().toISOString(),
    expiresAt: new Date(Date.now() + 60_000).toISOString(),
    requestedBy: 'test',
  }));
  const lockedStatus = run(lockedRuntime);
  assert.strictEqual(lockedStatus.state, 'maintenance');
  assert.strictEqual(lockedStatus.maintenanceReason, 'update');
  assert.ok(fs.existsSync(path.join(lockedRuntime, 'update-uac-observation.json')), 'update maintenance did not persist UAC observation state');
  const lockedEvents = fs.readFileSync(path.join(lockedRuntime, 'watchdog-events.jsonl'), 'utf8')
    .trim().split(/\r?\n/).map((line) => JSON.parse(line));
  assert.ok(lockedEvents.some((event) => event.action === 'update-uac-observation' && event.result === 'started'), 'update/UAC observation did not start under the update maintenance lock');

  const expiredRuntime = path.join(testRoot, 'expired');
  fs.mkdirSync(expiredRuntime, { recursive: true });
  fs.writeFileSync(path.join(expiredRuntime, 'maintenance.json'), JSON.stringify({
    reason: 'update',
    createdAt: new Date(Date.now() - 120_000).toISOString(),
    expiresAt: new Date(Date.now() - 60_000).toISOString(),
    requestedBy: 'test',
  }));
  const expiredStatus = run(expiredRuntime);
  assert.strictEqual(expiredStatus.state, 'dry-run-restart');
  assert.ok(!fs.existsSync(path.join(expiredRuntime, 'maintenance.json')));

  const malformedRuntime = path.join(testRoot, 'malformed');
  fs.mkdirSync(malformedRuntime, { recursive: true });
  fs.writeFileSync(path.join(malformedRuntime, 'maintenance.json'), '{broken-json');
  const malformedStatus = run(malformedRuntime);
  assert.strictEqual(malformedStatus.state, 'dry-run-restart');
  assert.ok(!fs.existsSync(path.join(malformedRuntime, 'maintenance.json')));

  const emergencyRuntime = path.join(testRoot, 'emergency');
  fs.mkdirSync(emergencyRuntime, { recursive: true });
  fs.writeFileSync(path.join(emergencyRuntime, 'emergency-recovery-request.json'), JSON.stringify({
    requestId: 'test-emergency-recovery',
    requestedAt: new Date().toISOString(),
    expiresAt: new Date(Date.now() + 60_000).toISOString(),
    reason: 'renderer-ready-timeout-after-clean-boot',
  }));
  const emergencyStatus = run(emergencyRuntime);
  assert.strictEqual(emergencyStatus.state, 'emergency-recovery-dry-run');
  assert.ok(!fs.existsSync(path.join(emergencyRuntime, 'emergency-recovery-request.json')));

  const emergencyLockedRuntime = path.join(testRoot, 'emergency-locked');
  fs.mkdirSync(emergencyLockedRuntime, { recursive: true });
  fs.writeFileSync(path.join(emergencyLockedRuntime, 'maintenance.json'), JSON.stringify({
    reason: 'full-exit',
    createdAt: new Date().toISOString(),
    expiresAt: new Date(Date.now() + 60_000).toISOString(),
    requestedBy: 'test',
  }));
  fs.writeFileSync(path.join(emergencyLockedRuntime, 'emergency-recovery-request.json'), JSON.stringify({
    requestId: 'test-emergency-locked',
    requestedAt: new Date().toISOString(),
    expiresAt: new Date(Date.now() + 60_000).toISOString(),
    reason: 'renderer-ready-timeout-after-clean-boot',
  }));
  const emergencyLockedStatus = run(emergencyLockedRuntime);
  assert.strictEqual(emergencyLockedStatus.state, 'maintenance');
  assert.ok(fs.existsSync(path.join(emergencyLockedRuntime, 'emergency-recovery-request.json')));

  const singletonRuntime = path.join(testRoot, 'singleton');
  const firstInstance = spawn(executable, [
    '--dry-run', '--no-delay', '--simulate-process-absent', '--interval', '30',
    '--app', fakeApp, '--runtime', singletonRuntime,
  ], { windowsHide: true, stdio: 'ignore' });
  spawnSync('powershell', ['-NoProfile', '-Command', 'Start-Sleep -Milliseconds 500'], { windowsHide: true });
  const duplicate = spawnSync(executable, [
    '--once', '--dry-run', '--app', fakeApp, '--runtime', singletonRuntime,
  ], { windowsHide: true, timeout: 10_000 });
  assert.strictEqual(duplicate.status, 2);
  firstInstance.kill();

  const importAppData = path.join(testRoot, 'import-app-data');
  const importRuntime = path.join(importAppData, 'runtime');
  run(importRuntime);
  const db = new Database(':memory:');
  try {
    db.exec(`
      CREATE TABLE app_settings (id INTEGER PRIMARY KEY, site_id TEXT, site_name TEXT);
      INSERT INTO app_settings VALUES (1, 'site-test', '테스트현장');
      CREATE TABLE app_diagnostic_logs (
        id INTEGER PRIMARY KEY AUTOINCREMENT, created_at TEXT, level TEXT, area TEXT,
        action TEXT, result TEXT, message TEXT, details_json TEXT, site_id TEXT,
        site_name TEXT, app_version TEXT, uploaded_at TEXT, drive_file_id TEXT,
        drive_web_view_link TEXT, upload_attempts INTEGER DEFAULT 0, upload_error TEXT
      );
    `);
    fs.appendFileSync(path.join(importRuntime, 'remote-session-observations.jsonl'), `${JSON.stringify({
      observation_id: 'input-sanitizer-test',
      createdAt: new Date().toISOString(),
      version: '1.0.13',
      detector_version: '4',
      area: 'watchdog',
      action: 'remote-input-observation',
      result: 'active',
      overall_state: 'active',
      decision_reason: 'foreground-app-input-aggregate;origin-unverified',
      rustdesk_state: 'clear',
      chrome_state: 'active',
      raw_signals: { inputObservation: { keyboardInjected: 4, keyboardNonInjected: 2, lastKeyboardAgeMs: 230, apiKey: 'must-be-redacted' } },
    })}\n`, 'utf8');
    const firstImport = importWatchdogDiagnostics(db, importAppData);
    assert.ok(firstImport.imported >= 1);
    assert.strictEqual(db.prepare("SELECT COUNT(*) count FROM app_diagnostic_logs WHERE area = 'watchdog'").get().count, firstImport.imported);
    const inputDiagnostic = JSON.parse(db.prepare("SELECT details_json FROM app_diagnostic_logs WHERE action = 'remote-input-observation'").get().details_json);
    assert.equal(inputDiagnostic.rawSignals.inputObservation.keyboardInjected, 4, 'safe keyboard aggregate must survive watchdog import and diagnostic sanitization');
    assert.equal(inputDiagnostic.rawSignals.inputObservation.keyboardNonInjected, 2);
    assert.equal(inputDiagnostic.rawSignals.inputObservation.lastKeyboardAgeMs, 230);
    assert.equal(inputDiagnostic.rawSignals.inputObservation.apiKey, '<redacted>', 'real secret fields must still be redacted');
    const secondImport = importWatchdogDiagnostics(db, importAppData);
    assert.strictEqual(secondImport.imported, 0);

    fs.writeFileSync(path.join(importRuntime, 'electron-recovery-events.jsonl'), `${JSON.stringify({
      createdAt: new Date().toISOString(),
      version: 'test',
      area: 'electron',
      action: 'renderer-startup',
      result: 'failed',
      details: { phase: 'renderer-clean-boot' },
    })}\n`);
    const electronImport = importWatchdogDiagnostics(db, importAppData);
    assert.strictEqual(electronImport.imported, 1);
    assert.strictEqual(db.prepare("SELECT COUNT(*) count FROM app_diagnostic_logs WHERE area = 'electron'").get().count, 1);
  } finally {
    db.close();
  }

  console.log('✓ watchdog restart, locks, single-instance, and Drive diagnostic handoff simulations passed');
} finally {
  fs.rmSync(testRoot, { recursive: true, force: true });
}
