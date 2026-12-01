# BABA-POS-VAT-01

정식 Migration: `C:\workspace\baba-wt-codex\supabase\migrations\20261201163439_pos_product_receipt_vat_review.sql`.
Supabase CLI 3.1.0 `migration new pos_product_receipt_vat_review`로 생성했다. 운영 적용은 하지 않았다. ETC3 정정 SQL이나 기존 영수증·회계 갱신은 포함하지 않는다.

기존 `saveLines`가 받은 원본을 재사용한다. POS 추가 호출, Cron, 과거 영수증 재조회는 없다. APP 수정 영수증은 기존 보호 목록과 DB의 `is_modified`로 이중 제외하며 자체 생성 source도 제외한다. 지점과 POS 상품 ID가 정확히 한 상품에 대응하고 코드가 모순되지 않아야 한다. 취소·미결제·음수/0 판매·옵션·부모 연결 품목·세율 원본 누락은 근거로 사용하지 않는다. 같은 영수증에 여러 세율이 있으면 모두 기록하여 확인을 막는다.

단계적 활성화 대상인 reliable ingestion도 이미 수집·정규화한 lines를 재사용한다. commit 성공 및 `uncertainCount=0`일 때만 관측하며 미확정 snapshot은 사용하지 않는다. 기존 기능 플래그나 설정은 변경하지 않는다.

`pos_product_vat_evidence`는 상품/영수증별 최신 관측을 보관한다. `tax_rate_conflict`는 검토 필요 표시이며 자동 세율 변경이나 알림 전송은 없다. 기존 `tax_rate_updated_at` 이후의 영수증만 새로운 충돌 근거가 된다. 따라서 12월 1일 ETC3 정정 이전의 과거 원본은 세율을 되돌리지 않는다. 상품 동기화는 출처/확정시각 변경 없이 확정 세율을 덮어쓸 수 없다(DB trigger).

읽기 전용 `GET /api/admin/pos/products/vat-review`는 서버 세션 owner/master만 허용한다. 충돌 상품과 최대 500건의 최근 근거를 제공하며 한도도 응답한다. 이 화면/API에 운영 확인 쓰기는 추가하지 않았다. 진행 중인 알림시스템과 분리했다.

GPT는 원본·상품 매핑·예외 여부를 검수하고 Owner의 대상 상품/세율 승인을 확보한 후 service_role 전용 `confirm_pos_product_vat(product_id, rate, expected_rate, expected_updated_at, actor, note)` 적용을 주관한다. 이 함수는 상품 잠금과 예상 기존값 확인, 확정시각 이후의 최근 서로 다른 영수증 2건 일치, 같은 시각의 반대/혼재 근거 부재를 검사한다. APP 수정/취소된 근거는 확인에서 제외한다. 단건 예외는 확정할 수 없다. 운영 담당자는 최신 2건만으로 정책 변경 여부가 확정되는 것은 아님을 원본 검수에서 판단한다. 갱신은 상품 마스터에 한하며 전후 세율·근거 ID·검수자·사유를 `pos_product_vat_reviews`에 기록한다.

Migration 미적용이면 RPC 없음(`PGRST202`/`42883`)을 `migration_pending`으로 반환하고 기존 수집을 계속한다. 그 외 관측 실패는 `failed`와 비밀값 없는 오류 코드를 기록하며 기존 수집을 중단하지 않는다. 기존 앱과 배포 호환되지만 Migration 적용 전 VAT 관측·보호 기능은 활성화되지 않는다. 운영 반영 후 GPT가 권한, 근거 적재, conflict 표시 및 ETC3 8% 보존을 Postflight해야 한다.

로컬 검증: `node --test tests/pos-product-vat-review.test.mjs`. PGlite에서 정식 Migration 실행 및 단건/혼재/옵션/취소/수정/매핑/과거 원본/상품 동기화/동시 검토 예상값/미적용 호환성을 검증한다. 운영 자격증명은 사용하지 않는다.

검증 결과: 위 5건 PASS, 기존 paging/raw-json·query-io·pending-payment·payment-completeness 65건 PASS, reliable server adapter 1건 PASS(미확정 snapshot 제외 포함), 변경 VAT 코드 대상 TypeScript PASS. reliable ingestion의 기존 native Postgres 전체 테스트는 이번 변경에서 재실행하지 않았다.
