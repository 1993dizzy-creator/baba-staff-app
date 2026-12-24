import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { fixture, create, rpc, queryRows } from './helpers/reservation-hardening-fixture.mjs';
import { reservationTables } from '../lib/reservations/policy.ts';

const migration = readFileSync('supabase/migrations/20261224133143_reservation_duration_and_overlap_review.sql', 'utf8');
const table = reservationTables[0].id;
const link = (db, reservation, actor = 4) => rpc(db, 'reservation_link_table_v1', [actor, reservation.id, reservation.version, table]);
const review = (db, reservation, token, actor = 4) => rpc(db, 'reservation_link_table_review_v1', [actor, reservation.id, reservation.version, table, token]);

test('new default is 150 through RPC and schema, explicit durations and existing rows are preserved', async () => {
  const db = await fixture();
  try {
    const old = await create(db);
    await db.exec(migration);
    assert.equal((await create(db)).durationMinutes, 150);
    assert.equal((await create(db, { durationMinutes: 60 })).durationMinutes, 60);
    assert.equal((await queryRows(db, 'select duration_minutes from reservation_private.reservations where id=$1', [old.id]))[0].duration_minutes, 120);
    assert.equal((await queryRows(db, `insert into reservation_private.reservations
      (customer_name, party_size, reserved_at, business_date, created_by, updated_by)
      values ('Synthetic', 2,'2026-11-15T21:00+07','2026-11-15', 4, 4)
      returning duration_minutes`))[0].duration_minutes, 150);
  } finally { await db.close(); }
});

test('overlap review is explicit, bound to current conflicts and still blocks ordinary writes against exceptions', async () => {
  const db = await fixture();
  try {
    await db.exec(migration);
    const first = await create(db, { reservedAt: '2026-11-15T19:00:00+07:00' });
    const second = await create(db, { reservedAt: '2026-11-15T21:00:00+07:00' });
    const third = await create(db, { reservedAt: '2026-11-15T21:10:00+07:00' });
    const fourth = await create(db, { reservedAt: '2026-11-15T21:30:00+07:00' });
    const link1 = await link(db, first);
    assert.equal(link1.status, 'ok');
    const conflict = await link(db, second);
    assert.equal(conflict.status, 'table_conflict');
    assert.deepEqual(conflict.conflicts.map(c => c.reservationId), [first.id]);
    assert.equal((await review(db, second, conflict.reviewToken, 5)).status, 'forbidden');
    assert.equal((await review(db, second, '0'.repeat(64))).status, 'table_conflict');
    const priorThird = await link(db, third);
    const approved = await review(db, second, conflict.reviewToken);
    assert.equal(approved.status, 'ok');
    const stale = await review(db, third, priorThird.reviewToken);
    assert.notEqual(stale.reviewToken, priorThird.reviewToken);
    assert.deepEqual(stale.conflicts.map(c => c.reservationId), [first.id, second.id]);
    assert.equal((await link(db, approved.reservation)).unchanged, true);
    await rpc(db, 'reservation_release_table_v1', [4, first.id, link1.reservation.version, link1.reservation.tables[0].linkId, 'synthetic']);
    assert.deepEqual((await link(db, fourth)).conflicts.map(c => c.reservationId), [second.id]);
    await assert.rejects(db.query(`insert into reservation_private.reservation_table_links(reservation_id,table_id,planned_range,linked_by)
      values ($1,$2,tstzrange('2026-11-15T21:30+07','2026-11-15T22:00+07','[)'),4)`, [fourth.id, table]),
    error => error.code === '23P01');
    const audit = (await queryRows(db, `select actor_user_id, changes from reservation_private.reservation_events
      where reservation_id = $1 and event_type = 'table_linked'`, [second.id]))[0];
    assert.equal(audit.actor_user_id, 4);
    assert.equal(audit.changes.overlapReview[0].reservationId, first.id);
  } finally { await db.close(); }
});

test('touching ranges stay ordinary across midnight and edit failures keep existing links and version', async () => {
  const db = await fixture();
  try {
    await db.exec(migration);
    const first = await create(db, { reservedAt: '2026-11-15T23:00:00+07:00' });
    const second = await create(db, { reservedAt: '2026-11-16T01:30:00+07:00' });
    assert.equal((await link(db, first)).status, 'ok');
    const linked = (await link(db, second)).reservation;
    const result = await rpc(db, 'reservation_update_v1', [4, second.id, linked.version,
      { value: JSON.stringify({ reservedAt: '2026-11-16T01:29:00+07:00' }), type: '::jsonb' }]);
    assert.equal(result.status, 'table_conflict');
    assert.equal((await queryRows(db, 'select version from reservation_private.reservations where id=$1',[second.id]))[0].version, linked.version);
  } finally { await db.close(); }
});
