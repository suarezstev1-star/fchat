import { connection, NextResponse, type NextRequest } from "next/server"
import { safeEqual } from "@/server/crypto"
import { env } from "@/server/env"
import { getDb } from "@/server/db"
import { secrets } from "@/server/config"
import { httpInstagram } from "@/server/instagram"
import { fetchRecentComments, sweepComments } from "@/server/sweep"
import { bootstrap, originCandidates, runCycle } from "@/server/worker"

export const maxDuration = 60

// Called by the Vercel cron every 5 minutes: answers the comments Meta never notified.
// Like /api/cron, with CRON_SECRET only whoever sends it gets in; without it, it runs
// at most once every 4 minutes no matter who calls.
export async function GET(req: NextRequest) {
  await connection()
  const secret = env.cronSecret()
  if (secret && !safeEqual(req.headers.get("authorization"), `Bearer ${secret}`)) return new NextResponse("forbidden", { status: 403 })
  const db = await getDb()
  const slot = await db.query(
    `insert into app_settings (key, value) values ('sweep_last', now()::text)
     on conflict (key) do update set value = excluded.value, updated_at = now()
       where app_settings.updated_at < now() - interval '4 minutes'
     returning key`,
  )
  if (!slot.length) return NextResponse.json({ ok: true, skipped: true })
  await bootstrap()
  await sweepComments(
    { db, ig: httpInstagram(env.apiVersion()), encKey: await secrets.tokenEncKey(), log: (m, x) => console.log(`[sweep] ${m}`, x ?? "") },
    (token, id) => fetchRecentComments(env.apiVersion(), token, id),
  )
  // also with nothing missed: it sends the retries already due if the wake-up chain was cut
  await runCycle({ drainMs: 20_000, origins: originCandidates(req) })
  return NextResponse.json({ ok: true })
}
