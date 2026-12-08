// Demo only: gives the demo CS Closer a realistic attendance record for video 04.
// - A demo "CS Closer" pay role whose attendance affects base pay (example bands, NOT company policy).
// - November 2026: every work day marked by HR, with 2 Absent, 1 Sick and 1 Off duty day (with remarks).
// - December 2026: the work days up to today marked Present.
// Re-runnable. Refuses anything but the local yannis_demo database.
// Usage: node seed-closer-attendance.mjs
import { createRequire } from 'node:module'
const require = createRequire(new URL('../../packages/shared/package.json', import.meta.url))
const postgres = require('postgres')
const { uuidv7 } = require('uuidv7')

const sql = postgres({ host: '/tmp', database: 'yannis_demo', ssl: false, onnotice: () => {} })
const [{ db }] = await sql`SELECT current_database() AS db`
if (db !== 'yannis_demo') throw new Error(`refusing to seed ${db}`)

const [closer] = await sql`SELECT u.id, b.id AS branch_id, b.group_id FROM users u
  JOIN user_branches ub ON ub.user_id = u.id JOIN branches b ON b.id = ub.branch_id
  WHERE u.email = 'closer.demo@yannis.demo' LIMIT 1`
const [hr] = await sql`SELECT id FROM users WHERE role = 'HR_MANAGER' ORDER BY name LIMIT 1`

// November and December 2026, Monday to Friday (the default work days).
const workDays = (y, m, lastDay) => {
  const out = []
  for (let d = 1; d <= lastDay; d++) {
    const dt = new Date(Date.UTC(y, m - 1, d))
    if (dt.getUTCDay() >= 1 && dt.getUTCDay() <= 5) out.push(dt.toISOString().slice(0, 10))
  }
  return out
}
const today = new Date().toISOString().slice(0, 10)
const exceptions = {
  '2026-11-13': ['ABSENT', 'No show, no call'],
  '2026-11-18': ['SICK', 'Hospital visit, note given to HR'],
  '2026-11-25': ['ABSENT', 'Absent, no reason given'],
  '2026-11-27': ['OFF_DUTY', 'Approved day off'],
}
const days = [...workDays(2026, 11, 30), ...workDays(2026, 12, 31).filter((d) => d <= today)]

await sql.begin(async (tx) => {
  // Same actor variable withActor() sets, so the audit history names HR as the marker.
  await tx`SELECT set_config('yannis.current_user_id', ${hr.id}, true)`
  let [role] = await tx`SELECT id FROM payroll_pay_roles WHERE name = 'CS Closer (demo)' AND group_id = ${closer.group_id}`
  if (!role) {
    ;[role] = await tx`INSERT INTO payroll_pay_roles (id, group_id, name, category, attendance_config)
      VALUES (${uuidv7()}, ${closer.group_id}, 'CS Closer (demo)', 'CS_CLOSER',
              ${tx.json({ enabled: true, bands: [{ minAbsences: 2, deductionPercent: 10 }, { minAbsences: 4, deductionPercent: 25 }] })})
      RETURNING id`
  }
  await tx`UPDATE users SET pay_role_id = ${role.id} WHERE id = ${closer.id}`
  await tx`DELETE FROM attendance_records WHERE staff_id = ${closer.id} AND attendance_date >= '2026-11-01'`
  for (const d of days) {
    const [status, remark] = exceptions[d] ?? ['PRESENT', null]
    await tx`INSERT INTO attendance_records (id, staff_id, attendance_date, status, remark, branch_id, group_id, marked_by, marked_at)
      VALUES (${uuidv7()}, ${closer.id}, ${d}, ${status}, ${remark}, ${closer.branch_id}, ${closer.group_id}, ${hr.id}, ${d + 'T17:00:00+01:00'})`
  }
})
console.log(`attendance: ${days.length} days marked for the demo closer`)
await sql.end()
