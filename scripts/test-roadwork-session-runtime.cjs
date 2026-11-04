'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const root = path.resolve(__dirname, '..');
const flush = () => new Promise(resolve => setImmediate(resolve));

async function testPreload() {
  let resolveCredentials, writes = 0, verification = false;
  const fields = ['text', 'password'].map(type => ({
    type, tagName: 'INPUT', isConnected: true, dataset: {},
    getClientRects: () => [1], getAttribute: () => '', dispatchEvent() {},
    set value(_value) { writes++; },
  }));
  const otp = { ...fields[0], getAttribute: key => key === 'autocomplete' ? 'one-time-code' : '' };
  fields[1].form = { querySelector: () => fields[0] };
  const sandbox = {
    require: () => ({ contextBridge: { exposeInMainWorld() {} }, ipcRenderer: {
      invoke: () => new Promise(resolve => { resolveCredentials = resolve; }),
    } }),
    document: { readyState: 'complete', body: {}, querySelector: () => fields[1],
      querySelectorAll: () => verification ? [...fields, otp] : fields },
    location: { pathname: '/security/login.do' },
    window: { addEventListener() {} }, MutationObserver: class { observe() {} },
    getComputedStyle: () => ({ display: 'block', visibility: 'visible' }),
    Event: class {}, console,
  };
  vm.runInNewContext(fs.readFileSync(path.join(root, 'electron/preload-roadwork.cjs'), 'utf8'), sandbox);
  assert.equal(typeof resolveCredentials, 'function');
  verification = true;
  resolveCredentials({ success: true, userId: 'fixture-user', password: 'fixture-password' });
  await flush();
  assert.equal(writes, 0, 'MFA appearing during credential lookup must prevent every credential write');
}

async function testTransport() {
  const source = fs.readFileSync(path.join(root, 'electron/roadworkDumpHelper.cjs'), 'utf8');
  const start = source.indexOf('function stopRoadworkKeepAlive(');
  const end = source.indexOf('function getCanonicalAppDataPath', start);
  assert.ok(end > start);
  let fetchCount = 0, resolveFetch, signal;
  const context = {
    Map, AbortController, AbortSignal, URL, Date, console: { warn() {} }, clearInterval() {},
    roadworkKeepAliveTimers: new Map(), roadworkKeepAliveRequests: new Map(),
    session: { fromPartition: () => ({ fetch: (_url, options) => {
      fetchCount++; signal = options.signal;
      return new Promise(resolve => { resolveFetch = resolve; });
    } }) },
  };
  vm.createContext(context);
  vm.runInContext(source.slice(start, end) + '\nthis.ping=pingRoadworkSession;this.stop=stopRoadworkKeepAlive;', context);
  const first = context.ping('fixture', 'https://nwpo.ex.co.kr:5002/websquare/websquare.jsp');
  assert.equal(context.ping('fixture', 'https://nwpo.ex.co.kr:5002/websquare/websquare.jsp'), first);
  assert.equal(fetchCount, 1, 'Same partition must have only one outstanding maintenance fetch');
  context.stop('fixture');
  assert.equal(signal.aborted, true, 'Suspending maintenance must abort its pending fetch');
  resolveFetch({ ok: true, status: 200, url: 'https://nwpo.ex.co.kr:5002/security/login.do?secret=fixture',
    body: { cancel: async () => {} } });
  const check = await first;
  assert.equal(check.redirectedToLogin, true);
  assert.equal(JSON.stringify(check).includes('secret'), false);
  assert.equal(context.roadworkKeepAliveRequests.size, 0);
}

async function testHook() {
  const helpers = fs.readFileSync(path.join(root, 'src/features/roadwork-helper/roadworkSessionWorkflow.js'), 'utf8').replace(/^export /gm, '');
  const hook = fs.readFileSync(path.join(root, 'src/features/roadwork-helper/useRoadworkSessionWorkflow.js'), 'utf8')
    .replace(/^import[\s\S]*?from ['"][^'"]+['"];\s*/gm, '').replace(/^export /gm, '');
  let cleanup, currentTime = 1000, registrations = 0, suspensions = 0;
  let evidence = { documentReady: true, dailyFormVisible: true, dailyDateVisible: true, dailySaveVisible: true };
  const timers = new Map(), listeners = new Map();
  const webview = { executeJavaScript: async () => evidence, getURL: () => 'https://nwpo.ex.co.kr:5002/websquare/websquare.jsp',
    addEventListener: (key, fn) => listeners.set(key, fn), removeEventListener: key => listeners.delete(key) };
  const workflowRef = { current: null };
  const context = { console, Date: class extends Date { static now() { return currentTime; } },
    useState: () => [null, () => {}], useEffect: fn => { cleanup = fn(); },
    window: { setInterval: (fn, ms) => { timers.set(ms, fn); return ms; },
      clearInterval: ms => timers.delete(ms), setTimeout, clearTimeout } };
  vm.createContext(context);
  vm.runInContext(helpers + '\n' + hook + '\nthis.run=useRoadworkSessionWorkflow;', context);
  context.run({ webviewRef: { current: webview }, generation: 'fixture', workflowRef,
    actionEvidenceRef: { current: [] }, recordDiagnostic() {},
    registerKeepAlive: () => { registrations++; }, suspendKeepAlive: () => { suspensions++; } });
  await flush();
  assert.equal(registrations, 0);
  currentTime += 2000;
  await timers.get(2000)();
  assert.equal(workflowRef.current.phase, 'authenticated');
  assert.equal(registrations, 1);
  evidence = { documentReady: true, verificationVisible: true };
  currentTime += 2000;
  await timers.get(2000)();
  assert.equal(workflowRef.current.phase, 'verification-pending');
  assert.ok(suspensions > 0);
  timers.get(240000)();
  assert.equal(registrations, 1, 'MFA must pause periodic maintenance');
  listeners.get('did-start-navigation')({ isMainFrame: true });
  assert.equal(workflowRef.current.phase, 'unknown');
  cleanup();
  assert.equal(timers.size, 0);
  assert.equal(listeners.size, 0);
}

(async () => {
  await testPreload();
  await testTransport();
  await testHook();
  console.log('PASS: actual preload MFA race guard and Electron single-flight/abort/privacy fixtures; no real portal access.');
})().catch(error => { console.error(error); process.exitCode = 1; });
