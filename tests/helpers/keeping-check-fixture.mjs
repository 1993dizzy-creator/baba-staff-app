// KEEPING-01: the daily-work chain plus the keeping confirmation migration, a BAR leader and staff, and a movable clock
// that the confirmation functions read too. Synthetic rows only; isolated PGlite or a throwaway local PostgreSQL.
import { readFileSync } from 'node:fs';
import { dailyWorkFixture, KEEPING, setClock, turnOn } from './daily-work-fixture.mjs';

export const KEEPING_CHECK_MIGRATION = readFileSync('supabase/migrations/20261230110000_notification_keeping_manual_check.sql', 'utf8').replaceAll('\r', '');
export const BAR_LEADER = 61, HALL_LEADER = 62, BAR_STAFF = 63;
export const NOW = '2028-06-10T10:00:00+07:00';
const checkClock = `do $clock$ declare f record; begin
  for f in select p.oid from pg_proc p where p.proname in ('manual_check_of','notification_manual_check_v1') and p.prosrc ~ '\\mnow\\(\\)' loop
    execute regexp_replace(pg_get_functiondef(f.oid),'\\mnow\\(\\)','public.qa_now()','g');
  end loop; end $clock$;`;

export async function keepingCheckFixture({ Database, migrate = true } = {}) {
  const db = await dailyWorkFixture({ Database });
  const apply = async () => { await db.exec(KEEPING_CHECK_MIGRATION); await db.exec(checkClock); };
  await db.exec(`insert into public.users(id,username,name,role,part,is_active,app_login_enabled) values
      (${BAR_LEADER},'qa-bar','QA Bar Leader','leader','bar',true,true),(${HALL_LEADER},'qa-hall','QA Hall Leader','leader','hall',true,true),
      (${BAR_STAFF},'qa-staff','QA Bar Staff','staff','bar',true,true);
    update notification_private.work_runtime set installed_at = '2020-01-01'`);
  if (migrate) await apply();
  await setClock(db, NOW);
  await turnOn(db, KEEPING, '2028-05-01T12:00:00+07:00');
  const rows = async (sql, args = []) => (await db.query(sql, args)).rows;
  const rpc = async (fn, ...args) => (await rows(`select public.${fn}(${args.map((_, i) => `$${i + 1}`).join(',')}) r`, args))[0].r;
  const add = (id, expires, name = 'QA Gin') => db.query(`insert into public.bar_keepings(id,expires_at,liquor_name,created_at) values ($1,$2,$3,'2028-01-01')`, [id, expires, name]);
  const sync = async id => (await rpc('notification_work_sync_v1', KEEPING, id)).results[0].status;
  const list = async (actor, filter = 'open') => { const r = await rpc('notification_list_v1', actor, filter, null, 50); return (r.items ?? []).filter(i => i.typeCode === KEEPING); };
  const card = async (actor, id, filter = 'open') => (await list(actor, filter)).find(i => i.subjectId === String(id));
  const check = (actor, item, version = item.checkVersion, type = KEEPING) => rpc('notification_manual_check_v1', actor, item.id, type, version);
  const badge = async actor => (await rpc('notification_unread_count_v1', actor)).openCount;
  const audit = () => rows('select notification_id::int id,revision,subject_id,facts,actor_user_id::int actor,actor_name name,body_ko ko from notification_private.manual_checks where type_code = $1 order by checked_at,revision', [KEEPING]);
  return { db, rows, rpc, add, sync, list, card, check, badge, audit, apply };
}
