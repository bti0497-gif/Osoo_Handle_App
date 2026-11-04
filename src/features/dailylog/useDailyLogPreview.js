import { useEffect, useMemo, useRef, useState } from 'react';
import { DailyLogModel } from './DailyLogModel';

const EMPTY_PAGES = [];
const EMPTY_DATA = {};
const QUERY_TIMEOUT_MS = 45000;

// Manifest, page keys and render data belong to one immutable query. Never
// combine the current calendar range with a previous query's page selection.
export function useDailyLogPreview({ selectedDates, startDate, endDate, templateName, siteName, requestContext }) {
    const scope = useMemo(() => {
        const dates = [...selectedDates].sort();
        const context = { ...requestContext };
        return { dates, startDate, endDate, templateName, siteName, context,
            key: JSON.stringify([dates, startDate, endDate, templateName, siteName, context]) };
    }, [selectedDates, startDate, endDate, templateName, siteName, requestContext]);
    const [snapshot, setSnapshot] = useState(null);
    const owner = useRef(null);
    const dateChangePending = useRef(true);

    useEffect(() => {
        const run = { active: true };
        owner.current = run;
        dateChangePending.current = true;
        const loading = { key: scope.key, loading: true, phase: 'manifest', pages: [], data: {}, index: 0, error: '', errorCode: '' };
        setSnapshot(loading);
        let timer;
        const isCurrent = () => run.active && owner.current === run;
        const read = async () => {
            if (!scope.dates.length) return { pages: [], data: {} };
            const manifest = await DailyLogModel.fetchPreviewManifest(
                scope.startDate, scope.endDate, scope.templateName, scope.siteName, scope.context);
            if (!isCurrent()) return null;
            const pages = (Array.isArray(manifest.pages) ? manifest.pages : [])
                .filter(page => scope.dates.includes(page.date));
            if (pages.some(page => !page.pageKey) || new Set(pages.map(page => page.pageKey)).size !== pages.length)
                throw new Error('문서 페이지 정보가 올바르지 않습니다. 다시 조회해 주세요.');
            setSnapshot({ ...loading, phase: 'pages' });
            const data = {};
            // Reuse the same page data for both preview and dashboard. Bounded
            // batches avoid duplicate requests and large parallel request bursts.
            for (let offset = 0; offset < pages.length && isCurrent(); offset += 4) {
                await Promise.all(pages.slice(offset, offset + 4).map(async page => {
                    const result = await DailyLogModel.fetchPreviewPageData({
                        ...scope.context, date: page.date, startDate: scope.startDate, endDate: scope.endDate,
                        pageKey: page.pageKey, templateName: scope.templateName, siteName: scope.siteName,
                    });
                    if (!isCurrent()) return;
                    if (!result.page || (result.page.date && result.page.date !== page.date) ||
                        (result.page.pageKey && result.page.pageKey !== page.pageKey))
                        throw new Error('조회 날짜와 문서 페이지 정보가 일치하지 않습니다. 다시 조회해 주세요.');
                    data[page.pageKey] = result.page;
                }));
            }
            return { pages, data };
        };
        const timeout = new Promise((_, reject) => {
            timer = setTimeout(() => reject(new Error('문서 조회 시간이 초과되었습니다. 다시 조회해 주세요.')), QUERY_TIMEOUT_MS);
        });
        Promise.race([read(), timeout]).then(result => {
            if (isCurrent() && result) setSnapshot({ ...loading, ...result, loading: false, phase: 'ready' });
        }).catch(error => {
            if (isCurrent()) setSnapshot({ ...loading, loading: false, phase: 'error',
                error: error?.data?.userMessage || error?.data?.error || error?.message || '문서 정보를 불러오지 못했습니다.',
                errorCode: error?.data?.code || '' });
        }).finally(() => {
            clearTimeout(timer);
            if (owner.current === run) dateChangePending.current = false;
            run.active = false;
        });
        return () => { run.active = false; clearTimeout(timer); };
    }, [scope]);

    // Scope comparison is performed during render, before effects run: old rows
    // cannot flash under a newly selected date/site/template.
    const current = snapshot?.key === scope.key ? snapshot : null;
    const isDateSelectionLocked = !current || current.loading;
    const pages = current && !current.loading ? current.pages : EMPTY_PAGES;
    const data = current && !current.loading ? current.data : EMPTY_DATA;
    const currentPageIndex = current?.index || 0;
    const currentPage = pages[currentPageIndex] || null;
    return {
        pages, renderData: data, currentPage, currentPageIndex,
        pageRenderData: currentPage ? data[currentPage.pageKey] || null : null,
        isManifestLoading: !current || (current.loading && current.phase === 'manifest'),
        isPreviewAssetLoading: Boolean(current?.loading && current.phase === 'pages'),
        isDashboardLoading: isDateSelectionLocked,
        manifestError: current?.error || '', manifestErrorCode: current?.errorCode || '',
        isDateSelectionLocked,
        tryBeginDateChange() {
            if (isDateSelectionLocked || dateChangePending.current) return false;
            dateChangePending.current = true; // Blocks a second click before React rerenders.
            return true;
        },
        setCurrentPageIndex(update) {
            setSnapshot(previous => {
                if (!previous || previous.key !== scope.key || previous.loading) return previous;
                const next = typeof update === 'function' ? update(previous.index) : update;
                return { ...previous, index: Math.max(0, Math.min(next, previous.pages.length - 1)) };
            });
        },
    };
}
