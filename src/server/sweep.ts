// Comment sweep: reads the comments of the latest posts straight from Instagram and puts in
// the queue the ones Meta never sent by webhook. The dedupe key is the same as the webhook's,
// so a comment that arrives both ways is answered once.

import type { Db } from "./db"
import { decrypt } from "./crypto"
import { WEBHOOK_FIELDS } from "./meta-login"
import { graphHost, type InstagramClient } from "./instagram"
import { ingest, type IngestItem } from "./engine/ingest"
import { markRead } from "./watch"

/** Older comments are never answered by the sweep: nobody gets a DM days later. */
const MAX_AGE_MS = 24 * 3600_000
/** Newer ones are left for the webhook, which usually takes seconds. */
const MIN_AGE_MS = 2 * 60_000

type Person = { id?: string; username?: string }
type SweptComment = {
  id: string
  text?: string
  timestamp?: string
  username?: string
  from?: Person
  replies?: { data?: { from?: Person; username?: string }[] }
}
export type SweptMedia = { id: string; comments?: { data?: SweptComment[] } }

const FIELDS =
  "id,comments.limit(50){id,text,timestamp,username,from,replies.limit(20){id,username,from}}"

export async function fetchRecentComments(apiVersion: string, token: string, igUserId: string, fetchImpl: typeof fetch = fetch): Promise<SweptMedia[]> {
  const url = new URL(`${graphHost(token)}/${apiVersion}/${igUserId}/media`)
  url.searchParams.set("fields", FIELDS)
  url.searchParams.set("limit", "25")
  const res = await fetchImpl(url, { headers: { Authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(30_000) })
  const json = (await res.json()) as { data?: SweptMedia[]; error?: { message?: string; code?: number } }
  if (!res.ok) throw new Error(`HTTP ${res.status} ${json.error?.code ?? ""} ${json.error?.message ?? ""}`.trim())
  return json.data ?? []
}

/** What the webhook would have delivered, for the comments worth checking. */
export function missedCandidates(media: SweptMedia[], account: { ig_user_id: string; username: string }, now = Date.now()): IngestItem[] {
  const own = (p?: Person, username?: string) =>
    p?.id === account.ig_user_id || (p?.username ?? username ?? "").toLowerCase() === account.username.toLowerCase()
  const items: IngestItem[] = []
  for (const m of media) {
    for (const c of m.comments?.data ?? []) {
      const age = now - Date.parse(c.timestamp ?? "")
      if (!(age >= MIN_AGE_MS && age <= MAX_AGE_MS)) continue // also drops comments without a date
      if (!c.from?.id || own(c.from, c.username)) continue
      if ((c.replies?.data ?? []).some((r) => own(r.from, r.username))) continue // already answered by hand
      items.push({
        dedupe_key: `comment:${c.id}`,
        ig_user_id: account.ig_user_id,
        field: "comments",
        payload: { id: c.id, text: c.text, from: { id: c.from.id, username: c.from.username ?? c.username }, media: { id: m.id } },
      })
    }
  }
  return items.reverse() // Instagram lists newest first; the queue goes in comment order
}

/**
 * Sweeps every connected account. When Meta missed something, it also turns the account's
 * webhooks back on: without them the tap on the DM button would not arrive either.
 */
export async function sweepComments(
  d: { db: Db; ig: InstagramClient; encKey: string; log?: (msg: string, data?: unknown) => void },
  read: (token: string, igUserId: string) => Promise<SweptMedia[]>,
  now = Date.now(),
): Promise<number> {
  let found = 0
  const accounts = await d.db.query<{ ig_user_id: string; username: string; access_token_enc: Uint8Array }>(
    `select ig_user_id, username, access_token_enc from ig_accounts where status = 'ok'`,
  )
  for (const a of accounts) {
    try {
      const token = decrypt(a.access_token_enc, d.encKey)
      const items = missedCandidates(await read(token, a.ig_user_id), a, now)
      await markRead(d.db, a.ig_user_id)
      const missed = await ingest(d.db, items)
      d.log?.("comment sweep", { account: a.username, checked: items.length, missed })
      if (!missed) continue
      found += missed
      await d.ig.subscribe(token, a.ig_user_id, WEBHOOK_FIELDS)
      d.log?.("webhooks turned back on", { account: a.username })
    } catch (e) {
      d.log?.("comment sweep failed", { account: a.username, error: String(e) })
    }
  }
  return found
}
