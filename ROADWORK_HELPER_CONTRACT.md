# Roadwork Input Helper Contract

This file protects the working roadwork input helper. Do not change these rules as part of unrelated fixes.

## Purpose And Boundaries

- The `공사입력 도우미` menu embeds the roadwork site and is an assistive input screen; it must not replace the roadwork site's own save workflow.
- Auto-fill may populate only an editable daily-log screen, including an existing unapproved daily log. It must never invoke the roadwork site's save action.
- The helper must keep the roadwork site's current daily-log date synchronized with its local data date. A date mismatch must disable auto-fill.

## Data Contract

- `GET /api/roadwork-helper/all?date=YYYY-MM-DD` returns `flow`, `electricity`, `medicine`, and `kit` for the configured site scope.
- The helper restores operational data for the requested date before building those rows; restore failure is logged but must not prevent a local-data response.
- Flow excludes power types, electricity includes only power types, and medicine is limited to the roadwork-required medicine names.
- The local helper view must retain safe empty-array fallbacks and provide tab-separated copy for each section and for all sections.

## Auto-fill Safety Rules

- The embedded page must keep `nodeintegration` and `enableremotemodule` disabled.
- The primary/single-site window must retain the existing `persist:osoo-roadwork` session partition. A secondary bidirectional site window must use a site-specific persistent partition so its roadwork login session cannot overwrite or reuse the other direction's session.
- Auto-fill is enabled only when the roadwork daily-log screen is visible, its own save action is enabled, the page date equals the helper date, and there is local data to fill. Date-picker availability is not an editability signal.
- Immediately before auto-fill, the helper must reload the latest payload through `RoadworkHelperModel.fetchAll(roadworkStatus.date)`.
- The user must review the populated roadwork form and save it directly in the roadwork site.
- When photo upload support is used for an editable daily log, each of the four photo boards must be inspected first. A board that already contains a photo must be preserved and skipped; only an empty board with a matching local QnTECH photo may receive one new photo. Missing local photos must leave the board empty.
- Local photo paths must not be exposed through diagnostics. Electron may hand the renderer only a short-lived opaque token, must verify the requesting host and roadwork webview origin again, and must record only per-item outcomes (`existing`, `missing`, `added`, or `failed`).
- Only the separate popup titled `도로통합플랫폼 안내` whose body contains `[안전한 PC 사용을 위한 공지]` and `오늘 하루 그만보기` may be dismissed automatically.
- Login forms and verification dialogs for SMS confirmation codes, OTP, or two-step verification must never be dismissed automatically.
- App startup, update restart, or a missing app login session must not clear a roadwork persistent partition. Roadwork cookies and storage may be cleared only by the explicit app logout lifecycle.
- Registering session keep-alive must immediately verify the existing direction-scoped session. Keep-alive diagnostics may contain only the trigger/source, success or safe error type, HTTP status, origin/path, redirect-to-login result, and check time; URL queries, cookies, and credentials must never be recorded.
- An unexpected return to the roadwork login page must probe the last non-login path and record that safe keep-alive result before asking the user to sign in again. It must not clear the persistent partition automatically.

## Change Discipline

- Any change to `src/features/roadwork-helper/*`, `server/routes/roadworkHelperRoutes.cjs`, or the roadwork preload/IPC integration must be intentional and verified with `npm run validate`.
- Until field evidence confirms the photo workflow is stable, `photo-stage-started`, every per-item outcome, and `photo-stage-completed` must remain explicit diagnostics and must not be removed by generic successful-API log suppression.
- Successful, existing-photo, and missing-photo outcomes are delivered in the normal 30-minute diagnostic bundle. File-injection failure, missing board, row timeout, discovery failure, and a completed stage with failures must request immediate diagnostic upload.
- Photo diagnostics may contain only the date, logical item key, counts, and result. They must never contain a local path, opaque file token, file contents, or roadwork credentials.
- Do not mix roadwork helper changes with unrelated UI, authentication, mapping, report, or updater fixes.
- Opening the roadwork helper must read its URL and direction-scoped credentials only from the local database through the roadwork IPC handlers.
- Opening the roadwork helper must never wait for Google Sheets, `SettingsModel`, `/api/settings`, or another network configuration request.
- A violation of this local-only page-open contract must fail `scripts/validate-directional-web-credentials.cjs` and therefore block the release validation.

## DOM 기반 로그인 단계 판정 (2026-11-04)

- 로그인 대기, 인증 대기, 확인 중, 업무 화면 확인, 재인증 필요, 판정 불가를 구분한다. URL 변경이나 HTTP 200만으로 로그인 성공/세션 만료를 확정하지 않는다.
- 인증 입력창이 보이면 업무 화면보다 우선한다. 비밀번호/인증번호 값은 진단 수집 대상이 아니다. 인증번호 입력·로그인 제출·인증창 자동 닫기는 수행하지 않는다.
- 업무 화면/재인증 판정은 최소 750ms 간격의 두 관측으로 확인한다. 현재 알려진 일지 DOM 또는 로그아웃 및 사용자 표시를 근거로 하며, 다른 화면이나 접근 불가 iframe은 판정 불가로 남긴다. 실제 현장별 DOM 호환성은 후속 진단으로 확인한다.
- 화면 이동/인증 대기에는 유지 요청을 중지한다. 업무 화면 확인 후 렌더러의 단일 4분 주기로 요청하며 Electron에서는 파티션별 요청을 하나로 합치고 10초 제한과 중단 신호를 적용한다.
- 재인증 화면이 확인되면 업무 진입 경로로 읽기 전용 확인 요청을 한 번 수행한다. 성공 응답도 업무 인증 완료의 증거는 아니다. 쿠키 삭제/강제 로그인/업무 자동 저장은 하지 않는다.
- DOM 조회는 5초 제한을 두며 이전 화면/폐기된 webview의 결과는 반영하지 않는다. 자격정보 조회 후에도 현재 화면과 인증창 유무를 다시 확인한 뒤에만 로그인 필드를 채운다.
- 진단은 단계 변경과 30분 요약에 허용된 boolean 표식만 기록한다. 로그인 페이지 관측과 유지 요청의 통신 실패를 구분하고 원인 불명의 실패를 이중인증/세션 만료로 단정하지 않는다.
- .NET 전환 시에도 이 상태 전이와 관측/통신 증거 구분을 유지한다. 순수 판정 시험 및 Electron 모의 시험은 실제 인증이나 운영 데이터 변경 없이 실행한다.
