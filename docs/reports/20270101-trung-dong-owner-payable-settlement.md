# BABA-LEDGER-TRUNG-DONG-01 — GPT 원문 검수·운영 적용 인계

착수 커밋: `28830363102d4bb252547b34b26aaf1bd100bafd`. 로컬 에이전트는 운영 DB에 아무것도 쓰지 않았다.

## 변경 내용

Migration `20270101101913_trung_dong_owner_payable_settlement.sql`
(SHA-256 `2ee039da32fd330a4f27ce51d4607701ab2861e262a51b84a6b7288aff0f8881`). 설치만으로는 데이터가 바뀌지 않는다.

| 객체 | 변경 |
|---|---|
| `ledger_payable_balance_anchors` | `coca_owner_anchor_scope` → `owner_balance_anchor_scope`. 코카콜라 조건은 그대로 두고 Trung Đông 1건(12 / 2026-12-28 / 454,000 / -448,100)만 추가 |
| `ledger_payable_anchor_settlements` | `anchor_id=1` 검사 제거. 기준잔액 표가 2건만 허용하고 FK·PK·UNIQUE는 유지 |
| `ledger_transactions` | `owner_payable_settlement_scope`에 Trung Đông 902,100 1건만 추가. 고정 `source_key`라 두 번째 행은 UNIQUE로 거절 |
| `ledger_coca_payable_balance_v1(date)` | `limit 1` → `where party_id=5` |
| `ledger_owner_payable_anchor_adjustment_v1(date)` | 코카콜라 지정 조회. 2026-12-28 이후는 Trung Đông 연결 무결성도 확인하며 금액은 더하지 않음 |
| 신규 `ledger_trung_dong_owner_settlement_check_v1()` | 내부용. 실행 권한 없음(소유자만) |
| 신규 `ledger_settle_trung_dong_owner_balance_v1(uuid,bigint,date,numeric,numeric,text,text,bigint)` | SECURITY DEFINER, `service_role`만 실행. 함수 안에서 활성 Owner/Master 확인 |

기존 코카콜라 등록·전환·잔여 함수, 지급 RPC, 선지급 배분 RPC, 월마감 보호 함수는 수정하지 않았다.

앱: `lib/ledger/payables.ts`(기준잔액 2건 허용, 거래처별 조정액 분리), `lib/ledger/entries.ts`(송금 카드에서 정산분을 "당월 매입분"으로 세지 않음).

## 실행 함수의 동작

한 트랜잭션에서 기준잔액 등록 → 비현금 채무 902,100 생성 → 기존 `ledger_apply_supplier_prepayment_v1`로 #2407에 400, 신규 채무에 448,100 배분 → 결과 확인 → 감사 기록 순으로 처리한다. 하나라도 실패하면 전부 취소된다.

- 11월 마감은 해제하지 않는다. 기존 RPC가 송금일과 입고일 중 늦은 날(12/31)의 월을 검사하므로 12월 배분으로 처리된다.
- 송금 #6790, movement #3574, 기존 278건(건수·합계·지문), #2407, 순채무 -448,100이 다르면 중단한다.

## 운영 적용 순서

1. **이 커밋의 앱이 Production READY인지 먼저 확인한다.** 이전 앱은 Trung Đông 기준잔액이 생기면 미납 화면 전체가 오류가 난다. 실행 후에는 이전 앱으로 되돌리지 않는다.
2. Migration을 적용하고 이력을 정합한다.
3. 12월이 아직 열려 있는지 확인하고 아래를 실행한다. `<...>`는 GPT가 채운다.

```sql
select public.ledger_settle_trung_dong_owner_balance_v1(
  '<새 UUID>'::uuid, 12, date '2026-12-28', 454000, -448100,
  '<Owner 확인 근거>', '<사유>', <활성 Owner/Master ID>);
```

기대 결과: `status=settled`, `adjustmentAmount=902100`, `appliedAmount=448500`, `remainingBalance=454000`, `partyOutstanding=1724000`(12/29 이후 입고·지급이 그대로일 때).

| 응답·오류 | 처리 |
|---|---|
| `already_settled` | 이미 완료됨. 추가 기록 없음 |
| `scope_mismatch` / `forbidden` / `invalid_input` | 입력 확인. 기록 없음 |
| `*_DRIFT` | 기준 데이터가 바뀜. 값을 고쳐 재시도하지 말고 원인 확인 |
| `55P03`(5초 잠금 대기 초과) | 다른 작업이 사용 중. 잠시 후 같은 요청 재실행 |
| `LEDGER_MONTH_CLOSED` | 12월이 마감됨. 해제하지 말고 보류 |

## Postflight에서 볼 점

- 신규 거래 1, 채무 1, 배분 2, movement 0, 감사 3(등록·배분·전환).
- **APP에서 기준일을 12/28로 조회하면 454,000이 아니라 16,190,000으로 나온다.** 송금을 12/31로 유지하므로 송금 전 채무(454,000 + 15,736,000)가 보이는 것이 맞다. 454,000은 정산분의 잔액이다.
- 12월 현금 지출 분류에서 448,100은 "미배분"에서 미분류(기타)로 옮겨진다. 지출 총액과 손익은 같다.
- 실행 후 12/28 이전 입고를 고치면 코카콜라처럼 화면을 멈추지 않고 일반 미납 증감으로 보인다. 수정이 잦은 거래처라 화면 전체가 멈추는 것을 피했다.

## 검증 결과

- 신규 DB 2건, 실제 PostgreSQL 동시 실행 1건: PASS.
- 코카콜라 DB·기준잔액·API 24건(Trung Đông API 2건 포함), 미납 조회·지급 81건: PASS.
- 장부 목록·월마감·선지급·매출 재분류: 102 PASS, 2 실패. 실패 2건(`ledger entries header…`, `month switch clears…`)은 착수 커밋에서도 같다.
- 기존에 깨져 있던 코카콜라 검사 9건은 테스트 준비만 고쳤다(누락 모듈 7, 오늘 날짜 의존 2).
- 코카콜라는 8~12월 잔액, 11/17 기준일, 마감 경고, SQL 결과를 설치 전·설치 후·실행 후로 비교해 모두 같다.
- 테스트 입고 278건은 합성 데이터이며 배분 지문만 그 값으로 바꿔 검사했다. 운영 지문은 읽기 전용 조회로 일치를 확인했다.
- TypeScript: 삭제된 경로를 가리키는 로컬 `.next` 캐시 오류 1건 외 없음. ESLint PASS.
- 미검증: 로그인한 Production 화면과 실제 운영 실행.
