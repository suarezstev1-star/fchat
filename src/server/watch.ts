// What an outside watcher asks every few minutes through /api/health?watch=. It answers with
// what really happened, not with what was configured: "Receives notifications" in the dashboard
// only says the webhooks were turned on once.

import type { Db } from "./db"

export type Watch = "up" | "sends"

/** The sweep reads Instagram every 5 minutes: after this long without a good read, it is down. */
const READ_STALE_MIN = 20
/** Follow checks Meta could not answer in a day before it counts as a problem. */
const UNVERIFIED_MAX = 3

/** Marks that the comments of an account were just read from Instagram without errors. */
export async function markRead(db: Db, igUserId: string) {
  await db.query(
    `insert into app_settings (key, value) values ($1, now()::text)
     on conflict (key) do update set value = excluded.value, updated_at = now()`,
    [`sweep_ok:${igUserId}`],
  )
}

/** null when all is well, or a short code with no personal data: the answer is public. */
export async function problem(db: Db, watch: Watch): Promise<string | null> {
  if (watch === "up") {
    const accounts = await db.query<{ status: string; fresh: boolean }>(
      `select a.status, coalesce(s.updated_at > now() - make_interval(mins => $1), false) fresh
       from ig_accounts a left join app_settings s on s.key = 'sweep_ok:' || a.ig_user_id
       where a.status <> 'disconnected'`,
      [READ_STALE_MIN],
    )
    if (!accounts.length || accounts.some((a) => a.status !== "ok")) return "account"
    return accounts.some((a) => !a.fresh) ? "reading" : null
  }
  const [r] = await db.query<{ failed: number; unverified: number }>(
    `select count(*) filter (where status = 'failed' and finished_at > now() - interval '1 hour')::int failed,
            count(*) filter (where vars->>'follow_unverified' = 'true' and started_at > now() - interval '1 day')::int unverified
     from flow_runs`,
  )
  if (r.failed > 0) return "sending"
  return r.unverified >= UNVERIFIED_MAX ? "follow" : null
}
