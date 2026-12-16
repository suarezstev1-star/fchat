// The engine: takes events from webhook_events and runs the automations.
//
//   comment → which trigger applies? → contact + run → private reply
//   button tap → opens the 24 h window → follows the graph
//   check_follow → is_user_follow_business → yes / no branch
//
// Each event is claimed by marking it 'done' before processing it, at most once.
// Whatever fails stays 'failed' with the error. Repeated sends are prevented by
// the database unique constraints and the run's optimistic advance.

import type { Db } from "../db"
import { decrypt } from "../crypto"
import { IgError, type IgRecipient, type InstagramClient } from "../instagram"
import { almostMatchesKeyword, matchesKeyword } from "@/lib/keywords"
import {
  type Graph,
  type SendMessageNode,
  findNode,
  nextAfterTap,
  parsePayload,
  toIgMessage,
  waitsForTap,
} from "./graph"

export type EngineDeps = {
  db: Db
  ig: InstagramClient
  encKey: string
  now?: () => Date
  log?: (msg: string, data?: unknown) => void
  /** Own cap of private replies per account. Without it, PRIVATE_REPLY_CAPS. */
  caps?: { perMinute: number; perHour: number }
  /** Short random pause before each private reply, in ms. Without it there is none, as in the tests. */
  jitter?: () => number
  /**
   * Random gap between one private reply and the next one of the same account, in ms. Runs that
   * come sooner wait in the line for their turn. Without it there is none, as in the tests.
   */
  gap?: () => number
  /** Waits between tries of the follow check, in ms. Without it, FOLLOW_RETRY_MS. */
  followRetryMs?: number[]
  /** Date.now() after which the queues stop taking new work, so the function is not cut off mid-send. */
  deadline?: number
}

const HOUR = 3600_000
const WINDOW_MS = 24 * HOUR
const PRIVATE_REPLY_MS = 7 * 24 * HOUR

type Account = { id: string; ig_user_id: string; username: string; access_token_enc: Uint8Array; status: string }
type Contact = { id: string; igsid: string; last_inbound_at: Date | null }
type Run = {
  id: string
  contact_id: string
  automation_id: string
  version_id: string
  comment_event_id: string | null
  current_node: string | null
  status: string
  attempts?: number
  error?: { capped?: boolean } | null
  /** source "dm": fired by a DM keyword, with no comment behind it. */
  vars: { loops?: Record<string, number>; source?: "dm"; dm_sent?: boolean; follow_unverified?: boolean }
}
type Trigger = {
  id: string
  automation_id: string
  post_scope: "specific" | "any" | "next"
  media_id: string | null
  media_ids: string[]
  public_replies: string[]
  keywords_include: string[]
  keywords_exclude: string[]
  match: "any" | "contains" | "exact"
  armed_at: Date | null
}

type Ctx = EngineDeps & { account: Account; token: string; graph: Graph; contact: Contact; run: Run }

const isUnique = (e: unknown) => (e as { code?: string })?.code === "23505"

/** Waits between retries of a send after an outage or a network error, in minutes. Meta's limit does not use them. */
const RETRY_DELAYS_MIN = [1, 3, 10, 20, 30, 45]
/**
 * After a tap Meta can take a moment to open the 24 h window and rejects the DM meanwhile.
 * FChat knows the person just wrote, so it tries again: 5 s, 15 s, 1, 3 and 10 minutes.
 */
const WINDOW_RETRY_MIN = [5 / 60, 15 / 60, 1, 3, 10]

/**
 * Meta usage limit. The whole account pauses that kind of send, so the queue does not burn
 * the quota as it frees up: only the first send after the pause goes to Meta, as a probe.
 * Those runs never fail for the limit; they wait until Meta lets them through or until the
 * 7 days of the private reply, or the 24 h window, are up.
 */
const RATE_LIMIT_PAUSE_MIN = 3
/** Each pause that ends with Meta still limiting doubles the next one: 3, 6, 12, 24, 48, then 60 minutes. */
const RATE_LIMIT_PAUSE_MAX_MIN = 60
/** Failures this close to the last one come from sends already on their way: they count as the same strike. */
const STRIKE_DEDUPE_MS = 30_000
/** While the probe is on its way the pause stays on, so no other worker calls Meta at the same time. */
const PROBE_LEASE_MS = 60_000
/**
 * Once Meta lets private replies through again, the held runs go out slowly for 35 minutes,
 * so the backlog does not trigger the limit again right away.
 */
export const SLOW_CAPS = { perMinute: 3, perHour: 100 }
const SLOW_MS = 35 * 60_000

type SendKind = "private_reply" | "dm"
const pauseKey = (accountId: string, kind: SendKind) => `ig_paused_until:${accountId}:${kind}`
const strikesKey = (accountId: string, kind: SendKind) => `ig_pause_strikes:${accountId}:${kind}`
const slowKey = (accountId: string) => `ig_slow_until:${accountId}`
/** When the current pause started: the first strike in a row. Only for the queue panel. */
const sinceKey = (accountId: string, kind: SendKind) => `ig_paused_since:${accountId}:${kind}`

export const pauseMinutes = (strikes: number) =>
  Math.min(RATE_LIMIT_PAUSE_MAX_MIN, RATE_LIMIT_PAUSE_MIN * 2 ** Math.max(0, strikes - 1))

/** Until when Meta's limit keeps this kind of send paused, or null if it is not paused. */
export async function pausedUntil(db: Db, accountId: string, kind: SendKind, now: Date): Promise<Date | null> {
  const [r] = await db.query<{ until: Date }>(
    `select value::timestamptz as until from app_settings where key = $1 and value::timestamptz > $2`,
    [pauseKey(accountId, kind), now],
  )
  return r ? new Date(r.until) : null
}

async function pauseSends(db: Db, accountId: string, kind: SendKind, until: Date) {
  await db.query(
    `insert into app_settings (key, value) values ($1, $2)
     on conflict (key) do update set updated_at = now(),
       value = greatest(app_settings.value::timestamptz, excluded.value::timestamptz)::text`,
    [pauseKey(accountId, kind), until.toISOString()],
  )
}

/** Remembers when this pause started; later strikes of the same pause keep the first time. */
async function markPauseStart(db: Db, accountId: string, kind: SendKind, now: Date, strikes: number) {
  await db.query(
    `insert into app_settings (key, value) values ($1, $2)
     on conflict (key) do update set updated_at = now(), value = excluded.value where $3::boolean`,
    [sinceKey(accountId, kind), now.toISOString(), strikes <= 1],
  )
}

/**
 * One more strike of Meta's limit for this kind of send; returns how many in a row. Failures
 * within 30 s of the last one, from sends already on their way, do not add up; a strike from
 * more than 6 hours ago starts the count again.
 */
async function addStrike(db: Db, accountId: string, kind: SendKind, now: Date): Promise<number> {
  const key = strikesKey(accountId, kind)
  const [r] = await db.query<{ n: number }>(
    `insert into app_settings (key, value, updated_at) values ($1, '1', $2)
     on conflict (key) do update set updated_at = excluded.updated_at,
       value = case when app_settings.updated_at < excluded.updated_at - interval '6 hours' then '1'
                    else (app_settings.value::int + 1)::text end
       where app_settings.updated_at < excluded.updated_at - make_interval(secs => $3)
     returning value::int as n`,
    [key, now, STRIKE_DEDUPE_MS / 1000],
  )
  if (r) return r.n
  const [cur] = await db.query<{ n: number }>(`select value::int as n from app_settings where key = $1`, [key])
  return cur?.n ?? 1
}

type Gate = { hold: Date } | { probe: Date | null }

/**
 * Whether this send may call Meta. While the pause lasts, no. When it ends, a single worker
 * takes the probe: it swaps the pause for a short lease, compare-and-set on the old value, so
 * the rest keep waiting until the probe says whether Meta lets sends through again.
 */
async function passGate(db: Db, accountId: string, kind: SendKind, now: Date): Promise<Gate> {
  const key = pauseKey(accountId, kind)
  const [p] = await db.query<{ value: string; until: Date }>(
    `select value, value::timestamptz as until from app_settings where key = $1`,
    [key],
  )
  if (!p) return { probe: null }
  const until = new Date(p.until)
  if (until > now) return { hold: until }
  const lease = new Date(now.getTime() + PROBE_LEASE_MS)
  const won = await db.query(
    `update app_settings set value = $3, updated_at = now() where key = $1 and value = $2 returning key`,
    [key, p.value, lease.toISOString()],
  )
  return won.length ? { probe: until } : { hold: lease }
}

/** The probe went out: the pause and its strikes are over, and a recent pause starts the slow exit. */
async function endPause(ctx: Ctx, kind: SendKind, pausedTill: Date, now: Date) {
  const acc = ctx.account.id
  await ctx.db.query(`delete from app_settings where key = any($1)`, [[pauseKey(acc, kind), strikesKey(acc, kind), sinceKey(acc, kind)]])
  const recent = now.getTime() - pausedTill.getTime() < 6 * HOUR
  if (kind === "private_reply" && recent) {
    const until = new Date(now.getTime() + SLOW_MS)
    await ctx.db.query(
      `insert into app_settings (key, value) values ($1, $2)
       on conflict (key) do update set value = excluded.value, updated_at = now()`,
      [slowKey(acc), until.toISOString()],
    )
    ctx.log?.("meta lets sends through again, slow exit", { kind, until: until.toISOString() })
  } else {
    ctx.log?.("meta lets sends through again", { kind })
  }
}

/**
 * Own cap of private replies per account, 200 per hour, spread evenly over the hour: well
 * under Meta's documented 750, though Meta has throttled a real account at about 130 per hour.
 * While there is room each one goes out right away; past it, the runs line up and go out one
 * by one, in comment order, as slots free up.
 */
export const PRIVATE_REPLY_CAPS = { perMinute: 40, perHour: 200 }
const tailKey = (accountId: string) => `ig_cap_next:${accountId}`

/** The app_settings keys that hold an account's send state, for the queue panel to read. */
export const sendStateKeys = (accountId: string) => ({
  pausedPrivate: pauseKey(accountId, "private_reply"),
  pausedDm: pauseKey(accountId, "dm"),
  strikesPrivate: strikesKey(accountId, "private_reply"),
  strikesDm: strikesKey(accountId, "dm"),
  sincePrivate: sinceKey(accountId, "private_reply"),
  sinceDm: sinceKey(accountId, "dm"),
  slow: slowKey(accountId),
  tail: tailKey(accountId),
})
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

/**
 * Takes a slot for a private reply. Returns null if it can go out now, or the moment its turn
 * comes. A run that already waited in the line keeps its place; a new one goes behind the line.
 */
/** The caps in force for an account right now: the normal ones, or the slow ones after a Meta pause. */
async function capsNow(db: Db, accountId: string, caps: { perMinute: number; perHour: number }, now: Date) {
  const [slow] = await db.query(`select 1 from app_settings where key = $1 and value::timestamptz > $2`, [slowKey(accountId), now])
  return {
    perMinute: slow ? Math.min(caps.perMinute, SLOW_CAPS.perMinute) : caps.perMinute,
    perHour: slow ? Math.min(caps.perHour, SLOW_CAPS.perHour) : caps.perHour,
  }
}

/**
 * Time between two turns of the line: the hourly cap spread evenly over the hour, never less
 * than the per-minute cap allows. `r` from 0 to 1 varies it between 0.85 and 1.25 of that, so
 * the pace is irregular but stays under the cap on average. A burst goes out steadily instead
 * of using up the hour in a few minutes and then waiting.
 */
function lineStep(perMinute: number, perHour: number, r: number) {
  return Math.max((60_000 / perMinute) * 1.1, (HOUR / perHour) * (0.85 + r * 0.4))
}

/** A stable number from 0 to 1 for a run, so repacking the line gives each one the same spacing every time. */
const stableRandom = (id: string) => parseInt(id.replace(/-/g, "").slice(-6), 16) / 0xffffff || 0

async function takeSlot(ctx: Ctx, now: Date): Promise<Date | null> {
  const { db } = ctx
  const acc = ctx.account.id
  const { perMinute, perHour } = await capsNow(db, acc, ctx.caps ?? PRIVATE_REPLY_CAPS, now)
  const gap = Math.max(0, ctx.gap?.() ?? 0)
  const step = Math.max(lineStep(perMinute, perHour, Math.random()), gap)
  if (!ctx.run.error?.capped) {
    if (gap > 0) {
      // one atomic step: the turn is the last one handed out plus this gap, or now if that
      // already passed. Two workers at once get different turns.
      const turn = await enqueue(db, acc, now, step)
      if (turn.getTime() > now.getTime()) return turn
    } else {
      const [line] = await db.query(`select 1 from app_settings where key = $1 and value::timestamptz > $2`, [tailKey(acc), now])
      if (line) return enqueue(db, acc, now, step)
    }
  }
  // the slot is taken first and counted after: two workers at once never go over the cap
  const [slot] = await db.query<{ id: string }>(
    `insert into send_log (ig_account_id, kind, at) values ($1, 'private_reply', $2) returning id`,
    [acc, now],
  )
  const [c] = await db.query<{ minute: number; hour: number; first_minute: Date | null; first_hour: Date | null }>(
    `select count(*) filter (where at > $2::timestamptz - interval '1 minute')::int as minute,
            count(*)::int as hour,
            min(at) filter (where at > $2::timestamptz - interval '1 minute') as first_minute,
            min(at) as first_hour
     from send_log where ig_account_id = $1 and kind = 'private_reply' and at > $2::timestamptz - interval '1 hour'`,
    [acc, now],
  )
  if (c.minute <= perMinute && c.hour <= perHour) return null
  await db.query(`delete from send_log where id = $1`, [slot.id])
  const freeAt =
    c.hour > perHour ? new Date(c.first_hour!).getTime() + HOUR : new Date(c.first_minute ?? now).getTime() + 60_000
  const at = new Date(Math.max(freeAt, now.getTime() + 1000))
  // a run that already waited in the line keeps its place at the front until a slot frees up;
  // repackLines then moves the rest behind it. Only a new one goes behind the line.
  if (ctx.run.error?.capped) return at
  return enqueue(db, acc, at, step)
}

/**
 * Spreads every account's line evenly again, at the pace of the caps in force: comment order,
 * the prioritized post first, one turn after another. Turns handed out during the slow exit
 * after a Meta pause, or under a lower cap, are spaced too far apart and would keep going
 * out slowly for hours; this brings them forward. It never starts before the caps allow,
 * given what went out in the last minute and hour. Returns how many turns moved.
 */
export async function repackLines(deps: EngineDeps): Promise<number> {
  const { db } = deps
  const now = (deps.now ?? (() => new Date()))()
  const accounts = await db.query<{ id: string }>(
    `select distinct a.ig_account_id as id from flow_runs r join automations a on a.id = r.automation_id
     where r.status = 'waiting' and r.waiting_for = 'time' and r.error->>'capped' = 'true'`,
  )
  let moved = 0
  for (const { id } of accounts) moved += await repackLine(db, id, deps.caps ?? PRIVATE_REPLY_CAPS, now)
  return moved
}

async function repackLine(db: Db, accountId: string, caps: { perMinute: number; perHour: number }, now: Date): Promise<number> {
  const { perMinute, perHour } = await capsNow(db, accountId, caps, now)
  return db.tx(async (q) => {
    const line = await q.query<{ id: string; resume_at: Date }>(
      `select r.id, r.resume_at from flow_runs r join automations a on a.id = r.automation_id
       where a.ig_account_id = $1 and r.status = 'waiting' and r.waiting_for = 'time'
         and r.resume_at is not null and r.error->>'capped' = 'true'
       order by r.priority_at desc nulls last, r.started_at
       for update of r skip locked`,
      [accountId],
    )
    if (!line.length) return 0
    const sent = (
      await q.query<{ at: Date }>(
        `select at from send_log where ig_account_id = $1 and kind = 'private_reply'
           and at > $2::timestamptz - interval '1 hour' order by at`,
        [accountId, now],
      )
    ).map((r) => new Date(r.at).getTime())
    const minute = sent.filter((t) => t > now.getTime() - 60_000)
    let t = now.getTime()
    if (sent.length) t = Math.max(t, sent[sent.length - 1] + lineStep(perMinute, perHour, stableRandom(line[0].id)))
    if (sent.length >= perHour) t = Math.max(t, sent[sent.length - perHour] + HOUR)
    if (minute.length >= perMinute) t = Math.max(t, minute[minute.length - perMinute] + 60_000)
    const moved: { id: string; at: Date }[] = []
    for (let i = 0; i < line.length; i++) {
      if (i > 0) t += lineStep(perMinute, perHour, stableRandom(line[i].id))
      if (Math.abs(new Date(line[i].resume_at).getTime() - t) > 1000) moved.push({ id: line[i].id, at: new Date(t) })
    }
    if (moved.length) {
      await q.query(
        `update flow_runs r set resume_at = v.at
         from unnest($1::uuid[], $2::timestamptz[]) as v(id, at) where r.id = v.id`,
        [moved.map((m) => m.id), moved.map((m) => m.at)],
      )
    }
    // new comments go behind the last turn
    await q.query(
      `insert into app_settings (key, value) values ($1, $2)
       on conflict (key) do update set value = excluded.value, updated_at = now()`,
      [tailKey(accountId), new Date(t).toISOString()],
    )
    return moved.length
  })
}

/** Next turn of the line: never before freeAt and one step after the last one handed out. */
async function enqueue(db: Db, accountId: string, freeAt: Date, stepMs: number): Promise<Date> {
  const [r] = await db.query<{ at: Date }>(
    `insert into app_settings (key, value) values ($1, $2)
     on conflict (key) do update set updated_at = now(),
       value = greatest(app_settings.value::timestamptz + make_interval(secs => $3), excluded.value::timestamptz)::text
     returning value::timestamptz as at`,
    [tailKey(accountId), freeAt.toISOString(), stepMs / 1000],
  )
  return new Date(r.at)
}

/** Errors that fix themselves by waiting: Meta usage limits, 5xx errors, network or timeout. */
function isTransient(e: unknown): boolean {
  if (!(e instanceof IgError)) return true
  if (e.status >= 500) return true
  return e.code !== undefined && [1, 2, 4, 17, 32, 341, 613].includes(e.code)
}

// ─── cola ────────────────────────────────────────────────────────────────

export async function processPending(deps: EngineDeps, limit = 25): Promise<number> {
  let n = 0
  for (; n < limit; n++) {
    if (deps.deadline && Date.now() >= deps.deadline) break
    const [ev] = await deps.db.query<{ id: string; field: string; ig_user_id: string; payload: unknown }>(
      `update webhook_events set status = 'done', processed_at = now()
       where id = (select id from webhook_events where status = 'pending'
                   order by received_at limit 1 for update skip locked)
       returning id, field, ig_user_id, payload`,
    )
    if (!ev) break
    deps.log?.("event", { field: ev.field, id: ev.id })
    try {
      await processEvent(deps, ev)
    } catch (e) {
      deps.log?.("event failed", { id: ev.id, error: String(e) })
      await deps.db.query(`update webhook_events set status = 'failed', error = $2 where id = $1`, [ev.id, String(e)])
    }
  }
  return n
}

async function processEvent(deps: EngineDeps, ev: { id: string; field: string; ig_user_id: string; payload: unknown }) {
  const [account] = await deps.db.query<Account>(
    `select id, ig_user_id, username, access_token_enc, status from ig_accounts where ig_user_id = $1`,
    [ev.ig_user_id],
  )
  if (!account || account.status !== "ok") {
    await deps.db.query(`update webhook_events set status = 'ignored', error = 'unknown or inactive account' where id = $1`, [ev.id])
    return
  }
  const token = decrypt(account.access_token_enc, deps.encKey)
  if (ev.field === "comments") return onComment(deps, account, token, ev.payload as CommentValue)
  const m = ev.payload as MessagingEvent
  if (m.postback) return onTap(deps, account, token, m.sender.id, m.postback.payload, m.postback.title)
  if (m.message?.quick_reply) return onTap(deps, account, token, m.sender.id, m.message.quick_reply.payload, m.message.text)
  if (m.message) return onInboundText(deps, account, token, m)
}

// ─── comentarios ─────────────────────────────────────────────────────────

type CommentValue = {
  id: string
  text?: string
  from?: { id?: string; username?: string }
  media?: { id?: string }
  parent_id?: string
}

async function onComment(deps: EngineDeps, account: Account, token: string, c: CommentValue) {
  const { db } = deps
  const igsid = c.from?.id
  const mediaId = c.media?.id
  if (!igsid || !mediaId) return
  if (igsid === account.ig_user_id) return // our own comments and public replies

  const [ce] = await db.query<{ id: string }>(
    `insert into comment_events (ig_account_id, comment_id, media_id, igsid, username, text, commented_at)
     values ($1, $2, $3, $4, $5, $6, now())
     on conflict (ig_account_id, comment_id) do nothing returning id`,
    [account.id, c.id, mediaId, igsid, c.from?.username ?? null, c.text ?? ""],
  )
  if (!ce) return // already seen

  const trigger = await matchTrigger(deps, account, token, mediaId, c.text ?? "")
  if (!trigger) {
    await db.query(`update comment_events set status = 'ignored' where id = $1`, [ce.id])
    return
  }

  const [auto] = await db.query<{ live_version_id: string; graph: Graph }>(
    `select a.live_version_id, v.graph from automations a
     join automation_versions v on v.id = a.live_version_id
     where a.id = $1 and a.status = 'live'`,
    [trigger.automation_id],
  )
  if (!auto) {
    await db.query(`update comment_events set status = 'ignored' where id = $1`, [ce.id])
    return
  }

  const contact = await upsertContact(db, account.id, igsid, c.from?.username)
  try {
    await db.query(`update comment_events set status = 'matched', trigger_id = $2, contact_id = $3 where id = $1`, [
      ce.id,
      trigger.id,
      contact.id,
    ])
  } catch (e) {
    if (!isUnique(e)) throw e
    // we already replied to this person on this post with this trigger
    await db.query(
      `update comment_events set status = 'ignored', contact_id = $2, error = '{"reason":"already answered on this post"}' where id = $1`,
      [ce.id, contact.id],
    )
    return
  }

  // if they had a live run of this automation, it is cancelled and a new one starts
  await db.query(
    `update flow_runs set status = 'cancelled', finished_at = now()
     where contact_id = $1 and automation_id = $2 and status in ('running','waiting')`,
    [contact.id, trigger.automation_id],
  )
  const [run] = await db.query<Run>(
    `insert into flow_runs (contact_id, automation_id, version_id, comment_event_id)
     values ($1, $2, $3, $4) returning *`,
    [contact.id, trigger.automation_id, auto.live_version_id, ce.id],
  )
  await event(db, run, "triggered")
  await advance({ ...deps, account, token, graph: auto.graph, contact, run }, auto.graph.start, null)
  await publicReply(deps, token, ce.id, c.id, trigger, run)
}

/** A random reply under the comment, only if the DM went out. If it fails, nothing stops. */
async function publicReply(deps: EngineDeps, token: string, ceId: string, commentId: string, trigger: Trigger, run: Run) {
  if (!trigger.public_replies.length) return
  const [ce] = await deps.db.query<{ status: string }>(`select status from comment_events where id = $1`, [ceId])
  if (ce?.status !== "replied") return
  const text = trigger.public_replies[Math.floor(Math.random() * trigger.public_replies.length)]
  try {
    const r = await deps.ig.replyToComment(token, commentId, text)
    await deps.db.query(`update comment_events set public_reply_id = $2 where id = $1`, [ceId, r.id])
    await event(deps.db, run, "public_replied")
  } catch (e) {
    deps.log?.("public reply failed", { comment: commentId, error: String(e) })
  }
}

/**
 * Priority between triggers that would all fire on the same comment, lowest first:
 * 1. scope: a trigger tied to posts, "specific" or "next", beats one for any post;
 * 2. keywords: a trigger with keywords beats one that takes any comment;
 * 3. age: the oldest trigger wins.
 * Only one trigger runs per comment, so the person never gets two DMs.
 */
export function triggerRank(t: Pick<Trigger, "post_scope" | "match" | "keywords_include">): number {
  const scope = t.post_scope === "any" ? 1 : 0
  const words = t.match === "any" || t.keywords_include.length === 0 ? 1 : 0
  return scope * 2 + words
}

/** Whether a comment's text fires the trigger: the same comparison for firing and for priority. */
export function textMatches(t: Pick<Trigger, "match" | "keywords_include" | "keywords_exclude">, text: string): boolean {
  if (t.keywords_exclude.some((k) => matchesKeyword(text, k))) return false
  if (t.match === "any" || t.keywords_include.length === 0) return true
  return t.keywords_include.some((k) => matchesKeyword(text, k))
}

/**
 * The same with a typo in the word, as "sierre" for "cierre". Only tried when no automation
 * matches the text as written, so it never takes a comment from the right one.
 */
export function textAlmostMatches(t: Pick<Trigger, "match" | "keywords_include" | "keywords_exclude">, text: string): boolean {
  if (t.match === "any" || t.keywords_exclude.some((k) => matchesKeyword(text, k))) return false
  return t.keywords_include.some((k) => almostMatchesKeyword(text, k))
}

async function matchTrigger(deps: EngineDeps, account: Account, token: string, mediaId: string, text: string) {
  // paused, stopped or unpublished automations are left out here, so they never block another one
  const triggers = await deps.db.query<Trigger>(
    `select t.* from triggers t join automations a on a.id = t.automation_id
     where t.ig_account_id = $1 and t.type = 'comment' and t.is_active and a.status = 'live'
       and a.live_version_id is not null
     order by t.created_at, t.id`,
    [account.id],
  )
  // sort is stable: within the same rank the query order, oldest first, is kept
  const byRank = (list: Trigger[]) => list.sort((a, b) => triggerRank(a) - triggerRank(b))
  const ordered = [...byRank(triggers.filter((t) => textMatches(t, text))), ...byRank(triggers.filter((t) => !textMatches(t, text) && textAlmostMatches(t, text)))]
  for (const t of ordered) {
    if (t.post_scope === "specific" && !t.media_ids.includes(mediaId)) continue
    if (t.post_scope === "next") {
      if (t.media_id && t.media_id !== mediaId) continue
      if (!t.media_id) {
        // Instagram does not notify new posts: the first comment on a new post assigns it
        const media = await deps.ig.getMedia(token, mediaId).catch(() => null)
        if (!media || !t.armed_at || new Date(media.timestamp) <= t.armed_at) continue
        await deps.db.query(`update triggers set media_id = $2 where id = $1 and media_id is null`, [t.id, mediaId])
      }
    }
    return t
  }
  return null
}

// ─── button taps and messages ──────────────────────────────────────────────

type MessagingEvent = {
  sender: { id: string }
  timestamp?: number
  postback?: { payload?: string; title?: string; mid?: string }
  message?: { mid?: string; text?: string; quick_reply?: { payload?: string } }
}

async function onTap(
  deps: EngineDeps,
  account: Account,
  token: string,
  sender: string,
  payload: string | undefined,
  title: string | undefined,
) {
  const { db } = deps
  const contact = await upsertContact(db, account.id, sender, undefined, { inbound: true })
  await db.query(`insert into messages (contact_id, direction, kind, body) values ($1, 'in', 'postback', $2)`, [
    contact.id,
    JSON.stringify({ payload, title }),
  ])
  const p = parsePayload(payload)
  if (!p) return
  const [run] = await db.query<Run>(`select * from flow_runs where id = $1 and contact_id = $2`, [p.runId, contact.id])
  // the link was rejected for the window: this new tap opens it, so the send goes out again now
  if (run) {
    const [again] = await db.query(
      `update flow_runs set status = 'waiting', waiting_for = 'time', resume_at = $2, attempts = 0, finished_at = null
       where id = $1 and (status = 'failed' or (status = 'waiting' and waiting_for = 'time'))
         and error->>'message' ilike '%outside of allowed window%' returning id`,
      [run.id, (deps.now ?? (() => new Date()))()],
    )
    if (again) return
  }
  if (!run || run.status !== "waiting") return // not this person's, or it already moved on, as in a repeated tap
  const [v] = await db.query<{ graph: Graph }>(`select graph from automation_versions where id = $1`, [run.version_id])
  const node = findNode(v.graph, run.current_node)
  if (!node || node.type !== "send_message") return
  const tap = nextAfterTap(node, p.buttonId)
  if (!tap.found) return
  const [claimed] = await db.query<Run>(
    `update flow_runs set status = 'running', waiting_for = null where id = $1 and status = 'waiting' returning *`,
    [run.id],
  )
  if (!claimed) return
  if (node.private_reply) await event(db, claimed, "opened")
  const ctx: Ctx = { ...deps, account, token, graph: v.graph, contact, run: claimed }
  if (tap.next) await advance(ctx, tap.next, claimed.current_node)
  else await finish(db, claimed.id, "done")
}

/**
 * Per person and automation, a DM keyword starts a run at most once every 10 minutes and 5 times
 * a day. It stops loops with another bot and people who repeat the word, so FChat never floods a chat.
 */
const DM_COOLDOWN_MIN = 10
const DM_MAX_PER_DAY = 5

async function onInboundText(deps: EngineDeps, account: Account, token: string, m: MessagingEvent) {
  const { db } = deps
  const contact = await upsertContact(db, account.id, m.sender.id, undefined, { inbound: true })
  const [saved] = await db.query(
    `insert into messages (contact_id, direction, mid, kind, body) values ($1, 'in', $2, 'text', $3) on conflict do nothing returning id`,
    [contact.id, m.message?.mid ?? null, JSON.stringify({ text: m.message?.text ?? "" })],
  )
  if (!saved) return // the same message again
  const text = m.message?.text?.trim()
  if (!text) return
  const trigger = await matchDmTrigger(db, account, text)
  if (!trigger) return

  const [auto] = await db.query<{ live_version_id: string; graph: Graph }>(
    `select a.live_version_id, v.graph from automations a
     join automation_versions v on v.id = a.live_version_id
     where a.id = $1 and a.status = 'live'`,
    [trigger.automation_id],
  )
  const start = auto?.graph.dm_start
  if (!auto || !start || !findNode(auto.graph, start)) return

  const [recent] = await db.query<{ last: number; day: number }>(
    `select count(*) filter (where started_at > now() - make_interval(mins => $3))::int as last, count(*)::int as day
     from flow_runs where contact_id = $1 and automation_id = $2 and vars->>'source' = 'dm'
       and started_at > now() - interval '1 day'`,
    [contact.id, trigger.automation_id, DM_COOLDOWN_MIN],
  )
  if (recent.last > 0 || recent.day >= DM_MAX_PER_DAY) {
    deps.log?.("dm keyword ignored, too soon", { contact: contact.id, automation: trigger.automation_id })
    return
  }

  // read before the cancel below, which would end some of these runs
  const pending = await pendingComments(db, account, contact, trigger)

  // a live run of this automation, as one waiting for the tap of a comment, gives way to this one
  await db.query(
    `update flow_runs set status = 'cancelled', finished_at = now()
     where contact_id = $1 and automation_id = $2 and status in ('running','waiting')`,
    [contact.id, trigger.automation_id],
  )
  let run: Run
  try {
    ;[run] = await db.query<Run>(
      `insert into flow_runs (contact_id, automation_id, version_id, vars) values ($1, $2, $3, '{"source":"dm"}') returning *`,
      [contact.id, trigger.automation_id, auto.live_version_id],
    )
  } catch (e) {
    if (isUnique(e)) return // another worker started it at the same time
    throw e
  }
  const handed = await handOverComments(db, run, pending)
  await event(db, run, "triggered")
  await advance({ ...deps, account, token, graph: auto.graph, contact, run }, start, null)
  if (handed.length) await replyHandedComments(deps, token, run.id, contact, handed)
}

type PendingComment = {
  id: string
  comment_id: string
  text: string
  run_id: string
  automation_id: string
  replies: string[] | null
  saved: unknown
}

/**
 * Comments of this person with the same word that still wait for their first message, as one
 * held by Meta's limit: the queue. The DM keyword already gives them what they asked for.
 */
async function pendingComments(db: Db, account: Account, contact: Contact, trigger: Trigger): Promise<PendingComment[]> {
  const rows = await db.query<PendingComment>(
    `select ce.id, ce.comment_id, ce.text, r.id as run_id, r.automation_id, t.public_replies as replies,
            a.wizard->'publicReplies'->'texts' as saved
     from comment_events ce
     join flow_runs r on r.comment_event_id = ce.id and r.status in ('running','waiting')
     left join triggers t on t.id = ce.trigger_id
     left join automations a on a.id = r.automation_id
     where ce.ig_account_id = $1 and ce.contact_id = $2 and ce.status = 'matched'`,
    [account.id, contact.id],
  )
  return rows.filter((c) => textMatches(trigger, c.text) || textAlmostMatches(trigger, c.text))
}

/**
 * Those comments leave the queue: their runs end, so no private reply goes out later, and the
 * comment turns "replied", which keeps its slot in one_reply_per_person_per_post. Returns the
 * ones this call took, so a private reply that went out at the same moment is left alone.
 */
async function handOverComments(db: Db, run: Run, pending: PendingComment[]): Promise<PendingComment[]> {
  if (!pending.length) return []
  await db.query(
    `update flow_runs set status = 'cancelled', finished_at = now(), error = $2
     where id = any($1::uuid[]) and status in ('running','waiting')`,
    [pending.map((c) => c.run_id), JSON.stringify({ via_dm: run.id })],
  )
  const taken = await db.query<{ id: string }>(
    `update comment_events set status = 'replied', error = $2, updated_at = now()
     where id = any($1::uuid[]) and status = 'matched' returning id`,
    [pending.map((c) => c.id), JSON.stringify({ via_dm: run.id })],
  )
  const ids = new Set(taken.map((t) => t.id))
  return pending.filter((c) => ids.has(c.id))
}

/**
 * A reply under each handed-over comment, only once the DM went out. It uses the automation's
 * public replies and, when they are off, the texts saved in its wizard, so the comment does not
 * look ignored. If it fails, nothing stops.
 */
async function replyHandedComments(deps: EngineDeps, token: string, runId: string, contact: Contact, handed: PendingComment[]) {
  const [r] = await deps.db.query<{ sent: boolean }>(`select coalesce((vars->>'dm_sent')::boolean, false) sent from flow_runs where id = $1`, [runId])
  if (!r?.sent) {
    deps.log?.("public reply after dm skipped, dm not sent yet", { run: runId })
    return
  }
  for (const c of handed) {
    const texts = (c.replies?.length ? c.replies : Array.isArray(c.saved) ? c.saved : [])
      .filter((x): x is string => typeof x === "string")
      .map((x) => x.trim())
      .filter(Boolean)
    if (!texts.length) continue
    const text = texts[Math.floor(Math.random() * texts.length)]
    try {
      const res = await deps.ig.replyToComment(token, c.comment_id, text)
      await deps.db.query(`update comment_events set public_reply_id = $2 where id = $1`, [c.id, res.id])
      await event(deps.db, { id: c.run_id, automation_id: c.automation_id, contact_id: contact.id } as Run, "public_replied")
    } catch (e) {
      deps.log?.("public reply failed", { comment: c.comment_id, error: String(e) })
    }
  }
}

/** The DM keyword trigger of a live automation that this text fires; the oldest wins. */
async function matchDmTrigger(db: Db, account: Account, text: string): Promise<Trigger | null> {
  const triggers = await db.query<Trigger>(
    `select t.* from triggers t join automations a on a.id = t.automation_id
     where t.ig_account_id = $1 and t.type = 'dm_keyword' and t.is_active and a.status = 'live'
       and a.live_version_id is not null
     order by t.created_at, t.id`,
    [account.id],
  )
  // never without words: an empty list would answer every DM
  const withWords = triggers.filter((t) => t.keywords_include.length > 0)
  return withWords.find((t) => textMatches(t, text)) ?? withWords.find((t) => textAlmostMatches(t, text)) ?? null
}

// ─── graph execution ─────────────────────────────────────────────────────

async function advance(ctx: Ctx, startId: string, expectedNode: string | null) {
  const { db } = ctx
  let id: string | undefined = startId
  let expected = expectedNode
  for (let guard = 0; id && guard < 25; guard++) {
    const node = findNode(ctx.graph, id)
    if (!node) return fail(ctx, `nodo inexistente: ${id}`)

    // optimistic advance: if another process already moved the run, this one stops
    const [moved] = await db.query<Run>(
      `update flow_runs set current_node = $2 where id = $1 and status = 'running'
       and current_node is not distinct from $3 returning *`,
      [ctx.run.id, node.id, expected],
    )
    if (!moved) return
    ctx.run = moved
    expected = node.id

    if (node.type === "check_follow") {
      const follows = await checkFollow(ctx)
      if (follows) await event(db, ctx.run, "followed")
      if (follows === null) {
        // Meta could not say: the person gets what they asked for, and the run keeps a mark of it
        const vars = { ...ctx.run.vars, follow_unverified: true }
        await db.query(`update flow_runs set vars = $2 where id = $1`, [ctx.run.id, JSON.stringify(vars)])
        ctx.run.vars = vars
      }
      id = follows === false ? node.no : node.yes
      continue
    }

    // send_message. Without max_loops the node repeats with no limit: "until they follow".
    const loops = ctx.run.vars.loops?.[node.id] ?? 0
    if (node.max_loops && loops >= node.max_loops) {
      id = node.on_max
      continue
    }
    const sent = await send(ctx, node)
    if (!sent) return
    // counted after sending: a send that failed and is retried does not use up an ask
    if (node.max_loops) {
      const vars = { ...ctx.run.vars, loops: { ...ctx.run.vars.loops, [node.id]: loops + 1 } }
      await db.query(`update flow_runs set vars = $2 where id = $1`, [ctx.run.id, JSON.stringify(vars)])
      ctx.run.vars = vars
    }
    if (waitsForTap(node)) {
      await db.query(`update flow_runs set status = 'waiting', waiting_for = 'button' where id = $1`, [ctx.run.id])
      return
    }
    id = node.next
  }
  await finish(db, ctx.run.id, "done")
}

async function send(ctx: Ctx, node: SendMessageNode): Promise<boolean> {
  const { db, ig } = ctx
  const now = (ctx.now ?? (() => new Date()))()
  let recipient: IgRecipient
  let comment: { comment_id: string; created_at: Date; public_reply_id: string | null } | undefined
  if (node.private_reply) {
    const [ce] = await db.query<{ comment_id: string; created_at: Date; public_reply_id: string | null }>(
      `select comment_id, created_at, public_reply_id from comment_events where id = $1`,
      [ctx.run.comment_event_id],
    )
    if (!ce) return fail(ctx, "private reply without a comment")
    if (now.getTime() - ce.created_at.getTime() > PRIVATE_REPLY_MS) return expire(ctx, "more than 7 days have passed since the comment")
    recipient = { comment_id: ce.comment_id }
    comment = ce
  } else {
    const [c] = await db.query<Contact>(`select id, igsid, last_inbound_at from contacts where id = $1`, [ctx.contact.id])
    if (!c.last_inbound_at || now.getTime() - c.last_inbound_at.getTime() > WINDOW_MS) {
      return expire(ctx, "the 24 h window is closed")
    }
    recipient = { id: c.igsid }
  }

  const message = toIgMessage(node, ctx.run.id, ctx.account.username)
  const kind: SendKind = node.private_reply ? "private_reply" : "dm"
  const gate = await passGate(db, ctx.account.id, kind, now)
  if ("hold" in gate) return hold(ctx, node, gate.hold, { message: "Meta limit: waiting for the pause to end", paused: true })
  const probe = gate.probe
  // checked here, after the pause and before the line: a skipped comment never takes a turn
  if (comment && (await alreadyAnswered(ctx, comment, now))) {
    if (probe) await giveBackProbe(db, ctx.account.id, kind, probe, now)
    return skipAnswered(ctx)
  }
  if (probe) {
    // the probe skips the line, it is a single send, but it still counts for the cap
    if (node.private_reply) await db.query(`insert into send_log (ig_account_id, kind, at) values ($1, 'private_reply', $2)`, [ctx.account.id, now])
    ctx.log?.("meta limit: probe", { kind, run: ctx.run.id })
  } else if (node.private_reply) {
    const turn = await takeSlot(ctx, now)
    if (turn) return hold(ctx, node, turn, { message: "own send cap: waiting for its turn", capped: true })
    const wait = ctx.jitter?.() ?? 0
    if (wait > 0) await sleep(wait)
  }
  try {
    const res = await ig.sendMessage(ctx.token, ctx.account.ig_user_id, recipient, message)
    await db.query(
      `insert into messages (contact_id, direction, mid, kind, body, sent_by, run_id)
       values ($1, 'out', $2, $3, $4, 'bot', $5) on conflict do nothing`,
      [ctx.contact.id, res.message_id ?? null, node.private_reply ? "private_reply" : "template", JSON.stringify(message), ctx.run.id],
    )
    await db.query(`update contacts set last_message_at = now() where id = $1`, [ctx.contact.id])
    if (node.private_reply) {
      await db.query(`update comment_events set status = 'replied', private_reply_mid = $2 where id = $1`, [
        ctx.run.comment_event_id,
        res.message_id ?? null,
      ])
    }
    if (ctx.run.attempts || ctx.run.error) {
      await db.query(`update flow_runs set attempts = 0, error = null where id = $1`, [ctx.run.id])
      ctx.run.attempts = 0
      ctx.run.error = null
    }
    if (probe) await endPause(ctx, kind, probe, now)
    // a DM run skips the opening: its first send counts as the DM sent, so the funnel adds up
    if (ctx.run.vars.source === "dm" && !ctx.run.vars.dm_sent) {
      const vars = { ...ctx.run.vars, dm_sent: true }
      await db.query(`update flow_runs set vars = $2 where id = $1`, [ctx.run.id, JSON.stringify(vars)])
      ctx.run.vars = vars
      await event(db, ctx.run, "dm_sent")
    }
    if (node.step) await event(db, ctx.run, node.step)
    ctx.log?.("sent", { node: node.id, to: node.private_reply ? "comentario" : "dm", mid: res.message_id })
    return true
  } catch (e) {
    const err = e instanceof IgError ? { message: e.message, code: e.code, status: e.status } : { message: String(e) }
    // Meta limit: everything of this kind pauses and this run waits without using up a retry
    if (e instanceof IgError && e.rateLimited) {
      const strikes = await addStrike(db, ctx.account.id, kind, now)
      const minutes = Math.max(e.retryAfterMin ?? 0, pauseMinutes(strikes))
      const until = new Date(now.getTime() + minutes * 60_000)
      await pauseSends(db, ctx.account.id, kind, until)
      await markPauseStart(db, ctx.account.id, kind, now, strikes)
      ctx.log?.("meta limit, sends paused", { kind, strikes, minutes, until: until.toISOString(), error: err.message })
      return hold(ctx, node, until, err)
    }
    // a brief outage or network: retried later instead of losing the person
    const attempts = ctx.run.attempts ?? 0
    // a DM only gets here with the window open on our side, so a closed one on Meta's is a delay
    const delays = !node.private_reply && e instanceof IgError && e.outsideWindow ? WINDOW_RETRY_MIN : isTransient(e) ? RETRY_DELAYS_MIN : []
    if (attempts < delays.length) {
      const resumeAt = new Date(now.getTime() + delays[attempts] * 60_000)
      await db.query(
        `update flow_runs set status = 'waiting', waiting_for = 'time', resume_at = $2, attempts = attempts + 1,
         error = $3 where id = $1`,
        [ctx.run.id, resumeAt, JSON.stringify({ ...err, retry: attempts + 1 })],
      )
      ctx.log?.("send postponed", { run: ctx.run.id, node: node.id, retry: attempts + 1, at: resumeAt.toISOString(), error: err.message })
      return false
    }
    await db.query(
      `insert into messages (contact_id, direction, kind, body, sent_by, run_id, error) values ($1, 'out', $2, $3, 'bot', $4, $5)`,
      [ctx.contact.id, node.private_reply ? "private_reply" : "template", JSON.stringify(message), ctx.run.id, JSON.stringify(err)],
    )
    if (node.private_reply) {
      await db.query(`update comment_events set status = 'failed', error = $2 where id = $1`, [ctx.run.comment_event_id, JSON.stringify(err)])
    }
    if (e instanceof IgError && e.tokenInvalid) {
      await db.query(`update ig_accounts set status = 'expired' where id = $1`, [ctx.account.id])
    }
    await event(db, ctx.run, "failed")
    return fail(ctx, err.message)
  }
}

/**
 * Whether the account already answered this comment, for automations with "skip comments
 * already answered" on: a reply under the comment from the account, other than FChat's own
 * public reply, or a message sent by hand from the inbox after the comment. Read live, so
 * runs already in line obey the switch too. If Instagram cannot be asked, it sends as usual.
 */
async function alreadyAnswered(ctx: Ctx, ce: { comment_id: string; created_at: Date; public_reply_id: string | null }, now: Date) {
  const [a] = await ctx.db.query<{ skip_replied: boolean }>(`select skip_replied from automations where id = $1`, [ctx.run.automation_id])
  if (!a?.skip_replied) return false
  const [human] = await ctx.db.query(
    `select 1 from messages where contact_id = $1 and direction = 'out' and sent_by = 'human' and kind <> 'note' and error is null
       and created_at >= $2 and created_at <= $3 limit 1`,
    [ctx.contact.id, ce.created_at, now],
  )
  if (human) return true
  try {
    const replies = await ctx.ig.getCommentReplies(ctx.token, ce.comment_id)
    const own = ctx.account.username.toLowerCase()
    return replies.some(
      (r) =>
        r.id !== ce.public_reply_id &&
        (r.from?.id === ctx.account.ig_user_id || (r.from?.username ?? r.username ?? "").toLowerCase() === own),
    )
  } catch (e) {
    ctx.log?.("could not check the comment's replies, sending", { run: ctx.run.id, error: String(e) })
    return false
  }
}

async function skipAnswered(ctx: Ctx): Promise<false> {
  const why = "the comment was already answered"
  await ctx.db.query(`update comment_events set status = 'ignored', error = $2, updated_at = now() where id = $1`, [
    ctx.run.comment_event_id,
    JSON.stringify({ message: why, skipped: true }),
  ])
  await finish(ctx.db, ctx.run.id, "cancelled", why)
  ctx.log?.("skipped, comment already answered", { run: ctx.run.id })
  return false
}

/**
 * A probe that did not go out to Meta gives the pause back as it was, so the next run in line
 * can probe right away instead of waiting for the lease. It never shortens a newer pause.
 */
async function giveBackProbe(db: Db, accountId: string, kind: SendKind, pausedTill: Date, now: Date) {
  await db.query(`update app_settings set value = $2, updated_at = now() where key = $1 and value::timestamptz <= $3`, [
    pauseKey(accountId, kind),
    pausedTill.toISOString(),
    new Date(now.getTime() + PROBE_LEASE_MS),
  ])
}

/**
 * The run waits at this node until Meta's pause ends or its turn in the line comes; it does not
 * count as a retry. The error says why, and it is what the wake-up chain looks for.
 */
async function hold(ctx: Ctx, node: SendMessageNode, until: Date, err: object): Promise<false> {
  await ctx.db.query(
    `update flow_runs set status = 'waiting', waiting_for = 'time', resume_at = $2, error = $3 where id = $1`,
    [ctx.run.id, until, JSON.stringify({ ...err, held: true })],
  )
  ctx.log?.("send held", { run: ctx.run.id, node: node.id, until: until.toISOString(), why: (err as { capped?: boolean }).capped ? "cap" : "meta" })
  return false
}

/** Waits before the second and third try of the follow check. */
const FOLLOW_RETRY_MS = [700, 2000]

/**
 * true or false only when Meta answers. null when it cannot be checked after three tries: that
 * is not "does not follow", or a real follower would be asked to follow again and again.
 */
async function checkFollow(ctx: Ctx): Promise<boolean | null> {
  const waits = ctx.followRetryMs ?? FOLLOW_RETRY_MS
  for (let i = 0; ; i++) {
    try {
      const p = await ctx.ig.getProfile(ctx.token, ctx.contact.igsid)
      if (typeof p.is_user_follow_business !== "boolean") throw new Error("Meta did not say whether they follow")
      const follows = p.is_user_follow_business
      await ctx.db.query(
        `update contacts set follows_business = $2, follows_checked_at = now(),
         username = coalesce($3, username), name = coalesce($4, name) where id = $1`,
        [ctx.contact.id, follows, p.username ?? null, p.name ?? null],
      )
      return follows
    } catch (e) {
      ctx.log?.("follow check failed", { contact: ctx.contact.id, attempt: i + 1, error: String(e) })
      // an expired token or Meta's usage limit does not clear up in two seconds
      const hopeless = e instanceof IgError && (e.tokenInvalid || e.rateLimited)
      if (hopeless || i >= waits.length) return null
      await new Promise((r) => setTimeout(r, waits[i]))
    }
  }
}

// ─── helpers ─────────────────────────────────────────────────────────────

async function upsertContact(db: Db, accountId: string, igsid: string, username?: string, o: { inbound?: boolean } = {}) {
  const [c] = await db.query<Contact>(
    `insert into contacts (ig_account_id, igsid, username, opted_in, last_inbound_at)
     values ($1, $2, $3, $4, case when $4 then now() end)
     on conflict (ig_account_id, igsid) do update set
       username = coalesce(excluded.username, contacts.username),
       opted_in = contacts.opted_in or excluded.opted_in,
       last_inbound_at = case when $4 then now() else contacts.last_inbound_at end,
       last_message_at = case when $4 then now() else contacts.last_message_at end,
       unread_count = contacts.unread_count + case when $4 then 1 else 0 end,
       -- if they write in a closed inbox conversation, it opens again
       inbox_status = case when $4 then 'open' else contacts.inbox_status end
     returning id, igsid, last_inbound_at`,
    [accountId, igsid, username ?? null, Boolean(o.inbound)],
  )
  return c
}

async function event(db: Db, run: Run, step: string) {
  await db.query(`insert into automation_events (automation_id, contact_id, run_id, step) values ($1, $2, $3, $4)`, [
    run.automation_id,
    run.contact_id,
    run.id,
    step,
  ])
}

async function finish(db: Db, runId: string, status: "done" | "expired" | "failed" | "cancelled", error?: string) {
  await db.query(
    `update flow_runs set status = $2, finished_at = now(), waiting_for = null, error = $3 where id = $1`,
    [runId, status, error ? JSON.stringify({ message: error }) : null],
  )
}

async function fail(ctx: Ctx, why: string): Promise<false> {
  ctx.log?.("run failed", { run: ctx.run.id, why })
  await finish(ctx.db, ctx.run.id, "failed", why)
  return false
}

async function expire(ctx: Ctx, why: string): Promise<false> {
  await finish(ctx.db, ctx.run.id, "expired", why)
  return false
}

/** Runs with a postponed send whose time has come: they resume at the same node. */
export async function resumeDueRuns(deps: EngineDeps, limit = 10): Promise<number> {
  const { db } = deps
  const now = (deps.now ?? (() => new Date()))()
  let n = 0
  for (; n < limit; n++) {
    if (deps.deadline && Date.now() >= deps.deadline) break
    const [run] = await db.query<Run>(
      `update flow_runs set status = 'running', waiting_for = null, resume_at = null
       where id = (select id from flow_runs where status = 'waiting' and waiting_for = 'time' and resume_at <= $1
                   order by priority_at desc nulls last, resume_at, started_at limit 1 for update skip locked)
       returning *`,
      [now],
    )
    if (!run) break
    try {
      const [row] = await db.query<Account & { graph: Graph; contact_igsid: string; last_inbound_at: Date | null }>(
        `select a.id, a.ig_user_id, a.username, a.access_token_enc, a.status, v.graph,
                c.igsid as contact_igsid, c.last_inbound_at
         from contacts c join ig_accounts a on a.id = c.ig_account_id
         join automation_versions v on v.id = $2
         where c.id = $1`,
        [run.contact_id, run.version_id],
      )
      if (!row || row.status !== "ok") {
        await finish(db, run.id, "failed", "unknown or inactive account")
        continue
      }
      const account: Account = { id: row.id, ig_user_id: row.ig_user_id, username: row.username, access_token_enc: row.access_token_enc, status: row.status }
      const token = decrypt(account.access_token_enc, deps.encKey)
      const contact: Contact = { id: run.contact_id, igsid: row.contact_igsid, last_inbound_at: row.last_inbound_at }
      deps.log?.("retry", { run: run.id, node: run.current_node, attempt: run.attempts })
      await advance({ ...deps, account, token, graph: row.graph, contact, run }, run.current_node ?? row.graph.start, run.current_node)
      await publicReplyAfterRetry(deps, token, run)
    } catch (e) {
      deps.log?.("retry failed", { run: run.id, error: String(e) })
      await finish(db, run.id, "failed", String(e))
    }
  }
  return n
}

/** If the first DM went out on a retry, the pending public reply goes out now. */
async function publicReplyAfterRetry(deps: EngineDeps, token: string, run: Run) {
  if (!run.comment_event_id) return
  const [ce] = await deps.db.query<{ comment_id: string; status: string; public_reply_id: string | null; trigger_id: string | null }>(
    `select comment_id, status, public_reply_id, trigger_id from comment_events where id = $1`,
    [run.comment_event_id],
  )
  if (!ce || ce.status !== "replied" || ce.public_reply_id || !ce.trigger_id) return
  const [replied] = await deps.db.query(`select 1 from automation_events where run_id = $1 and step = 'public_replied'`, [run.id])
  if (replied) return
  const [trigger] = await deps.db.query<Trigger>(`select * from triggers where id = $1`, [ce.trigger_id])
  if (trigger) await publicReply(deps, token, run.comment_event_id, ce.comment_id, trigger, run)
}

/** Runs waiting for a button whose window has closed, every 10 minutes. */
export async function expireStaleRuns(db: Db): Promise<number> {
  const rows = await db.query(
    `update flow_runs r set status = 'expired', finished_at = now(), waiting_for = null,
       error = '{"message":"the window closed while waiting for a tap"}'
     from contacts c
     where c.id = r.contact_id and r.status = 'waiting' and r.waiting_for = 'button'
       and r.started_at < now() - interval '7 days'
       and (c.last_inbound_at is null or c.last_inbound_at < now() - interval '24 hours')
     returning r.id`,
  )
  // the cap only counts the last hour
  await db.query(`delete from send_log where at < now() - interval '1 day'`)
  return rows.length
}

/** Milliseconds until the next run that waits for a time, or null if there is none. */
export async function nextDueInMs(db: Db): Promise<number | null> {
  const [r] = await db.query<{ ms: number | null }>(
    `select (extract(epoch from min(resume_at) - now()) * 1000)::float8 as ms
     from flow_runs where status = 'waiting' and waiting_for = 'time' and resume_at is not null`,
  )
  return r?.ms == null ? null : Number(r.ms)
}

/**
 * Whether there are runs waiting for Meta, for the cap or for a retry, due within 3 hours.
 * Only those keep the wake-up chain going; the long waits of a flow do not.
 */
export async function hasHeldRuns(db: Db): Promise<boolean> {
  const rows = await db.query(
    `select 1 from flow_runs where status = 'waiting' and waiting_for = 'time' and error is not null
       and resume_at <= now() + interval '3 hours' limit 1`,
  )
  return rows.length > 0
}
