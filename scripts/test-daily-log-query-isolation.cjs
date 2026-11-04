'use strict';

const fs = require('node:fs');
const path = require('node:path');
const assert = require('node:assert/strict');
const root = path.resolve(__dirname, '..');
const source = fs.readFileSync(path.join(root, 'src/features/dailylog/useDailyLogPreview.js'), 'utf8');
// Execute the actual hook with deterministic hook/effect scheduling and fake
// Model promises. No operational server, DB, credentials or browser is opened.
const body = source.replace(/^import .*;\r?\n/gm, '').replace('export function useDailyLogPreview', 'function useDailyLogPreview');
function deferred() {
    let resolve, reject;
    const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
    return { promise, resolve, reject };
}
async function flush() { for (let i = 0; i < 12; i++) await Promise.resolve(); }

function harness(initialProps) {
    let props = initialProps, cursor = 0, queued = false, mounted = true, output;
    const slots = [], effects = [], manifests = [], pageCalls = [], timers = new Map();
    let timerId = 0;
    const same = (a, b) => a && b && a.length === b.length && a.every((v, i) => Object.is(v, b[i]));
    const schedule = () => {
        if (queued || !mounted) return;
        queued = true; queueMicrotask(() => { queued = false; if (mounted) render(); });
    };
    const hooks = {
        useState(initial) {
            const i = cursor++;
            if (!slots[i]) slots[i] = { value: typeof initial === 'function' ? initial() : initial };
            return [slots[i].value, update => {
                const next = typeof update === 'function' ? update(slots[i].value) : update;
                if (!Object.is(next, slots[i].value)) { slots[i].value = next; schedule(); }
            }];
        },
        useRef(initial) { const i = cursor++; return slots[i] ||= { current: initial }; },
        useMemo(factory, deps) {
            const i = cursor++;
            if (!same(slots[i]?.deps, deps)) slots[i] = { deps, value: factory() };
            return slots[i].value;
        },
        useEffect(callback, deps) {
            const i = cursor++;
            if (!same(slots[i]?.deps, deps)) effects.push(() => {
                slots[i]?.cleanup?.(); slots[i] = { deps, cleanup: callback() };
            });
        },
    };
    const model = {
        fetchPreviewManifest(...args) { const job = { ...deferred(), args }; manifests.push(job); return job.promise; },
        fetchPreviewPageData(args) { const job = { ...deferred(), args }; pageCalls.push(job); return job.promise; },
    };
    const hook = new Function('useState', 'useRef', 'useMemo', 'useEffect', 'DailyLogModel', 'setTimeout', 'clearTimeout',
        body + '\nreturn useDailyLogPreview;')(
        hooks.useState, hooks.useRef, hooks.useMemo, hooks.useEffect, model,
        fn => { const id = ++timerId; timers.set(id, fn); return id; }, id => timers.delete(id));
    function render() { cursor = 0; output = hook(props); while (effects.length) effects.shift()(); return output; }
    render();
    return {
        get value() { return output; }, manifests, pageCalls,
        update(patch) { props = { ...props, ...patch }; return render(); },
        timeout() { for (const fn of [...timers.values()]) fn(); },
        unmount() { mounted = false; for (const slot of slots) slot?.cleanup?.(); },
    };
}

const props = (date = '2026-10-24') => ({ selectedDates: [date], startDate: date, endDate: date,
    templateName: '수질분석일지', siteName: 'fixture-site', requestContext: { siteId: 'fixture-id', dataSource: 'local' } });
const page = (date, order = 1) => ({ date, pageKey: `${date}:round-${order}`, pageNumberForDate: order });

(async () => {
    const h = harness(props());
    assert(h.value.isDateSelectionLocked);
    assert.equal(h.value.tryBeginDateChange(), false, 'Date changes must be rejected before manifest completes');
    h.manifests[0].resolve({ pages: [page('2026-10-24')] }); await flush();
    assert(h.value.isDateSelectionLocked, 'Lock must cover dependent page-data reads');
    assert.equal(h.pageCalls.length, 1);
    h.pageCalls[0].resolve({ page: { ...page('2026-10-24'), bindings: { value: 1 } } }); await flush();
    assert.equal(h.value.isDateSelectionLocked, false);
    assert.equal(h.value.pageRenderData.bindings.value, 1);
    assert(h.value.tryBeginDateChange());
    assert.equal(h.value.tryBeginDateChange(), false, 'Rapid second click before render must be rejected');

    // Exact former Hongcheon combination: old October 24 key must not be sent
    // with October 31 range, even in the render before the manifest effect runs.
    h.update(props('2026-10-31'));
    assert.deepEqual(h.value.pages, []);
    assert.equal(h.value.pageRenderData, null);
    await flush();
    assert.equal(h.pageCalls.length, 1, 'No previous page-key request during new manifest lookup');
    h.manifests[1].resolve({ pages: [page('2026-10-31'), page('2026-10-31', 2)] }); await flush();
    assert.equal(h.pageCalls.length, 3, 'Each new page fetched only once for both preview and dashboard');
    for (const call of h.pageCalls.slice(1)) {
        assert.equal(call.args.startDate, '2026-10-31'); assert.equal(call.args.endDate, '2026-10-31');
        assert.equal(call.args.date, '2026-10-31'); assert(call.args.pageKey.startsWith('2026-10-31:'));
    }

    // Site/template switches can invalidate an in-flight query without waiting.
    h.update({ ...props('2026-10-28'), requestContext: { siteId: 'other-site', dataSource: 'local' } }); await flush();
    h.pageCalls[1].resolve({ page: page('2026-10-31') }); h.pageCalls[2].resolve({ page: page('2026-10-31', 2) }); await flush();
    assert(h.value.isDateSelectionLocked, 'Old finally must not unlock the new request');
    assert.equal(h.value.pageRenderData, null);
    h.manifests[2].resolve({ pages: [] }); await flush();
    assert.equal(h.value.isDateSelectionLocked, false, 'No data must release date lock');
    assert.deepEqual(h.value.pages, []);

    h.update(props('2026-11-01')); await flush();
    h.manifests[3].reject(new Error('Injected manifest failure')); await flush();
    assert.equal(h.value.isDateSelectionLocked, false); assert.match(h.value.manifestError, /Injected/);
    h.update(props('2026-11-02')); await flush();
    h.manifests[4].resolve({ pages: [page('2026-11-02')] }); await flush();
    h.pageCalls.at(-1).reject(new Error('Injected page failure')); await flush();
    assert.equal(h.value.isDateSelectionLocked, false); assert.match(h.value.manifestError, /page failure/);

    h.update(props('2026-11-03')); await flush(); h.timeout(); await flush();
    assert.equal(h.value.isDateSelectionLocked, false); assert.match(h.value.manifestError, /시간이 초과/);
    const callsBeforeLateResponse = h.pageCalls.length;
    h.manifests[5].resolve({ pages: [page('2026-11-03')] }); await flush();
    assert.equal(h.pageCalls.length, callsBeforeLateResponse, 'Timed-out response must not start page reads');
    assert.deepEqual(h.value.pages, []);
    h.update(props('2026-11-04')); await flush(); h.unmount();
    h.manifests[6].resolve({ pages: [page('2026-11-04')] }); await flush();
    assert.equal(h.pageCalls.length, callsBeforeLateResponse, 'Disposed view must not start dependent reads');

    const many = harness(props('2026-11-04'));
    const rounds = Array.from({ length: 7 }, (_, i) => page('2026-11-04', i + 1));
    many.manifests[0].resolve({ pages: [...rounds, page('2026-10-31')] }); await flush();
    assert.equal(many.pageCalls.length, 4, 'At most four page requests may run at once');
    many.pageCalls.forEach(call => call.resolve({ page: rounds.find(p => p.pageKey === call.args.pageKey) })); await flush();
    assert.equal(many.pageCalls.length, 7, 'Unselected dates must never start a page request');
    many.pageCalls.slice(4).forEach(call => call.resolve({ page: rounds.find(p => p.pageKey === call.args.pageKey) })); await flush();
    assert.equal(many.value.pages.length, 7); assert.equal(many.value.isDateSelectionLocked, false);
    many.value.setCurrentPageIndex(6); await flush();
    assert.equal(many.value.pageRenderData.pageKey, rounds[6].pageKey);
    assert.equal(many.pageCalls.length, 7, 'Changing pages must reuse the owned data without a new request');
    many.update(props('2026-11-05')); await flush();
    many.manifests[1].resolve({ pages: [page('2026-11-05')] }); await flush();
    many.pageCalls.at(-1).resolve({ page: page('2026-11-04') }); await flush();
    assert.equal(many.value.isDateSelectionLocked, false); assert.match(many.value.manifestError, /일치하지/);
    assert.equal(many.value.pageRenderData, null, 'A mismatched response must not be displayed');
    many.unmount();

    const vm = fs.readFileSync(path.join(root, 'src/features/dailylog/useDailyLogViewModel.js'), 'utf8');
    const view = fs.readFileSync(path.join(root, 'src/features/dailylog/DailyLogView.jsx'), 'utf8');
    assert.match(vm, /handleDateClick[\s\S]*?if \(!preview\.tryBeginDateChange\(\)\) return;/);
    assert.match(view, /tileDisabled=\{\(\) => isDateSelectionLocked\}/);
    assert(!vm.includes('DailyLogModel.fetchPreviewPageData'), 'All dependent page requests must use the owned query');
    console.log('PASS: actual preview hook, date lock, rapid clicks, old/new date-page isolation, bounded shared page reads, site switch, late response, no data, errors, timeout, disposal. Fake Model only.');
})().catch(error => { console.error(error); process.exitCode = 1; });
