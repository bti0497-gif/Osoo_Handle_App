import React, { useRef, useState } from 'react';
import { WaterQualityModel } from '../water/WaterQualityModel';

export default function QntechPasswordPanel({ disabled, onVerified }) {
    const dialog = useRef(null);
    const field = useRef(null);
    const [busy, setBusy] = useState(false);
    const [error, setError] = useState('');
    const [notice, setNotice] = useState(null);
    const button = { padding: '9px 12px', border: '1px solid #cbd5e1', borderRadius: 6, background: 'white', fontWeight: 700, cursor: 'pointer' };
    async function save(event) {
        event.preventDefault();
        event.stopPropagation();
        if (busy || disabled || !field.current.value.trim()) return;
        setBusy(true);
        setError('');
        try {
            const result = await WaterQualityModel.saveQntechPassword(field.current.value);
            if (!result.success) throw new Error('로그인 정보를 확인하세요.');
            if (!dialog.current) return;
            setNotice(result.synced);
            dialog.current.close();
            onVerified();
        } catch (e) {
            setError(e.status === 400 || e.statusCode === 400 ? e.message : '저장 결과를 확인하지 못했습니다. 연결을 확인하고 다시 시도하세요.');
        } finally {
            if (field.current) field.current.value = '';
            setBusy(false);
        }
    }
    return <div style={{ marginTop: 'auto', padding: 10, borderTop: '1px solid #e2e8f0', background: '#f8fafc' }}>
        {notice !== null && <div role="status" style={{ fontSize: 12, lineHeight: 1.5, marginBottom: 6, color: notice ? '#166534' : '#92400e' }}>
            {notice ? '로그인·구글 시트 저장 완료. 서버에서 가져오세요.' : '로그인 성공. 이 PC에서 가져올 수 있습니다. 구글 시트 저장은 다시 시도해 주세요.'}
        </div>}
        <button type="button" disabled={disabled || busy} style={{ ...button, width: '100%', color: '#194f87' }}
            onClick={() => { setError(''); setNotice(null); dialog.current.showModal(); field.current.focus(); }}>비밀번호 관리</button>
        <dialog ref={dialog} aria-label="큐앤테크 비밀번호 관리" onCancel={e => { if (busy) e.preventDefault(); }}
            onClose={() => { if (field.current) field.current.value = ''; }}
            onKeyDown={e => e.stopPropagation()}
            style={{ width: 350, maxWidth: '85%', padding: 22, border: 0, borderRadius: 10, color: '#172b45', boxShadow: '0 12px 48px #0f172a40' }}>
            <form onSubmit={save}>
                <strong>큐앤테크 비밀번호 관리</strong>
                <p style={{ fontSize: 14, lineHeight: 1.6 }}>큐앤테크 앱에서 변경한 비밀번호를 입력하세요. 로그인과 현장 확인 후 이 PC와 구글 시트에 저장합니다.</p>
                <input ref={field} type="password" autoComplete="new-password" aria-label="변경한 비밀번호" placeholder="변경한 비밀번호" maxLength={256}
                    required disabled={busy} style={{ width: '100%', padding: 10, boxSizing: 'border-box' }} />
                {error && <p role="alert" style={{ color: '#b91c1c', fontSize: 13 }}>{error}</p>}
                <div style={{ marginTop: 16, display: 'flex', justifyContent: 'flex-end', gap: 8 }}>
                    <button type="button" style={button} disabled={busy} onClick={() => dialog.current.close()}>취소</button>
                    <button type="submit" disabled={busy || disabled} style={{ ...button, background: '#174a86', color: 'white' }}>{busy ? '확인 중…' : '로그인 확인 및 저장'}</button>
                </div>
            </form>
        </dialog>
    </div>;
}
