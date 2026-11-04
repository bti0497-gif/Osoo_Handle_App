'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const root = path.resolve(__dirname, '..');
const file = path.join(root, 'src/features/roadwork-helper/roadworkSessionWorkflow.js');
const code = fs.readFileSync(file, 'utf8').replace(/^export /gm, '');
const { initialRoadworkWorkflow: initial, advanceRoadworkWorkflow: advance, roadworkWorkflowDiagnostic: diagnostic,
  script } = new Function(code + '\nreturn {initialRoadworkWorkflow,advanceRoadworkWorkflow,roadworkWorkflowDiagnostic,script:ROADWORK_LOGIN_EVIDENCE_SCRIPT};')();
const now = Date.parse('2026-11-04T01:00:00Z');
let state = initial();
state = advance(state, { documentReady: true, loginPath: false }, now);
assert.equal(state.phase, 'unknown', 'URL change or HTTP success alone must not establish authentication');
state = advance(state, { documentReady: true, loginFormVisible: true, loginPath: true }, now + 1000);
assert.equal(state.phase, 'login-pending'); assert.equal(state.everAuthenticated, false);
state = advance(state, { documentReady: true, loginFormVisible: true, verificationVisible: true }, now + 2000);
assert.equal(state.phase, 'verification-pending', 'Verification takes precedence over a remaining login form');
assert.equal(state.everAuthenticated, false);
const authenticated = { documentReady: true, dailyFormVisible: true, dailyDateVisible: true, dailySaveVisible: true };
state = advance(state, authenticated, now + 3000); assert.equal(state.phase, 'confirming');
state = advance(state, authenticated, now + 3500); assert.equal(state.phase, 'confirming', 'Repeated synchronous events are not stable confirmation');
state = advance(state, authenticated, now + 5000); assert.equal(state.phase, 'authenticated');
assert.equal(state.confidence, 'confirmed'); assert.equal(state.everAuthenticated, true);
state = advance(state, { documentReady: false }, now + 6000);
assert.equal(state.phase, 'unknown', 'Navigation/loading must suspend the judgement, not declare expiry');
state = advance(state, { documentReady: true, loginFormVisible: true }, now + 7000);
assert.equal(state.phase, 'confirming');
state = advance(state, { documentReady: true, loginFormVisible: true }, now + 9000, true);
assert.equal(state.phase, 'reauth-required'); assert.equal(state.reason, 'logout-intent-observed');
state = advance(state, { documentReady: true, verificationVisible: true }, now + 10000);
assert.equal(state.phase, 'verification-pending', 'Reverification is a waiting state, not a keepalive failure');
let cheongju = advance(initial(), authenticated, now);
cheongju = advance(cheongju, authenticated, now + 2000);
assert.equal(cheongju.phase, 'authenticated', 'Sites without MFA may skip the verification stage based on positive evidence');
let conflict = advance(state, { ...authenticated, loginFormVisible: true }, now + 11000);
assert.equal(conflict.phase, 'unknown'); assert.equal(conflict.reason, 'conflicting-dom-evidence');
const safe = diagnostic(initial(), cheongju, { ...authenticated, password: 'SENSITIVE', html: 'SENSITIVE', token: 'SENSITIVE', cookie: 'SENSITIVE' });
assert(!JSON.stringify(safe).includes('SENSITIVE'), 'Diagnostic output must allowlist only fixed booleans/counts');

function frame({ login = false, otp = false, daily = false, hiddenOtp = false, children = [] } = {}) {
  const doc = { readyState: 'complete', defaultView: { getComputedStyle: () => ({ display: 'block', visibility: 'visible' }) } };
  const element = (attributes = {}, text = '', shown = true) => ({ ownerDocument: doc, textContent: text,
    get value() { throw Error('Input values must never be read'); },
    getClientRects: () => shown ? [{}] : [], getAttribute: key => attributes[key] || null });
  const password = element({ type: 'password' });
  const username = element({ type: 'text', autocomplete: 'username' });
  const verification = element({ autocomplete: 'one-time-code', placeholder: '인증번호' }, '', !hiddenOtp);
  const loginButton = element({}, '로그인'); const verifyButton = element({}, '인증 확인');
  const dailyElement = element();
  const frames = children.map(child => { const item = element(); item.contentWindow = child; return item; });
  doc.querySelectorAll = selector => {
    if (selector === 'button,a,[role="button"],label') return [...(login ? [loginButton] : []), ...(otp || hiddenOtp ? [verifyButton] : [])];
    if (selector === 'input:not([type="hidden"])') return [...(login ? [username, password] : []), ...(otp || hiddenOtp ? [verification] : [])];
    if (selector === 'input[type="password"]') return login ? [password] : [];
    if (selector.startsWith('input[type="text"]')) return login ? [username] : [];
    if (['#DalyOpDllgPros', '#regDate_input,#regDate', '#btn_Save'].includes(selector)) return daily ? [dailyElement] : [];
    if (selector === 'iframe,frame') return frames;
    return [];
  };
  return { document: doc };
}
function inspect(target) {
  return vm.runInNewContext(script, { window: target, document: target.document, location: { pathname: '/websquare/websquare.jsp' } });
}
let evidence = inspect(frame({ login: true })); assert.equal(evidence.loginFormVisible, true);
evidence = inspect(frame({ otp: true, children: [frame({ daily: true })] }));
assert.equal(evidence.verificationVisible, true); assert.equal(evidence.dailyFormVisible, true);
assert.equal(advance(initial(), evidence, now).phase, 'verification-pending', 'MFA overlay must prevent a background work form proving login');
evidence = inspect(frame({ hiddenOtp: true, daily: true })); assert.equal(evidence.verificationVisible, false);
assert.equal(evidence.dailySaveVisible, true);
const crossOrigin = {}; Object.defineProperty(crossOrigin, 'document', { get() { throw Error('cross-origin'); } });
evidence = inspect(frame({ children: [crossOrigin] })); assert.equal(evidence.inaccessibleFrames, 1);
assert.equal(advance(initial(), evidence, now).phase, 'unknown');
console.log('PASS: actual DOM collector and workflow; login/MFA/direct login, stable confirmation, ambiguous/hidden/cross-origin DOM, logout intent, reauthentication and credential-free diagnostics. No real authentication used.');
