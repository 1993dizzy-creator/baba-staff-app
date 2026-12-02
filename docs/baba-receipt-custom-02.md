# BABA-RECEIPT-CUSTOM-02 결과 — 2026-12-02

직접입력 품목과 기존 판매이력 재사용을 구현하고 지정 Worktree에서 영향 범위 검증 및 로컬 Commit을 완료했다. main 병합·Push·Production 배포·운영 DB 적용은 수행하지 않았다.

## Git 시작·종료

| 경로 | 시작 브랜치 / HEAD / 상태 | 종료 확인 |
|---|---|---|
| `C:\workspace\baba-staff-app` | `main` / `9f6404ef0710ec3a5ba0597d5427a71d470b0606` / 알림 관련 미커밋 4개 | `main` / `23781653b3e6931fbaa34103e06995cfa117f49b` / CLEAN. 다른 에이전트의 Commit으로 진행됐으며 이 작업은 main을 수정하지 않았다. |
| `C:\workspace\baba-wt-codex` | `codex/pos-sync-1700-tables-stability-20261117` / `312642f2890fe4146e4a6bea7e8709811295fbd7` / CLEAN | 동일 브랜치. 구현 Commit `cd20ee87a5ebe7f3e9aa6f3f038ed1229db9b3f5` + 본 결과보고 Commit. 최종 HEAD는 최종 응답 및 `git log -2` 참조. |
| `C:\workspace\baba-wt-claude` | `claude/payroll-incentive-02-20261201` / `db74eb57bde8af14ba31b955f9ec1a50f10bcedd` / CLEAN | 브랜치·HEAD·CLEAN 유지. |

시작 시 세 폴더 모두 해당 로컬 main에 대한 미통합 고유 커밋은 없었다. Codex 기존 HEAD가 지정 기준 SHA의 조상이어서 동일 브랜치를 `2e510f52e654b9ed8d0478cfc539799062c34b5c`로 fast-forward했다. 기존 고유 이력 폐기·신규 Worktree·브랜치 재작성은 없었다. 신규 커밋 범위는 `2e510f52..최종HEAD`의 구현·검사 Commit과 결과보고 Commit 두 개다.

시작 시 main의 보호 파일은 `lib\notifications\pos-deduction-shortage.ts`, `lib\sales\inventory-deduction-unified-preview.ts`, `lib\sales\sales-deduction-cron-shared.ts`, `tests\notifications-pos-shortage-cron.test.mjs`였다. 직접 수정하거나 작업을 가져오지 않았다. 종료 시 CLEAN 관찰만으로 담당 에이전트의 실제 작업 종료나 Owner 병합 승인을 대신하지 않는다.

## 구현 결과

- 직접입력은 정확한 유형 3/9, 카탈로그 ID·코드 없음, 옵션·부모·raw 옵션 식별자 없음으로 판별한다. source=manual 또는 ID 없음만으로 판정하지 않는다. 다른 미확인 유형의 기존 옵션 진단은 유지한다.
- 생성·수정 UI에 상품/직접입력 전환, 최근 이력 선택, 신규 입력, 명시적 VAT·음식/주류·음료 분류, 정수 수량, 콤마 VND, 실시간 합계·VAT를 추가했다. 직접입력에는 상품 옵션을 연결하지 않는다.
- 이름 대소문자·앞뒤/연속 공백 정규화는 검색·중복 후보·집계 키에만 사용한다. 기존 원본 이름을 변경하지 않고, 새 판매 저장은 trim 외 대소문자·내부 공백을 보존한다. 동일 영수증 이름 중복과 동일 이름의 정식 상품은 안내하며 서로 다른 단가·VAT·분류 행은 합치지 않는다.
- APP 행은 source=manual, NULL item_id/item_code, ref_detail_type=3, inventory_item_type=9, is_option=false, is_excluded=false, 서버 ref_detail_id 및 `raw_json.appCustomItem={source:'app',salesCategory:...}`로 저장한다. 수정 ref는 request ID 기반이어서 같은 요청 재시도에 안정적이다.
- 잘못된 상품 ID와 유효 ID를 동반한 위조 타입을 차단/서버 타입으로 정규화한다. 직접입력은 명시적 VAT 0/5/8/10, 정수 VND 및 상한을 검사한다. 기존 소수 단가·변경 없는 소수 수량·음수 수동 조정행의 기존 수용 계약을 보존한다. 지원하지 않는 직접입력 할인 필드로 금액 불일치를 만들 수 없게 했다.

## 판매이력과 조회 부하

`GET /api/admin/sales/receipts/custom-items?q=...`는 기존 owner/master/manager 인증을 사용한다. 최근 90일, 결제완료·미취소·비제외·유형 3/9 행만 조회하고 부모 영수증의 상태도 확인한다. 기존 business_date/id 인덱스 범위를 이용하며 서버 후보 최대 500행, 응답 최대 30품목이다. 최신 판매 시각/ID 순서로 정규화 이름을 중복 제거한다. 원본 이름·최근 단가·VAT·확인된 분류를 반환하고 불명확한 과거 분류·VAT는 null이다.

SQL은 이름 ILIKE 조건을 사용하며 LIKE 와일드카드를 이스케이프한다. 입력 검색은 250ms debounce 및 AbortController를 사용한다. 비어 있는 검색은 최근 목록을 보여주고 부분 일치하는 유사 이름은 별도 후보로 남긴다. 정식 상품 동일 이름 안내에는 기존 상품 검색 API의 제한된 결과를 사용한다. 전체 이력을 브라우저로 다운로드하거나 신규 마스터·관리 페이지·Cron·동기화를 만들지 않았다. 90일/500행 밖의 과거 항목은 이번 검색 범위에 포함되지 않는다. 운영 실행계획·실측 지연은 측정하지 않았다.

## 재고·Keg·알림·인센티브·회계 보호

- 직접입력은 raw preview에서 비옵션 ignored/차감 없음으로 처리한다. 일반 매핑 행·실제 옵션·정상 재고부족 판정은 유지한다. 혼합 영수증의 정상 행 차감 경로와 TS/SQL Keg 계산을 검증했다.
- 기존 v2 fingerprint 알고리즘·저장 해시·차감 감사행은 그대로 둔다. 원자적 편집 때 최소 필드의 receipt-local baseline을 저장하고, 현재 일반/옵션 재고 계약이 동일하며 baseline이 기존 성공 해시와 일치할 때만 직접입력 변경을 no-op으로 처리한다. 일반 품목·부모·옵션·상태 변경은 증거를 무효화한다. 이후 새로운 차감 세대가 생기면 새 증거 체인을 만든다. 과거 판매 일괄 재처리·해시 재작성은 없다.
- 기존 reprocess pending, paused/HOLD, Shadow BLOCKED, 처리 세대·pending fingerprint/status·시각을 중립 변경에서 보존한다. 직접입력 자체는 미매핑·부족·재처리 실패 원인이 되지 않는다. 알림 정책·이벤트·수신자·Web Push·Cron 모듈은 수정하지 않았다.
- 월매출에 직접입력을 독립 키로 포함한다. 정식 상품과 같은 이름이어도 분리하고 분류별 키를 유지한다. 미확인 CUKCUK 분류는 미분류이며 카탈로그 이름으로 추정하지 않는다. 실제 미연결 옵션 진단·총액 합계를 유지한다. 월간 UI는 기존 상품 카테고리 키와 KO/VI 라벨을 보존한다.
- Quyen 자동 인센티브는 직접입력을 명시적으로 제외한다. 기존 단품·콤보·가격/구성 검토·지급 잠금 계약을 회귀검증했다. BAR 별도 인센티브는 추가하지 않았다.
- 원본 VAT·계산 VAT·VAT 제외·최종금액 override·현금/기타/기존 split·거스름돈 계약을 유지한다. 자체 생성은 기존 현금/기타 범위다. 실제 POST 산출물과 기존 장부/일마감 함수를 연결한 격리 검사를 수행했다.
- 기존 원자적 PATCH RPC의 signature·권한·revision·request ID·트랜잭션을 유지한다. 기존 수정 감사 before_state/after_state에 customLines의 식별자·이름·수량·단가·VAT·분류를 기록한다. 재시도는 감사행을 중복 추가하지 않는다. APP 수정 보호 및 실제 POS 취소·상태 정정 경로는 보존한다.

## 정식 Migration 및 적용 경계

정식 파일: `C:\workspace\baba-wt-codex\supabase\migrations\20261202100205_custom_receipt_inventory_neutral.sql`

Supabase CLI `migration new custom_receipt_inventory_neutral`로 생성했다. 기존 적용 Migration은 수정하지 않았다. 변경 객체는 receipts의 optional baseline 컬럼, 직접입력 판별·최소 재고 projection·감사 helper, 기존 `admin_update_paid_sales_receipt(...,jsonb,numeric)` 본문, 기존 `calculate_inventory_keg_sales(bigint,timestamptz,timestamptz)` 본문, service_role 전용 `sales_custom_receipt_contract_version()`이다. 기존 RPC signature·잠금·권한을 보존한다. 본문 위치와 대상 계약이 다르면 Migration 전체가 실패하도록 방어한다. 기존 감사/재고행·과거 영수증·원본 JSON을 backfill하지 않는다.

병행 알림 Migration `20261202092131_notification_occurrence_state_v2.sql`과 파일 버전·대상 함수의 직접 충돌은 없다. 운영 함수 본문이 저장소와 같은지는 GPT의 적용 전 검수가 필요하다.

DB 미적용 시 기존 일반 영수증 저장과 조회는 동작한다. optional baseline 조회는 missing-column 오류를 허용한다. 직접입력 생성·추가·수량 변경·삭제 저장은 capability 확인이 없으면 mutation 전에 503 `custom_receipt_migration_required`로 차단된다. 이력 조회·입력 화면은 사용할 수 있고 기존 직접입력 행이 바뀌지 않은 일반 수정에는 probe를 추가하지 않는다.

승인된 코드 배포를 먼저 하더라도 직접입력 저장은 Migration 적용 및 PostgREST schema cache 확인 전까지 비활성 상태다. GPT가 Owner 승인 후 Migration의 대상 객체·권한·본문을 검수/적용하고 capability·감사·기존 차감 상태를 확인해야 한다. 이 작업은 운영 SQL 실행·Repair·Cron 강제 실행·가짜 영수증 등록을 하지 않았다.

## 검증 근거

검사는 메모리 mock·PGlite·격리 브라우저 fixture에서 수행했으며 운영 DB/POS 자격 증명을 전달하지 않았다. 현재 작업에서 테스트 DB에 적용한 파일은 위 정식 Migration이다.

| 검사 | 결과 | 증거 (`C:\workspace\baba-wt-codex\.local\baba-receipt-custom-02\` 아래) |
|---|---|---|
| 생성/PATCH/검색/검증/위조 타입/혼합 옵션/미적용 호환 API | 17 PASS | `api-tests-final.txt` |
| 실제 Migration·raw→unified·차감증거·HOLD/BLOCKED·SQL Keg·원자성·감사 | 7 PASS | `inventory-db-tests.txt` |
| CUSTOM·fingerprint·재고 변경·Keg core | 25 PASS | `inventory-core-tests.txt` |
| 기존 Keg 조회/경계/성능·중복·권한 회귀 | 13 PASS | `inventory-keg-native-tests.txt` |
| 기존 POS 동기화·raw-only 변경 회귀 | 5 PASS | `inventory-pos-sync-tests.txt` |
| 월매출·분류·별도 키·옵션·Quyen 기존 정책 | 29 PASS | `menu-incentive-tests.txt` |
| 실제 POST 금액·VAT·override·장부/일마감 연결 | 1 PASS | `accounting-tests.txt` |
| 직접입력 VAT의 마스터 증거 제외 SQL | 1 PASS | `vat-custom-tests.txt` |
| POS 내용 비교 | 2 PASS | `sync-protection-tests.txt` |
| 수정 영수증 pending 역전 방지 및 실제 취소 전파 | 1 PASS | `pos-status-protection-tests.txt` |
| 실제 영수증 생성/수정 UI | KO/VI × 360/1280 × 생성/수정 8조합 PASS | `browser\results.json`, 정상/오류 화면 PNG |
| 실제 월매출 카테고리 필터 | KO/VI 360px 2조합 PASS | `monthly-browser-test.txt`, `monthly-browser\results.json` |
| 변경 범위 TypeScript·ESLint·staged diff check | PASS | `scoped-typecheck.txt`, `eslint.txt`, Commit 시 staged check |

기존 VAT 97+10 PASS는 변경하지 않은 상품 VAT 탐지·이전 Migration·네이티브 ingestion 범위에서 재사용했다. 전체 VAT 검증·전체 Build를 반복하지 않았고 영향 범위의 직접입력 증거 제외 SQL만 추가했다. 전체 루트 tsc 초기 실행은 기존 `.next`의 없는 route 참조 및 로컬 web-push 패키지 누락 등을 보고했다. 새 UI 타입 오류를 수정한 뒤 변경 파일과 연결 모듈의 scoped tsc는 실제 @types/web-push를 격리 경로에서 사용해 진단 0으로 완료했다. 전체 프로젝트 Build 또는 운영 E2E PASS를 주장하지 않는다.

검증 도중 기존 영수증 UI 회귀검사가 이전 `.local\baba-pos-vat-01\browser\`의 `1280-edit.png`, `360-edit.png`, `1280-manual.png`, `360-manual.png`를 새 화면으로 덮어썼다. 이전 이미지 원본을 보존하지 못했다. 기존 PASS 문서·로그는 유지했고 이번 정상·오류 스크린샷은 별도 CUSTOM-02 경로에 보존했다.

새 `.next`·DB 파일·Docker 리소스를 만들지 않았다. 브라우저는 테스트 finally에서 닫았다. 결과·실패 원인 로그·스크린샷·재실행에 직접 참조하는 `.local\baba-receipt-custom-02\browser-tools\` 도구는 보존한다. 기존 root node_modules·기존 .next·다른 작업 자료를 정리하지 않았다.

## 최신 main 충돌 및 남은 운영 확인

원격 `origin/main=23781653b3e6931fbaa34103e06995cfa117f49b` 대비 `git merge-tree --write-tree cd20ee87 origin/main`은 exit 0이며 결과 tree는 `b81a432eff4409cf113f99762c9e0a125314c2b3`이다. 실제 브랜치 병합/checkout 없이 소스 충돌을 확인했다. 겹치는 파일은 `lib\sales\inventory-deduction-preview.ts`, `lib\sales\inventory-deduction-unified-preview.ts`다. main의 중단 signal·성공 workflow ID 기반 알림 race guard 추가와 이번 CUSTOM 제외·baseline 분기는 서로 다른 지점이며 결과 tree에 함께 들어간다. 최종 보고서만 추가하는 후속 Commit은 이 소스 결과를 바꾸지 않는다.

후속 병합 시점의 main 변경·알림 계약은 다시 대조해야 한다. 실제 main 담당자의 작업 종료 확인과 Owner 병합 승인은 아직 없다. 최신 알림 코드와 합쳐진 실행환경의 운영 재발·해결·race 동작은 이번 독립 브랜치 검사 범위 밖이다. 현재 브랜치의 정상 shortage 판정과 CUSTOM 오탐 방지는 검증했다.

운영 후속 확인은 GPT의 GitHub 원본 검수, Migration 대상 함수/권한·이력 대조와 승인된 적용·Postflight, 기존 차감 감사·HOLD/BLOCKED 보존 확인, 실제 KO/VI 화면·일마감/장부 원천 대조다. 운영 과거 자료의 일괄 수정이나 재처리는 계획하지 않았다.

검토에서 확인한 기존 한계도 남긴다. 정식 상품 POST의 비영(非零) discountAmount는 기존 subtotal 기준 영수증 합계와 행의 할인 후 합계가 달라질 수 있다. 기존 음수 금액 조정행 PATCH는 final_amount를 0 이상으로 clamp한다. 두 기존 계산 경로를 이번 기능에서 재설계하지 않았으며, 새 직접입력 POST에는 비영 할인 입력을 금지해 이 불일치를 새 경로로 확대하지 않았다.

## 실제 변경 파일 전체 경로

```text
C:\workspace\baba-wt-codex\app\(protected)\admin\sales\monthly\page.tsx
C:\workspace\baba-wt-codex\app\(protected)\admin\sales\receipts\page.tsx
C:\workspace\baba-wt-codex\app\api\admin\sales\monthly\route.ts
C:\workspace\baba-wt-codex\app\api\admin\sales\receipts\[id]\route.ts
C:\workspace\baba-wt-codex\app\api\admin\sales\receipts\custom-items\route.ts
C:\workspace\baba-wt-codex\app\api\admin\sales\receipts\route.ts
C:\workspace\baba-wt-codex\lib\inventory\keg-progress-core.ts
C:\workspace\baba-wt-codex\lib\inventory\keg-progress.ts
C:\workspace\baba-wt-codex\lib\inventory\keg-replacement-summary.ts
C:\workspace\baba-wt-codex\lib\payroll\quyen-menu-sales-incentive-server.ts
C:\workspace\baba-wt-codex\lib\payroll\quyen-menu-sales-incentive.ts
C:\workspace\baba-wt-codex\lib\pos\cukcuk\sales-receipt-inventory-change.ts
C:\workspace\baba-wt-codex\lib\pos\cukcuk\sales-receipt-sync.ts
C:\workspace\baba-wt-codex\lib\sales\custom-inventory-baseline.ts
C:\workspace\baba-wt-codex\lib\sales\custom-receipt-line.ts
C:\workspace\baba-wt-codex\lib\sales\inventory-deduction-preview.ts
C:\workspace\baba-wt-codex\lib\sales\inventory-deduction-unified-preview.ts
C:\workspace\baba-wt-codex\lib\sales\menu-sales.ts
C:\workspace\baba-wt-codex\supabase\migrations\20261202100205_custom_receipt_inventory_neutral.sql
C:\workspace\baba-wt-codex\tests\custom-receipt-inventory-db.test.mjs
C:\workspace\baba-wt-codex\tests\custom-receipt-inventory.test.ts
C:\workspace\baba-wt-codex\tests\helpers\sales-auth-harness.mjs
C:\workspace\baba-wt-codex\tests\pos-product-vat-review.test.mjs
C:\workspace\baba-wt-codex\tests\sales-custom-accounting.test.mjs
C:\workspace\baba-wt-codex\tests\sales-custom-menu.test.ts
C:\workspace\baba-wt-codex\tests\sales-custom-monthly-browser.test.mjs
C:\workspace\baba-wt-codex\tests\sales-custom-receipt-api.test.mjs
C:\workspace\baba-wt-codex\tests\sales-custom-receipt-browser.test.mjs
C:\workspace\baba-wt-codex\tests\sales-receipt-inventory-change.test.ts
C:\workspace\baba-wt-codex\docs\baba-receipt-custom-02.md
```
