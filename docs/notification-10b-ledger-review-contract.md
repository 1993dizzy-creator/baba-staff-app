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

## 게시자가 지킬 것

| 상황 | 게시 방법 |
|---|---|
| 정상 후불·부분·합산 결제, 정상 HOLD, 무후보, 이미 해결된 거래 | 게시하지 않음 |
| Dot 보고에 접근하지 못함 | 게시하지 않음 (`not_run`) |
| 시트 정리 미완료 | `steps.sheet.status = not_finished`, 거래·잔액 없음 |
| 조회 실패 (2회 이상 확인) | 해당 단계 `failed` + `reason`, 거래·잔액 없음 |
| 자동 기표 실패·제출 결과 미확정 | `compared.posting.app = failed / unknown` + `attemptedAt` (불완전 회차에서도 가능) |
| 원인을 모르는 계좌 잔차 | `accounts`에 잔액, `explained`에 게시한 거래로 설명되는 금액, `balancedThrough`에 마지막 일치 영업일 |
| 활성화 이전 영업일이 나중에 바뀜 | `change`에 실제 변경 전표·입고 ID 또는 시트 변경 시각과 revision |

`explained`와 잔차는 모두 `시트 − APP` 부호를 쓴다. 이전 실패를 해결하려면 실패했던 영업일까지 포함한 범위로 다시 검산한다.

## 응답

회차: `ok` `duplicate` `conflict` `incomplete` `stale`(24시간 초과) `invalid_input` `invalid_items` `busy`(같은 회차 재시도).

항목: `created` `observed` `resolved` `already_matched` `unknown_case` `unproven`(이전 비교 항목이나 실패 범위가 빠짐, 유지)
`stale`(더 늦은 회차가 이미 판정) `disabled`(활성화 전 기준선) `held`(발생 시점 미입증, 기록 없음)
`covered`(같은 입고의 기존 알림이 열려 있음).

## 한계

- 활성화 전에 끝난 영업일의 문제는 알리지 않는다. 정책을 저장하면 그 시각이 새 기준이 된다.
- 이미 열린 장부 검토 알림이 있는 상태에서 나중에 내부 입고 알림이 생기면 둘 다 표시된다.
- 06:00 게시는 현재 발송 예약 시간대 밖이고 PUSH는 1시간 안에만 유효하므로 사실상 APP 표시만 기대할 수 있다.
- DB 접속 자체가 안 되면 게시할 수 없다. 기존 보고로 알린다.
