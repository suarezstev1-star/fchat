import { randomBytes } from "node:crypto"
import { beforeEach, describe, expect, it } from "vitest"
import { openDb, type Db } from "./db"
import { encrypt } from "./crypto"
import type { IgMessage, InstagramClient } from "./instagram"
import { defaultWizard, type Wizard } from "@/lib/wizard"
import { saveAutomation } from "./automations"
import { ingest, toIngestItems } from "./engine/ingest"
import { processPending } from "./engine/engine"
import { sweepComments, type SweptMedia } from "./sweep"
import { problem } from "./watch"

const KEY = randomBytes(32).toString("base64")
const IG_ID = "17841400000000077"
const ago = (min: number) => new Date(Date.now() - min * 60_000).toISOString()
const c = (id: string, text: string, from: string, min: number, extra = {}) => ({ id, text, timestamp: ago(min), username: from, from: { id: `ig_${from}`, username: from }, ...extra })

describe("comment sweep", () => {
  let db: Db
  let sent: unknown[]
  let subscribed: number
  let ig: InstagramClient

  beforeEach(async () => {
    db = await openDb({ pgliteDir: "memory://", url: "" })
    const [u] = await db.query<{ id: string }>(`insert into users (email, password_hash) values ('a@b.c', 'x') returning id`)
    const [a] = await db.query<{ id: string }>(
      `insert into ig_accounts (user_id, ig_user_id, username, access_token_enc, token_expires_at)
       values ($1, $2, 'cuenta', $3, now() + interval '50 days') returning id`,
      [u.id, IG_ID, encrypt("t", KEY)],
    )
    sent = []
    subscribed = 0
    ig = {
      async sendMessage(_t: string, _i: string, recipient: unknown, _m: IgMessage) {
        sent.push(recipient)
        return { message_id: `m${sent.length}` }
      },
      replyToComment: async () => ({ id: "r" }),
      getCommentReplies: async () => [],
      getProfile: async () => ({ is_user_follow_business: true }),
      getMedia: async (_t: string, id: string) => ({ id, timestamp: ago(60) }),
      listMedia: async () => ({ data: [] }),
      getMe: async () => ({ user_id: IG_ID, username: "cuenta" }),
      subscribe: async () => {
        subscribed++
      },
      refreshToken: async () => ({ access_token: "x", expires_in: 1 }),
    } as unknown as InstagramClient
    const w: Wizard = { ...defaultWizard(a.id), name: "Cierre", scope: "any", match: "words", include: ["cierre"], link: { text: "Aquí", links: [{ title: "Abrir", url: "https://example.com" }] } }
    expect((await saveAutomation(db, u.id, null, w, true)).ok).toBe(true)
  })

  const sweep = async (comments: ReturnType<typeof c>[]) => {
    const media: SweptMedia[] = [{ id: "p1", comments: { data: comments } }]
    const n = await sweepComments({ db, ig, encKey: KEY }, async () => media)
    await processPending({ db, ig, encKey: KEY })
    return n
  }

  it("answers a missed comment once and turns webhooks back on", async () => {
    expect(await sweep([c("c1", "Cierre", "ana", 45)])).toBe(1)
    expect(sent).toEqual([{ comment_id: "c1" }])
    expect(subscribed).toBe(1)
    expect(await sweep([c("c1", "Cierre", "ana", 50)])).toBe(0)
    expect(sent).toHaveLength(1)
    expect(subscribed).toBe(1)
  })

  it("does not repeat one that came by webhook, nor answers the webhook after the sweep", async () => {
    const hook = (id: string, from: string) => ({ entry: [{ id: IG_ID, changes: [{ field: "comments", value: { id, text: "cierre", from: { id: `ig_${from}`, username: from }, media: { id: "p1" } } }] }] })
    await ingest(db, toIngestItems(hook("c1", "ana")))
    expect(await sweep([c("c1", "cierre", "ana", 10), c("c2", "cierre", "beto", 10)])).toBe(1)
    await ingest(db, toIngestItems(hook("c2", "beto")))
    await processPending({ db, ig, encKey: KEY })
    expect(sent).toHaveLength(2)
  })

  it("leaves alone old, brand-new, own and already answered comments", async () => {
    const n = await sweep([
      c("old", "cierre", "ana", 25 * 60),
      c("new", "cierre", "beto", 1),
      c("own", "cierre", "cuenta", 30),
      c("done", "cierre", "caro", 30, { replies: { data: [{ username: "cuenta" }] } }),
    ])
    expect(n).toBe(0)
    expect(sent).toHaveLength(0)
  })

  it("a comment without the keyword gets no message", async () => {
    await sweep([c("c1", "qué buen video", "ana", 30)])
    expect(sent).toHaveLength(0)
  })

  it("if Instagram cannot be read, nothing breaks", async () => {
    const n = await sweepComments({ db, ig, encKey: KEY }, async () => {
      throw new Error("down")
    })
    expect(n).toBe(0)
  })

  it("the watcher: down until Instagram is read, and again when the last good read is old", async () => {
    expect(await problem(db, "up")).toBe("reading")
    await sweepComments({ db, ig, encKey: KEY }, async () => {
      throw new Error("down")
    })
    expect(await problem(db, "up")).toBe("reading")
    await sweep([])
    expect(await problem(db, "up")).toBeNull()
    await db.query(`alter table app_settings disable trigger all`)
    await db.query(`update app_settings set updated_at = now() - interval '21 minutes' where key like 'sweep_ok:%'`)
    expect(await problem(db, "up")).toBe("reading")
    await sweep([])
    await db.query(`update ig_accounts set status = 'expired'`)
    expect(await problem(db, "up")).toBe("account")
  })

  it("the watcher: a message that could not be sent counts for an hour", async () => {
    await sweep([c("c1", "cierre", "ana", 10)])
    expect(await problem(db, "sends")).toBeNull()
    await db.query(`update flow_runs set status = 'failed', finished_at = now()`)
    expect(await problem(db, "sends")).toBe("sending")
    await db.query(`update flow_runs set finished_at = now() - interval '61 minutes'`)
    expect(await problem(db, "sends")).toBeNull()
  })
})
