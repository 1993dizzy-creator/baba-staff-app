import test from 'node:test';
import assert from 'node:assert/strict';
import { getBusinessDate } from '../lib/common/business-time.ts';
import { normalizeReservationCandidate } from '../lib/reservations/candidate.ts';
import { localVisit } from '../lib/reservations/policy.ts';
import { analyzeZaloReservation, visibleZaloMessage, zaloInboxCandidate } from '../lib/reservations/zalo-candidate.ts';

const received = (messageText, extra = {}) => ({
  id: 7, status: 'received', piiPurged: false, reservationIds: [],
  deliveryCount: 1, payloadMismatchCount: 0, messageText,
  messageAt: '2026-12-24T01:30:00+07:00', senderName: 'Synthetic sender',
  ...extra,
});
const ko = '@Bot đặt BABA 예약자: 김테스트, 2026년 12월 24일 오후 7시 30분, 4명';
const vi = '@đặt BABA Tên khách: Nguyễn Mẫu, ngày 25/12/2026 lúc 19h30, 6 khách';
const fields = (customerName, visitDate, visitTime, partySize) => ({ fields: { customerName, visitDate, visitTime, partySize } });

test('extracts explicit KO and VI names, full visit dates, clock times and party sizes', () => {
  assert.deepEqual(zaloInboxCandidate(received(ko)), fields('김테스트', '2026-12-24', '19:30', 4));
  assert.deepEqual(zaloInboxCandidate(received(vi)), fields('Nguyễn Mẫu', '2026-12-25', '19:30', 6));
  assert.deepEqual(zaloInboxCandidate(received('예약자 김테스트 방문 2026-12-24 19시 4명')), fields('김테스트', '2026-12-24', '19:00', 4));
  assert.deepEqual(zaloInboxCandidate(received('Tên: Khách Mẫu ngày 25 tháng 12 năm 2026, 7 giờ 5 phút tối, số người: 3')),
    fields('Khách Mẫu', '2026-12-25', '19:05', 3));
  assert.deepEqual(zaloInboxCandidate(received('예약 1:30 PM, 이름: 김테스트, 2026-12-24, 3명')),
    fields('김테스트', '2026-12-24', '13:30', 3));
  assert.deepEqual(zaloInboxCandidate(received('Tên: Nguyễn Mẫu, 25/12/2026, 7 giờ rưỡi tối, 3 người')),
    fields('Nguyễn Mẫu', '2026-12-25', '19:30', 3));
});

test('relative dates use the ICT message calendar date, while existing business date starts at 03:00', () => {
  const message = received('예약자 김테스트 내일 오후 7시, 3명');
  assert.equal(getBusinessDate(new Date(message.messageAt)), '2026-12-23');
  assert.deepEqual(zaloInboxCandidate(message), fields('김테스트', '2026-12-25', '19:00', 3));
  assert.deepEqual(zaloInboxCandidate({ ...message, messageAt: null }), fields('김테스트', null, '19:00', 3));
  assert.deepEqual(zaloInboxCandidate({ ...message, messageAt: '2026-12-24T01:30:00' }), fields('김테스트', null, '19:00', 3));
  const overnight = zaloInboxCandidate(received('Tên: Nguyễn Mẫu, hôm nay lúc 02:30, 4 người'));
  assert.deepEqual(overnight, fields('Nguyễn Mẫu', '2026-12-24', '02:30', 4));
  assert.equal(localVisit(overnight.fields.visitDate, overnight.fields.visitTime), '2026-12-24T02:30:00+07:00');
});

test('missing, invalid and ambiguous inputs remain blank without borrowing the sender or manual defaults', () => {
  assert.deepEqual(zaloInboxCandidate(received('Đặt bàn lúc 7h, 3 người')), fields(null, null, null, 3));
  assert.deepEqual(zaloInboxCandidate(received('Tên Khách Mẫu, 25/12/2026, 19h30, 3 người')), fields(null, '2026-12-25', '19:30', 3));
  assert.deepEqual(zaloInboxCandidate(received('예약자 미정, 12월 24일 19:30')), fields(null, null, '19:30', null));
  assert.deepEqual(zaloInboxCandidate(received('Tên: Nguyễn Mẫu, 31/02/2026, 25:00, 999 người')), fields('Nguyễn Mẫu', null, null, null));
  assert.deepEqual(zaloInboxCandidate(received('이름: 김테스트, 2026-12-24 19~20시, 2~4명')), fields('김테스트', '2026-12-24', null, null));
  assert.deepEqual(zaloInboxCandidate(received('이름: 김테스트, 2026-12-24 오후 7시쯤, 4명')), fields('김테스트', '2026-12-24', null, 4));
});

test('marks change, cancellation, multiple reservations and suspected repeats as reviews, not new drafts', () => {
  for (const text of [ko + ' 예약 변경', vi + ' hủy đặt bàn', 'Giúp tôi dời lịch đặt bàn']) {
    assert.deepEqual(zaloInboxCandidate(received(text)), { review: 'change' });
  }
  for (const text of ['예약 1: ' + ko + '\n예약 2: ' + ko, vi + ' hoặc 20:30', ko + '\n' + vi]) {
    assert.deepEqual(zaloInboxCandidate(received(text)), { review: 'multiple' });
  }
  for (const extra of [{ deliveryCount: 2 }, { payloadMismatchCount: 1 }]) {
    assert.deepEqual(zaloInboxCandidate(received(ko, extra)), { review: 'duplicate' });
  }
  assert.deepEqual(zaloInboxCandidate(received(vi + ' gửi lại')), { review: 'duplicate' });
});

test('quarantine, linked, dismissed, purged and non-text items never supply editable drafts', () => {
  for (const extra of [
    { status: 'quarantined', quarantineReason: 'not_group' },
    { status: 'quarantined', quarantineReason: 'other_event' },
    { status: 'linked' }, { status: 'dismissed' }, { reservationIds: [1] }, { piiPurged: true }, { messageText: null },
  ]) {
    assert.deepEqual(zaloInboxCandidate(received(ko, extra)), { review: 'unavailable' });
  }
});

test('removes only this Bot mention from display and leaves the fixture source text intact', () => {
  const message = received(ko);
  assert.equal(visibleZaloMessage(message.messageText), ko.split('BABA ')[1]);
  assert.equal(message.messageText, ko);
  assert.equal(visibleZaloMessage('@đặt BABA2 và @NhânViên'), '@đặt BABA2 và @NhânViên');
  assert.equal(visibleZaloMessage('@đặt BABA'.normalize('NFD') + '  ghi chú'), 'ghi chú');
});

test('structured source data can use the same candidate fields without a Zalo message', () => {
  const structured = { customerName: '  Structured Fixture ', visitDate: '2026-12-25', visitTime: '18:10', partySize: 7 };
  assert.deepEqual(normalizeReservationCandidate(structured),
    { customerName: 'Structured Fixture', visitDate: '2026-12-25', visitTime: '18:10', partySize: 7 });
  assert.deepEqual(normalizeReservationCandidate({ visitDate: '2026-02-29', partySize: 0 }),
    { customerName: null, visitDate: null, visitTime: null, partySize: null });
});
test('recognizes explicit Vietnamese shorthand while leaving ambiguous time blank', () => {
  assert.deepEqual(zaloInboxCandidate(received('Tên: a Mẫu Sen\n25/12/2026\n5 rưỡi chiều\n2ng')),
    fields('Mẫu Sen', '2026-12-25', '17:30', 2));
  assert.deepEqual(zaloInboxCandidate(received('25/12 7h30 2 ng')), fields(null, null, null, 2));
  assert.equal(zaloInboxCandidate(received('7h30 2-4ng')).fields.partySize, null);
});

test('requires positive booking evidence and a complete unambiguous seat request for automation', () => {
  const valid = 'Đặt bàn\nTên: Mẫu Sen\n2026-12-25 19h30\n3ng';
  assert.deepEqual(analyzeZaloReservation(received(valid + '\nBAR1, BAR2, BAR3')).tables.tableNames, ['BAR1', 'BAR2', 'BAR3']);
  assert.equal(analyzeZaloReservation(received(valid + '\nBAR1, BAR2, BAR3')).ready, true);
  for (const shorthand of ['BAR1-3', 'BAR 1, 2, 3', 'BAR1/2/3', 'BAR1, BAR2, 3']) {
    const request = analyzeZaloReservation(received(valid + '\n' + shorthand));
    assert.deepEqual(request.tables.tableNames, ['BAR1','BAR2','BAR3']);
    assert.equal(request.ready, true, shorthand);
  }
  for (const shorthand of ['BAR1-12', 'BAR3-1', 'BAR1, 1, 3', 'BAR1, 2', 'BAR1-3 hoặc BAR5']) {
    assert.equal(analyzeZaloReservation(received(valid + '\n' + shorthand)).ready, false, shorthand);
  }
  for (const choice of ['BAR1 or BAR3', 'BAR1~BAR3']) {
    assert.equal(analyzeZaloReservation(received(valid.replace('3ng','2ng')+'\n'+choice)).ready, false, choice);
  }
  assert.equal(analyzeZaloReservation(received(valid + '\nb14')).ready, true);
  assert.deepEqual(analyzeZaloReservation(received(valid + '\nBàn: 14')).tables.tableNames, ['14']);
  assert.equal(analyzeZaloReservation(received(valid.replace('3ng', 'tầm 3ng'))).ready, false);
  assert.equal(analyzeZaloReservation(received(valid.replace('2026-12-25', '25/12'))).ready, false);
  assert.equal(analyzeZaloReservation(received(valid + '\nlùi xuống 20h')).intent, 'change');
  assert.equal(analyzeZaloReservation(received(valid + '\nhủy')).intent, 'cancel');
  assert.equal(analyzeZaloReservation(received(valid + '\ncòn bàn không')).intent, 'inquiry');
  assert.equal(analyzeZaloReservation(received(valid.replace('Đặt bàn\n', ''))).intent, 'general');
});

test('booking prohibitions suppress both automatic entry and editable new drafts', () => {
  for (const phrase of ['Đừng đặt bàn', 'Không nhận đặt bàn', 'Không nhận thêm khách đặt bàn', 'Không cần đặt bàn', 'Không được đặt chỗ',
    '예약하지 마세요', '예약 금지', '예약 안 받아요', 'Do not book a table', 'No booking required', 'Not accepting reservations']) {
    const entry = received('Đặt bàn\nTên: Mẫu Sen\n2026-12-25 19h30\n3ng\n' + phrase);
    assert.deepEqual(zaloInboxCandidate(entry), { review: 'non_booking' }, phrase);
    assert.equal(analyzeZaloReservation(entry).ready, false, phrase);
  }
});

test('FIX-02 recognizes a separate typed party count after a shorthand BAR list', () => {
  const message = suffix => received('Đặt bàn\nTên: Mẫu Sen\n2026-12-25 19h30\n' + suffix);
  for (const shape of ['BAR 1,2,3 3인', 'BAR 1,2,3 3ng', 'BAR 1/2/3 3 ng', 'BAR1–3 3명']) {
    const {tables, candidate, ready} = analyzeZaloReservation(message(shape));
    assert.deepEqual(tables.tableNames, ['BAR1','BAR2','BAR3'], shape);
    assert.equal(candidate.fields.partySize, 3, shape);
    assert.equal(ready, true, shape);
  }
  for (const shape of ['BAR 1,2,3 2인', 'BAR 1,2,3 4ng', 'BAR 1,2,3 3', 'BAR 1,2,3ng',
    'BAR 1,2,3 3-4ng', 'BAR 1,2,3 3인분', 'BAR 1,2,3 3ng\n4명', 'BAR 1,2,2 3ng', 'BAR 1,2,3 3ng hoặc BAR5']) {
    assert.equal(analyzeZaloReservation(message(shape)).ready, false, shape);
  }
});
