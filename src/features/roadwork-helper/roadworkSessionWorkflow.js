// Presence/visibility only. Never read field values, HTML, cookies or tokens.
export function collectRoadworkLoginEvidence() {
  const evidence = { loginPath: /\/security\/login\.do/i.test(location.pathname),
    loginFormVisible: false, verificationVisible: false, dailyFormVisible: false,
    dailyDateVisible: false, dailySaveVisible: false, logoutVisible: false,
    userIdentityVisible: false, expiryNoticeVisible: false, documentReady: document.readyState === 'complete',
    inspectedFrames: 0, inaccessibleFrames: 0 };
  const visited = new Set();
  const visible = element => {
    if (!element?.getClientRects?.().length) return false;
    try { const style = element.ownerDocument.defaultView.getComputedStyle(element);
      return style.display !== 'none' && style.visibility !== 'hidden'; } catch { return false; }
  };
  function inspect(target, depth = 0) {
    if (!target || depth > 3 || visited.has(target) || visited.size >= 12) return;
    visited.add(target);
    let doc;
    try { doc = target.document; if (!doc?.querySelectorAll) return; }
    catch { evidence.inaccessibleFrames++; return; }
    evidence.inspectedFrames++;
    const any = selector => Array.from(doc.querySelectorAll(selector)).some(visible);
    const controls = Array.from(doc.querySelectorAll('button,a,[role="button"],label')).filter(visible).slice(0, 200);
    const label = element => String(element.getAttribute('aria-label') || element.textContent || '').trim().slice(0, 120);
    const verificationField = Array.from(doc.querySelectorAll('input:not([type="hidden"])')).some(element => {
      if (!visible(element)) return false;
      const identifiers = ['id', 'name', 'autocomplete', 'placeholder', 'aria-label'].map(key => element.getAttribute(key) || '').join(' ');
      return /one-time-code|\botp\b|auth.?code|cert.?code|verification.?code|인증번호|인증코드/i.test(identifiers);
    });
    evidence.verificationVisible ||= verificationField;
    const password = any('input[type="password"]');
    const username = any('input[type="text"],input[type="email"],input[autocomplete="username"]');
    evidence.loginFormVisible ||= password && username && controls.some(element => /로그인|sign\s*in|log\s*in/i.test(label(element)));
    evidence.dailyFormVisible ||= any('#DalyOpDllgPros');
    evidence.dailyDateVisible ||= any('#regDate_input,#regDate');
    evidence.dailySaveVisible ||= any('#btn_Save');
    evidence.logoutVisible ||= controls.some(element => /로그아웃|sign\s*out|log\s*out/i.test(label(element)));
    evidence.userIdentityVisible ||= any('[data-authenticated-user],#loginUserName,#userNm,#loginUsrNm');
    evidence.expiryNoticeVisible ||= Array.from(doc.querySelectorAll('[role="alert"],[role="dialog"],.w2window')).filter(visible)
      .some(element => /세션.{0,12}(만료|종료)|로그인.{0,12}(만료|다시)|session\s*(expired|timeout)/i.test(String(element.textContent || '').slice(0, 1000)));
    for (const frame of Array.from(doc.querySelectorAll('iframe,frame')).filter(visible)) {
      try { inspect(frame.contentWindow, depth + 1); } catch { evidence.inaccessibleFrames++; }
    }
  }
  inspect(window);
  return evidence;
}

export const ROADWORK_LOGIN_EVIDENCE_SCRIPT = `(${collectRoadworkLoginEvidence.toString()})()`;

export function initialRoadworkWorkflow() {
  return { phase: 'unknown', confidence: 'unconfirmed', reason: 'not-observed', everAuthenticated: false,
    candidate: '', candidateCount: 0, candidateSince: 0, authenticatedAt: null };
}

export function advanceRoadworkWorkflow(previous, evidence, now = Date.now(), logoutIntent = false) {
  const before = previous || initialRoadworkWorkflow();
  const authenticated = evidence.dailyFormVisible && evidence.dailyDateVisible && evidence.dailySaveVisible
    || evidence.logoutVisible && evidence.userIdentityVisible;
  let candidate = 'unknown';
  let reason = 'insufficient-dom-evidence';
  if (evidence.verificationVisible) { candidate = 'verification-pending'; reason = 'verification-controls-visible'; }
  else if (evidence.loginFormVisible && authenticated) { reason = 'conflicting-dom-evidence'; }
  else if (evidence.loginFormVisible) {
    candidate = before.everAuthenticated ? 'reauth-required' : 'login-pending'; reason = 'login-form-visible';
  } else if (evidence.expiryNoticeVisible && before.everAuthenticated) { candidate = 'reauth-required'; reason = 'expiry-notice-visible'; }
  else if (authenticated && evidence.documentReady) { candidate = 'authenticated'; reason = 'authenticated-dom-visible'; }
  else if (!evidence.documentReady) { reason = 'document-loading'; }
  // A loading screen, unknown frame, URL or HTTP 200 never establishes login.
  const same = before.candidate === candidate;
  const candidateCount = same ? before.candidateCount + 1 : 1;
  const candidateSince = same ? before.candidateSince : now;
  const stable = candidateCount >= 2 && now - candidateSince >= 750;
  const needsConfirmation = candidate === 'authenticated' || candidate === 'reauth-required';
  const phase = needsConfirmation && !stable ? 'confirming' : candidate;
  return { phase, reason: logoutIntent && candidate === 'reauth-required' ? 'logout-intent-observed' : reason,
    confidence: needsConfirmation ? stable ? 'confirmed' : 'partial' : candidate === 'unknown' ? 'unconfirmed' : 'partial',
    everAuthenticated: before.everAuthenticated || phase === 'authenticated',
    authenticatedAt: phase === 'authenticated' ? before.authenticatedAt || new Date(now).toISOString() : before.authenticatedAt,
    candidate, candidateCount, candidateSince };
}

export function roadworkWorkflowDiagnostic(before, after, evidence) {
  const safeEvidence = {};
  for (const key of ['loginPath', 'loginFormVisible', 'verificationVisible', 'dailyFormVisible', 'dailyDateVisible',
    'dailySaveVisible', 'logoutVisible', 'userIdentityVisible', 'expiryNoticeVisible', 'documentReady'])
    safeEvidence[key] = evidence[key] === true;
  for (const key of ['inspectedFrames', 'inaccessibleFrames']) safeEvidence[key] = Math.max(0, Math.min(12, Number(evidence[key]) || 0));
  return { diagnosticRevision: 2, previousPhase: before.phase, phase: after.phase, confidence: after.confidence,
    reason: after.reason, everAuthenticated: after.everAuthenticated, authenticatedAt: after.authenticatedAt,
    evidence: safeEvidence, interpretation: 'Observed DOM workflow; not proof of server authentication or its expiry cause.' };
}
