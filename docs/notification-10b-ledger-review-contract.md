# BABA-NOTIFICATION-10B — 장부 검토 필요: 검산 결과 게시 계약

상태: **운영 HOLD.** Migration `20261223111500`은 운영 미적용이며, 적용해도 아무것도 게시·발송하지 않는다.
운영 적용, 최초 게시, 06:00 예약 지침 변경, 알림 활성화는 각각 별도 승인 대상이다.

- 유형 코드는 `ledger.inventory_purchase_review` 그대로, 표시 명칭만 `장부 검토 필요` / `Cần kiểm tra sổ sách`.
- 진입점은 private 함수 하나: `notification_private.ledger_sheet_review_publish(jsonb)`. DB 소유자만 실행할 수 있고
  API·Cron은 없다. APP, Dot, service_role은 실행할 수 없다.
- 04:10 Dot은 변경 없음. 06:00 GPT 감독 검산이 **이미 확인한 값**을 아래 구조로 옮긴다. 보고서 문장을 해석하거나
  식별자·금액·조회 근거를 만들어 넣지 않는다. 근거가 없는 항목은 게시하지 않고 기존 보고에 남긴다.
- 전체 필드 정의와 판정 규칙의 정본은 Migration 파일 머리말이다.

## 게시 예시 (정상 완료 회차)

```json
{
  "runId": "gpt-0600-2026-12-22-1",
  "businessDateFrom": "2026-12-22",
  "businessDateTo": "2026-12-22",
  "finishedAt": "2026-12-23T06:20:00+07:00",
  "areas": ["purchase", "expense", "income", "sales", "card", "account"],
  "steps": {
    "sheet": { "status": "ok", "checkedAt": "2026-12-23T06:05:00+07:00", "ref": "sheet2026:tab20261201:rev1", "count": 14 },
    "app": { "status": "ok", "checkedAt": "2026-12-23T06:08:00+07:00", "ref": "ledger-entries:2026-12", "count": 21 },
    "pos": { "status": "ok", "checkedAt": "2026-12-23T06:09:00+07:00", "ref": "pos-closure:2026-12-22", "count": 9 },
    "postCheck": { "status": "ok", "checkedAt": "2026-12-23T06:15:00+07:00", "ref": "post-check:2026-12-22", "count": 7 }
  },
  "accounts": [
    { "code": "store_cash", "sheet": 69690866, "app": 71890866, "explained": -2200000 }
  ],
  "items": [
    {
      "sourceKey": "sheet2026:tab20261201:2026-12-22:out:store_cash:aircon-repair",
      "fingerprint": "0123456789abcdef0123456789abcdef",
      "area": "expense",
      "businessDate": "2026-12-22",
      "status": "mismatch",
      "confirmedAt": "2026-12-23T06:15:00+07:00",
      "sheetAccount": "store_cash",
      "compared": { "amount": { "sheet": 2200000, "app": null } }
    }
  ]
}
```

표시: `12/22 · 일반 운영경비 미반영` / `시트 2,200,000₫ / APP 미확인`.

반영을 확인한 회차에서 같은 `sourceKey`로 해결한다. 금액만 같아서는 해결되지 않는다.

```json
{
  "status": "matched",
  "relation": { "kind": "ledger_transaction", "id": 6446 },
  "compared": {
    "amount": { "sheet": 2200000, "app": 2200000 },
    "account": { "sheet": "store_cash", "app": "store_cash" },
    "businessDate": { "sheet": "2026-12-22", "app": "2026-12-22" }
  }
}
```

## DB가 다시 확인하는 것

게시자가 적은 APP 값은 믿지 않고 `relation`이 가리키는 장부 원천(정정 포함 순액, 자금 이동, 미지급·지급 배분, 카드 배분)에서
다시 읽는다. 지정된 ID만 읽으며 상대 거래를 찾아 주지 않는다. 다르거나 원천에서 하나로 정해지지 않으면 그 항목은
`held`이고 아무것도 기록·생성·해결하지 않는다.

| 구분 | 규칙 | `reason` |
|---|---|---|
| APP 값 | 금액·지급상태·계좌·귀속일·배분·건수가 원천과 같아야 함 | `app_value_*` |
| | 원천에서 하나로 정해지지 않음 (미지급 매입의 계좌, 두 계좌로 나눈 지급 등) | `app_unverified_*` |
| | 귀속일·계좌가 다른데 비교 항목에 적지 않음 | `app_undeclared_*` |
| 영역 | 전표 유형·원천·분류가 게시한 영역과 맞아야 함 | 회차 거부 `relation_area` |
| 사건 동일성 | 영역, 최초 영업일, 입고 원본이 바뀌지 않음 | `area_changed` `business_date_changed` `purchase_changed` |
| | 기존 전표는 취소·전액 반전된 뒤에만 벗어날 수 있음 (`relation` 생략, `removedRef`도 동일) | `entry_in_force` |
| | 새 전표는 같은 `sourceKey`, 같은 입고, 또는 사건 발생 뒤 기표된 것만 인정 | `entry_unlinked` |
| | 발생 뒤 기표된 전표와 값이 똑같은 다른 전표가 있으면 판정하지 않음 | `entry_ambiguous` |
| | 한 전표는 한 사건에만 사용 (예외: 수납계좌 정정 전표, 아래) | `entry_in_use` |
| | 시트 값이 바뀌었으면 마지막 확인 이후의 `change`(kind `sheet`) 필요 | `sheet_change_unproven` |
| 계좌 | APP 잔액이 장부 합계와 같아야 함 | `app_balance` |
| | `explained` = 이 회차 거래가 그 계좌에 미치는 영향의 합 (계좌·부호·합계) | `explained` |
| | 보류되었거나 실제 지급액·계좌를 확정할 수 없는 거래가 있으면 판정하지 않음 | `effect_unknown` |
| 자동 기표 | 요청이 실제로 기표되었거나 해당 전표가 이미 있음 | `attempt_succeeded` |

매입 채무(`inventory_log`, `payable`)의 `amount`는 원금이지 지급액이 아니다. 계좌 영향은 실제 지급액으로만 계산한다.

- APP 쪽: 확정된 지급 배분과 그 지급의 자금 이동. 둘의 합이 다르거나(비현금 배분) 직접 지출이 섞여 있으면 `effect_unknown`.
- 시트 쪽: `allocation.sheet`. 없으면 `paymentStatus.sheet = paid`일 때만 원금 전액. `partial`인데 `allocation`이 없거나 상태와 금액이
  모순되면 `effect_unknown`. 계좌는 `account` 또는 `sheetAccount`로 적는다.
- 지급 전표 자체(`ledger_transaction`)를 가리키면 `amount`가 곧 지급액이다. APP에 없는 거래의 `amount.sheet`는 `sheetAccount`에서 실제 나간(들어온) 금액이다.
- 회차 종료일 뒤의 지급이 포함된 거래도 판정하지 않는다.

예: 원금 36,000₫, APP 지급 27,000₫, 시트 지급 30,000₫ → `amount` 36,000/36,000, `paymentStatus` partial/partial,
`allocation` 30,000/27,000, `sheetAccount` store_cash → 계좌 영향 −3,000₫.

### 다른 유형의 전표로 보완한 POS 매출 (`20261229202246`, 운영 적용 후)

POS 전표 한 건을 수입·수납계좌 정정·잔액 조정 전표로 바로잡은 경우, 아래를 모두 만족할 때만 `amount`를 **그 사건 계좌의
부호 포함 순이동액**으로 확인한다. 하나라도 어긋나면 종전처럼 회차가 `relation_area`로 거부된다.

- 이미 있는 `sales` 사건이고 영업일과 계좌가 같다. `relation.id`는 그 사건의 원본 POS 전표, `also`는 보완 전표 전부다.
- 새 보완 전표는 열린 사건을 `matched`로 해결할 때만 받는다. `mismatch`로는 이미 그 사건에 속한 전표만 적을 수 있다.
- 보완 전표는 유효한 수동 전표이고, 같은 영업일에 전액이 그 계좌에서 움직였으며, `sourceKey`가 다음 형식이다.

| 유형 | `sourceKey` |
|---|---|
| 수입 | `sheet-entry:<파일>:<탭 8자리>:<영업일>:income-…` |
| 잔액 조정 | `sheet-entry:…:<영업일>:balance-…` 또는 `sheet-recon:<영업일>:pos-cash:…` / `pos-manual-confirmed:…` |
| 이체 (수납계좌 정정만) | `sheet-entry:…:<영업일>:custody-…`. 실제 이체(`transfer-…`)는 별도 시트 거래이므로 받지 않는다 |

```text
sourceKey pos:2026-12-27:cash · relation { kind: ledger_transaction, id: 6623, also: [6686, 6687, 6689] }
amount 2044600 / 2044600 · account store_cash / store_cash · businessDate 2026-12-27 / 2026-12-27
1,809,400 + 90,000 - 217,800 + 363,000 = 2,044,600
```

### 두 POS 사건이 함께 쓰는 수납계좌 정정 전표 (`20261230064200`, 운영 적용 후)

수납계좌 정정 전표 하나는 출금계좌와 입금계좌를 각각 한 번 움직인다. 그 두 계좌의 POS 사건이 자기 계좌의 이동만 하나씩 쓸 때는
같은 전표를 함께 연결할 수 있다. 장부 원천과 기록된 사건에서 아래를 모두 확인하며, 하나라도 어긋나면 종전처럼 `entry_in_use`다.

- 두 사건 모두 이미 있는 `sales` 사건이고, 영업일이 같고 계좌가 다르다.
- 전표가 유효한 수동 `transfer`이고 `sourceKey`가 그 영업일의 `sheet-entry:…:<영업일>:custody-…`이다. 순이동은 두 사건의 계좌에만 있고
  금액이 전표 금액과 같으며 부호가 반대다.
- 새로 연결할 때는 해당 사건이 열려 있고 `matched`이며, 두 사건의 원본 POS 전표가 각자의 계좌·영업일에 유효하다.
- 이미 연결된 전표는 상대 사건의 이후 변화와 관계없이 다시 확인하거나 재오픈할 수 있다.

제3의 사건, 같은 계좌의 다른 사건, 자금 이동 사건, 실제 이체, 수입·잔액 조정 전표, 지급 배분은 함께 쓸 수 없다.

```text
pos:2026-12-29:cash   id 6692, also [6707, 6709]   2,554,600 - 490,200 + 680,800 = 2,745,200
pos:2026-12-29:other  id 6695, also [6707, 6708]   2,078,800 + 490,200 + 462,000 = 3,031,000
```

정정 전표가 일부 반전된 상태로 두 사건을 `mismatch`로 한 회차에 함께 게시하면 그 회차의 계좌 잔액은 `effect_unknown`으로 보류된다
(게시 함수의 기존 규칙이며 거래 판정에는 영향이 없다).

불완전 회차는 열린 사건에 자동 기표 상태만 더한다. 기존 금액·전표·계좌 근거는 바꾸지 않는다.

## 게시자가 지킬 것

| 상황 | 게시 방법 |
|---|---|
| 정상 후불·부분·합산 결제, 정상 HOLD, 무후보, 이미 해결된 거래 | 게시하지 않음 |
| Dot 보고에 접근하지 못함 | 게시하지 않음 (`not_run`) |
| 시트 정리 미완료 | `steps.sheet.status = not_finished`, 거래·잔액 없음 |
| 조회 실패 (2회 이상 확인) | 해당 단계 `failed` + `reason`, 거래·잔액 없음 |
| 자동 기표 실패·제출 결과 미확정 | `compared.posting.app = failed / unknown` + `attempt` { `at`, `requestId`(지급 요청 UUID·수동 기표 sourceKey) 또는 `ref`(실행 기록) }. 불완전 회차에서도 가능. 식별자가 없으면 게시하지 않음 |
| 원인을 모르는 계좌 잔차 | `accounts`에 잔액, `explained`에 게시한 거래로 설명되는 금액, `balancedThrough`에 마지막 일치 영업일 |
| APP에 없는 거래 | `amount.app = null` + `sheetAccount`(시트의 계좌, 자금 이동은 `출금>입금`) |
| 여러 전표가 시트 한 건 | `relation.also`에 나머지 전표 ID. 한 지급이 시트 여러 줄이면 줄마다 해당 `payable` |
| 활성화 이전 영업일이 나중에 바뀜 | `change`에 실제 변경 전표·입고 ID 또는 시트 변경 시각과 revision |

`explained`와 잔차는 모두 `시트 − APP` 부호를 쓴다. 이전 실패를 해결하려면 실패했던 영업일까지 포함한 범위로 다시 검산한다.

## 표시용 근거 `info` (UI-REFINE-01-A, Migration 20270101162014 적용 후에만)

항목에 선택적으로 붙인다. 판정·매칭·본문·PUSH에는 쓰지 않고 상세 화면에만 나온다. 적용 전 DB는 `item_shape`로 회차를 거부한다.
확인하지 못한 값은 적지 않는다. 적지 않으면 화면에 정보 없음으로 표시된다.

```jsonc
// 항목의 한 키
"info": {
  "description": "얼음 구매",
  "party": { "kind": "partner", "id": 10 },
  "source": "sheet2026:tab20261231:line-ice",
  "evidence": ["evidence:photo-20261231-001"],
  "processing": {
    "status": "failed",
    "reason": "timeout",
    "attempts": [{ "at": "2027-01-01T05:58:00+07:00", "result": "failed", "ref": "workflow:run-20270101-0600" }]
  }
}
```

| 키 | 규칙 | 거부 사유 |
|---|---|---|
| `description` | 시트 거래 내용 1~200자, 줄바꿈 없음. 개인정보 금지(`@`와 9자리 이상 연속 숫자는 거부) | `info_description` |
| `party` | 원천에서 ID까지 확인한 거래처만. `partner` 또는 `ledger_party`의 ID. 이름이 같다는 이유로 적지 않는다. DB가 `relation`(없으면 전표·입고·채무를 가리키는 `sourceKey`)의 거래처와 **ID로** 대조한다: 같으면 APP 확인, 비교할 거래처가 APP에 없으면 "검산 보고"로 구분 표시, 다르면 이름이 같아도 거부 | `info_party` |
| `source` / `evidence` | 참조 문자열(8~200자), 증빙은 1~5개. `description`이나 `party`를 적으면 `source`(그 시트 줄의 참조)는 필수 | `info_source` / `info_evidence` |
| `processing.status` | `failed` 시도 후 실패, `unknown` 시도했으나 결과 미확인, `held` 의도적 보류, `not_attempted` 시도 안 함. `compared.posting.app`과 모순되면 거부 | `info_processing` |
| `processing.reason` | `failed`: auth timeout http_error unavailable rejected month_closed conflict other · `unknown`: timeout http_error unavailable no_response other · `held`·`not_attempted`: evidence_missing party_unverified amount_unclear ambiguous_match unsupported approval_required policy_hold other. `other`는 `note`(1~200자) 필수 | `info_processing` |
| `processing.attempts` | 실제 시도만 오래된 순 1~5개 `at`·`result`·`requestId` 또는 `ref`. `failed`·`unknown`은 필수이고 마지막 결과가 status와 같아야 함. 같은 항목에 `compared.posting`이 있으면 마지막 시도는 `attempt`와 같은 시각·식별자여야 함. `not_attempted`에는 금지 | `info_attempts` |
| 〃 | `requestId`의 전표가 장부에 있으면 실패가 아님 | `info_attempt_succeeded` |

- 불일치 원인(`compared`)과 처리 사유(`processing`)는 별개다. 원인을 처리 사유에 적지 않는다.
- 미해결 상태가 이어지는 동안 다시 보내지 않은 키는 마지막 값을 유지한다. `fingerprint`가 바뀌거나 해결 후 재발하면 모두 비운다. `relation`이 바뀌면 거래처를 비운다.
- 불완전 회차에서는 `processing`만 반영한다. 나머지 키와, 기존과 다른 `fingerprint`·`relation`으로 온 `processing`은 무시한다.
- 기존 사건의 `posting`·`attempt`와 모순되는 `processing`은 무시한다: 이미 시도가 있는데 `not_attempted`, 기존과 다른 실패/결과불명, 알려진 시도보다 이전이거나 같은 시각의 다른 시도.
- 무시된 키는 해당 항목 결과의 `infoIgnored`에 나온다. 회차와 판정은 그대로 진행되며 재게시할 필요가 없다.
- 새 처리 상태가 오면 이전 상태는 "이전 처리"로 한 건 남는다.
- `matched`와 `held` 항목의 `info`는 저장하지 않는다.
- 계좌별 검산 금액은 기존 `accounts`에서 DB가 보관한다. 새로 보낼 것은 없다. 분해가 보류된 계좌는 양쪽 잔액과 보류 사유만 남는다.

## 응답

회차: `ok` `duplicate` `conflict` `incomplete` `stale`(24시간 초과) `invalid_input` `invalid_items` `busy`(같은 회차 재시도).

항목: `created` `observed` `resolved` `already_matched` `unknown_case` `unproven`(이전 비교 항목이나 실패 범위가 빠짐, 유지)
`stale`(더 늦은 회차가 이미 판정) `disabled`(활성화 전 기준선) `held`(원천과 다르거나 확인 불가, 기록 없음)
`covered`(원인이 같음이 확인된 기존 알림이 열려 있음). `held`와 `unproven`에는 `reason`이 붙는다.

`covered`는 시트 금액이 입고 원본 금액과 같고 장부 금액만 다르거나 기표에 실패한 경우, 또는 같은 입고의 미지급만 남은 경우다.
같은 입고라는 이유만으로는 생략하지 않고 둘 다 표시한다.

## 한계

- 활성화 전에 끝난 영업일의 문제는 알리지 않는다. 정책을 저장하면 그 시각이 새 기준이 된다.
- 이미 열린 장부 검토 알림이 있는 상태에서 나중에 내부 입고 알림이 생기면 둘 다 표시된다.
- 06:00 게시는 현재 발송 예약 시간대 밖이고 PUSH는 1시간 안에만 유효하므로 사실상 APP 표시만 기대할 수 있다.
- `requestId`가 장부에 없다는 것은 확인하지만 `ref`의 실행 기록과 시트 값·`removedRef`·revision은 DB가 확인할 수 없다. 06:00 검산의 책임이다.
- 사건 발생 전에 이미 있던 전표를 게시자가 놓쳐 `미반영`으로 알린 경우, 그 전표에 같은 `sourceKey`가 없으면 자동 해결되지 않는다.
  발생 뒤 기표된 전표는 모든 값이 같고 유일할 때만 인정하며, 그것이 같은 실제 거래인지는 `relation`을 적은 게시자가 책임진다.
- DB 접속 자체가 안 되면 게시할 수 없다. 기존 보고로 알린다.
