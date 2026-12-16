import { randomBytes } from "node:crypto"
import { beforeEach, describe, expect, it } from "vitest"
import { openDb, type Db } from "./db"
import { encrypt } from "./crypto"
import { IgError, type IgMessage, type InstagramClient } from "./instagram"
import { defaultWizard, type Wizard } from "@/lib/wizard"
import { saveAutomation } from "./automations"
import { ingest, toIngestItems } from "./engine/ingest"
import { processPending, resumeDueRuns, type EngineDeps } from "./engine/engine"
import { listQueue, prioritizeMedia, queueCount, queueMedia, queueStatus, recentSends, removeFromQueue } from "./queue"

const KEY = randomBytes(32).toString("base64")
const IG_ID = "17841400000000077"

function fakeIg() {
  const sent: IgMessage[] = []
  const to: unknown[] = []
  const state = { limited: true }
  const ig: InstagramClient = {
    async sendMessage(_t, _i, recipient, message) {
      if (state.limited) throw new IgError("The rate limit has exceeded", 400, 4)
      sent.push(message)
      to.push(recipient)
      return { message_id: `m${sent.length}` }
    },
    async replyToComment() {
      return { id: "r1" }
    },
    async getCommentReplies() {
      return []
    },
    async getProfile() {
      return { is_user_follow_business: true }
    },
    async getMedia(_t, id) {
      if (id === "broken") throw new IgError("gone", 400, 100)
      return { id, timestamp: new Date().toISOString(), caption: "Mi reel\nsegunda línea", media_type: "VIDEO", media_product_type: "REELS", thumbnail_url: "https://cdn/x.jpg", permalink: `https://instagram.com/reel/${id}` }
    },
    async listMedia() {
      return { data: [] }
    },
    async getMe() {
      return { user_id: IG_ID, username: "cuenta" }
    },
    async subscribe() {},
    async refreshToken() {
      return { access_token: "x", expires_in: 1 }
    },
  }
  return { ig, sent, to, state }
}

const comment = (id: string, text: string, media: string, from: string, username: string) => ({
  object: "instagram",
  entry: [{ id: IG_ID, changes: [{ field: "comments", value: { id, text, from: { id: from, username }, media: { id: media } } }] }],
})

describe("queue", () => {
  let db: Db
  let userId: string
  let otherUser: string
  let f: ReturnType<typeof fakeIg>
  let deps: EngineDeps

  beforeEach(async () => {
    db = await openDb({ pgliteDir: "memory://", url: "" })
    const [u] = await db.query<{ id: string }>(`insert into users (email, password_hash) values ('a@b.c', 'x') returning id`)
    const [o] = await db.query<{ id: string }>(`insert into users (email, password_hash) values ('o@b.c', 'x') returning id`)
    userId = u.id
    otherUser = o.id
    const [a] = await db.query<{ id: string }>(
      `insert into ig_accounts (user_id, ig_user_id, username, access_token_enc, token_expires_at)
       values ($1, $2, 'cuenta', $3, now() + interval '50 days') returning id`,
      [userId, IG_ID, encrypt("t", KEY)],
    )
    f = fakeIg()
    deps = { db, ig: f.ig, encKey: KEY }
    const w: Wizard = {
      ...defaultWizard(a.id),
      name: "Guía",
      scope: "specific",
      posts: [{ id: "p1" }, { id: "p2" }],
      match: "words",
      include: ["guia"],
      link: { text: "Acá está", links: [{ title: "Abrir", url: "https://example.com/guia" }] },
    }
    expect((await saveAutomation(db, userId, null, w, true)).ok).toBe(true)
  })

  const hook = async (body: unknown) => {
    await ingest(db, toIngestItems(body))
    await processPending(deps)
  }

  it("lists who is waiting, with their comment and post, oldest first, only for the owner", async () => {
    await hook(comment("c1", "guia por favor", "p1", "u1", "ana"))
    await hook(comment("c2", "GUIA", "p2", "u2", "beto"))
    const { rows, total } = await listQueue(db, userId)
    expect(total).toBe(2)
    expect(rows.map((r) => [r.username, r.comment, r.media_id, r.automation])).toEqual([
      ["ana", "guia por favor", "p1", "Guía"],
      ["beto", "GUIA", "p2", "Guía"],
    ])
    expect(rows.every((r) => r.reason === "paused")).toBe(true)
    expect(await queueCount(db, userId)).toBe(2)
    expect(await queueCount(db, otherUser)).toBe(0)
    expect(await removeFromQueue(db, otherUser, rows.map((r) => r.run_id))).toBe(0)
  })

  it("someone removed by hand never gets the message, not even after Meta lets sends through or if they comment again", async () => {
    await hook(comment("c1", "guia", "p1", "u1", "ana"))
    await hook(comment("c2", "guia", "p1", "u2", "beto"))
    const { rows } = await listQueue(db, userId)
    const ana = rows.find((r) => r.username === "ana")!
    expect(await removeFromQueue(db, userId, [ana.run_id, "not-a-uuid"])).toBe(1)
    expect((await listQueue(db, userId)).rows.map((r) => r.username)).toEqual(["beto"])

    f.state.limited = false
    await db.query(`delete from app_settings where key like 'ig_%'`)
    await db.query(`update flow_runs set resume_at = now() - interval '1 second' where status = 'waiting'`)
    await resumeDueRuns(deps)
    await hook(comment("c3", "guia otra vez", "p1", "u1", "ana"))

    const [run] = await db.query<{ status: string }>(`select status from flow_runs where id = $1`, [ana.run_id])
    expect(run.status).toBe("cancelled")
    const toAna = await db.query(`select 1 from messages m join contacts c on c.id = m.contact_id where c.igsid = 'u1' and m.direction = 'out' and m.mid is not null`)
    expect(toAna).toHaveLength(0)
    expect(f.sent.length).toBeGreaterThan(0) // beto did get his
    expect(await queueCount(db, userId)).toBe(0)
  })

  it("lists in send order: sending now, the own line by turn, retries, and last whoever Meta holds", async () => {
    for (const [i, name] of ["ana", "beto", "caro", "dani", "eli"].entries()) {
      await hook(comment(`c${i}`, "guia", "p1", `u${i}`, name))
    }
    const run = async (name: string) =>
      (await db.query<{ id: string }>(`select r.id from flow_runs r join contacts c on c.id = r.contact_id where c.username = $1`, [name]))[0].id
    await db.query(`update flow_runs set error = '{"capped": true}', resume_at = now() + interval '2 minutes' where id = $1`, [await run("ana")])
    await db.query(`update flow_runs set error = '{"capped": true}', resume_at = now() + interval '1 minute' where id = $1`, [await run("beto")])
    await db.query(`update flow_runs set error = '{"message": "x", "retry": 1}', resume_at = now() + interval '5 minutes' where id = $1`, [await run("caro")])
    await db.query(`update flow_runs set status = 'running', waiting_for = null, resume_at = null, error = null where id = $1`, [await run("eli")])
    const { rows } = await listQueue(db, userId)
    expect(rows.map((r) => [r.username, r.reason])).toEqual([
      ["eli", "processing"],
      ["beto", "capped"],
      ["ana", "capped"],
      ["caro", "retry"],
      ["dani", "paused"],
    ])
  })

  const people = [
    ["ana", "p1"],
    ["beto", "p1"],
    ["caro", "p2"],
    ["dani", "p2"],
  ] as const

  it("prioritize post: whoever Meta holds for that post goes out first once it lets sends through, then the rest in order", async () => {
    for (const [i, [name, post]] of people.entries()) await hook(comment(`c${i}`, "guia", post, `u${i}`, name))
    expect(await prioritizeMedia(db, otherUser, "p2")).toBe(0)
    expect(await prioritizeMedia(db, userId, "p2")).toBe(2)
    const { rows } = await listQueue(db, userId)
    expect(rows.map((r) => [r.username, r.prioritized])).toEqual([
      ["caro", true],
      ["dani", true],
      ["ana", false],
      ["beto", false],
    ])

    // a comment that arrives after the click is not prioritized: it joins at the end
    await hook(comment("c9", "guia", "p2", "u9", "eli"))
    expect((await listQueue(db, userId)).rows.map((r) => r.username)).toEqual(["caro", "dani", "ana", "beto", "eli"])

    f.state.limited = false
    f.to.length = 0
    await db.query(`delete from app_settings where key like 'ig_%'`)
    await db.query(`update flow_runs set resume_at = now() - interval '1 second' where status = 'waiting'`)
    await resumeDueRuns(deps)
    expect(f.to).toEqual(["c2", "c3", "c0", "c1", "c9"].map((comment_id) => ({ comment_id })))
  })

  it("prioritize post: in the own line the post takes the earliest turns and the line still ends at the same time", async () => {
    for (const [i, [name, post]] of people.entries()) await hook(comment(`c${i}`, "guia", post, `u${i}`, name))
    const now = Date.now()
    for (const [i, [name]] of people.entries()) {
      await db.query(
        `update flow_runs r set error = '{"capped": true, "held": true}', resume_at = $2
         from contacts c where c.id = r.contact_id and c.username = $1`,
        [name, new Date(now + (i + 1) * 60_000)],
      )
    }
    expect(await prioritizeMedia(db, userId, "p2")).toBe(2)
    const { rows } = await listQueue(db, userId)
    expect(rows.map((r) => [r.username, r.reason, new Date(r.resume_at!).getTime() - now])).toEqual([
      ["caro", "capped", 60_000],
      ["dani", "capped", 120_000],
      ["ana", "capped", 180_000],
      ["beto", "capped", 240_000],
    ])
  })

  it("Meta status: the pause with since when and its tries, then the slow exit and the last sends once it lets through", async () => {
    await hook(comment("c1", "guia", "p1", "u1", "ana"))
    await hook(comment("c2", "guia", "p1", "u2", "beto"))
    let [s] = await queueStatus(db, userId)
    expect(s.account).toBe("cuenta")
    expect(s.privateReply).toMatchObject({ strikes: 1 })
    expect(s.privateReply!.since).toBeInstanceOf(Date)
    expect(s.privateReply!.until.getTime()).toBeGreaterThan(Date.now())
    expect(s.dm).toBeNull()
    expect(s.lastPrivateReply).toBeNull()
    expect(await recentSends(db, userId)).toEqual([])

    f.state.limited = false
    await db.query(`update app_settings set value = (now() - interval '1 second')::text where key like 'ig_paused_until:%'`)
    await db.query(`update flow_runs set resume_at = now() - interval '1 second' where status = 'waiting'`)
    await resumeDueRuns(deps)
    ;[s] = await queueStatus(db, userId)
    expect(s.privateReply).toBeNull()
    expect(s.slowUntil).toBeInstanceOf(Date)
    expect(s.lastPrivateReply).toMatchObject({ kind: "private_reply", automation: "Guía" })
    expect(s.privateRepliesLastHour).toBeGreaterThanOrEqual(1)
    const recent = await recentSends(db, userId)
    expect(recent.length).toBeGreaterThanOrEqual(1)
    expect(recent.every((m) => m.kind === "private_reply")).toBe(true)
    expect(await queueStatus(db, otherUser)).toEqual([])
    const [since] = await db.query(`select 1 from app_settings where key like 'ig_paused_since:%'`)
    expect(since).toBeUndefined()
  })

  it("hourly cap: says when it is reached and when the next private reply can go out, lower while going out slowly", async () => {
    const [{ id: acc }] = await db.query<{ id: string }>(`select id from ig_accounts where user_id = $1`, [userId])
    const now = new Date()
    for (const min of [50, 40, 30, 20]) {
      await db.query(`insert into send_log (ig_account_id, kind, at) values ($1, 'private_reply', $2)`, [acc, new Date(now.getTime() - min * 60_000)])
    }
    let [s] = await queueStatus(db, userId, now, { perHour: 5 })
    expect(s).toMatchObject({ privateRepliesLastHour: 4, hourCap: 5, hourCapFreeAt: null })

    // 4 sent with a cap of 3: the count drops under the cap when the second oldest, 40 min ago, turns an hour old
    ;[s] = await queueStatus(db, userId, now, { perHour: 3 })
    expect(s.hourCap).toBe(3)
    expect(s.hourCapFreeAt!.getTime()).toBe(now.getTime() - 40 * 60_000 + 3_600_000)

    // while going out slowly the slow cap wins when it is lower
    await db.query(`insert into app_settings (key, value) values ($1, $2)`, [`ig_slow_until:${acc}`, new Date(now.getTime() + 600_000).toISOString()])
    ;[s] = await queueStatus(db, userId, now, { perHour: 200 })
    expect(s.hourCap).toBe(100)
    expect(s.hourCapFreeAt).toBeNull()
  })

  it("post details: first caption line, thumbnail and link; a post that cannot be read comes back as null", async () => {
    await hook(comment("c1", "guia", "p1", "u1", "ana"))
    await db.query(`update comment_events set media_id = 'broken' where comment_id = 'c1'`)
    await hook(comment("c2", "guia", "p2", "u2", "beto"))
    const m = await queueMedia(db, f.ig, KEY, userId, ["p2", "broken"])
    expect(m.p2).toMatchObject({ kind: "reel", thumbnail: "https://cdn/x.jpg", permalink: "https://instagram.com/reel/p2" })
    expect(m.broken).toBeNull()
  })
})
