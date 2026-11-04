import { useEffect, useState } from 'react';
import { advanceRoadworkWorkflow, initialRoadworkWorkflow, ROADWORK_LOGIN_EVIDENCE_SCRIPT,
  roadworkWorkflowDiagnostic } from './roadworkSessionWorkflow';

export function useRoadworkSessionWorkflow({ webviewRef, generation, workflowRef, actionEvidenceRef, recordDiagnostic,
  registerKeepAlive, suspendKeepAlive }) {
  const [display, setDisplay] = useState(initialRoadworkWorkflow);
  useEffect(() => {
    const webview = webviewRef.current;
    workflowRef.current = initialRoadworkWorkflow();
    setDisplay(workflowRef.current);
    if (!webview) return undefined;
    let disposed = false, busy = false, epoch = 0, lastSummaryAt = Date.now();
    let lastSignature = '';
    const observe = async () => {
      if (disposed || busy || webviewRef.current !== webview) return;
      busy = true;
      const version = epoch;
      let evidence;
      let deadline;
      try { evidence = await Promise.race([
        webview.executeJavaScript(ROADWORK_LOGIN_EVIDENCE_SCRIPT),
        new Promise((_, reject) => { deadline = window.setTimeout(() => reject(new Error('DOM observation timeout')), 5000); }),
      ]); }
      catch { evidence = { documentReady: false }; }
      finally { window.clearTimeout(deadline); busy = false; }
      if (disposed || version !== epoch || webviewRef.current !== webview) return;
      const now = Date.now();
      const logoutIntent = (actionEvidenceRef.current || []).some(item => item.kind === 'logout-intent' && now - Date.parse(item.at) < 120000);
      const previous = workflowRef.current;
      const next = advanceRoadworkWorkflow(previous, evidence || {}, now, logoutIntent);
      workflowRef.current = next;
      const details = roadworkWorkflowDiagnostic(previous, next, evidence || {});
      const signature = JSON.stringify([next.phase, next.confidence, next.reason, details.evidence]);
      if (signature !== lastSignature || now - lastSummaryAt >= 30 * 60 * 1000) {
        recordDiagnostic(signature !== lastSignature ? 'session-workflow-transition' : 'session-workflow-summary', details);
        lastSignature = signature; lastSummaryAt = now;
        setDisplay(next);
      }
      if (next.phase === 'authenticated' && previous.phase !== 'authenticated')
        registerKeepAlive(webview.getURL?.(), 'dom-authenticated');
      else if (next.phase !== 'authenticated' && next.phase !== previous.phase) suspendKeepAlive();
      if (next.phase === 'reauth-required' && previous.phase !== 'reauth-required')
        registerKeepAlive(webview.getURL?.(), 'unexpected-login-probe');
    };
    const invalidate = event => {
      if (event?.isMainFrame === false) return;
      epoch++;
      workflowRef.current = { ...workflowRef.current, phase: 'unknown', confidence: 'unconfirmed',
        reason: 'navigation-in-progress', candidate: '', candidateCount: 0, candidateSince: 0 };
      setDisplay(workflowRef.current);
      suspendKeepAlive();
    };
    webview.addEventListener('did-start-navigation', invalidate);
    webview.addEventListener('dom-ready', observe);
    webview.addEventListener('did-finish-load', observe);
    const timer = window.setInterval(observe, 2000);
    const keepAliveTimer = window.setInterval(() => {
      if (!disposed && workflowRef.current.phase === 'authenticated')
        registerKeepAlive(webview.getURL?.(), 'authenticated-interval');
    }, 4 * 60 * 1000);
    void observe();
    return () => {
      disposed = true; epoch++;
      workflowRef.current = initialRoadworkWorkflow();
      window.clearInterval(timer);
      window.clearInterval(keepAliveTimer);
      webview.removeEventListener('did-start-navigation', invalidate);
      webview.removeEventListener('dom-ready', observe);
      webview.removeEventListener('did-finish-load', observe);
      suspendKeepAlive();
    };
  }, [webviewRef, generation, workflowRef, actionEvidenceRef, recordDiagnostic, registerKeepAlive, suspendKeepAlive]);
  return display;
}
