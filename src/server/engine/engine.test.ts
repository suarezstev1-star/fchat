import { createHmac, randomBytes } from "node:crypto"
import { beforeEach, describe, expect, it, vi } from "vitest"
import { openDb, type Db } from "../db"
import { encrypt, verifyMetaSignature } from "../crypto"
import { IgError, type IgCommentReply, type IgMessage, type IgRecipient, type InstagramClient } from "../instagram"
import { almostMatchesKeyword, matchesKeyword } from "@/lib/keywords"
import { commentToDmGraph, payloadFor } from "./graph"
import { ingest, toIngestItems } from "./ingest"
import { queueCount } from "../queue"
import {
  SLOW_CAPS,
  hasHeldRuns,
  nextDueInMs,
  pauseMinutes,
  pausedUntil,
  processPending,
  repackLines,
  resumeDueRuns,
  type EngineDeps,
} from "./engine"

const KEY = randomBytes(32).toString("base64")
const IG_ID = "17841400000000001"

type Sent = { recipient: IgRecipient; message: IgMessage }

function fakeInstagram(follows: () => boolean) {
  const sent: Sent[] = []
  const failures: Error[] = []
  const replies: { commentId: string; text: string }[] = []
  // replies already under each comment, as Instagram would list them; "fail" makes the read throw
  const existing: Record<string, IgCommentReply[] | "fail"> = {}
  const repliesRead: string[] = []
  let n = 0
  const ig: InstagramClient = {
    async getCommentReplies(_t, commentId) {
      repliesRead.push(commentId)
      const r = existing[commentId]
      if (r === "fail") throw new Error("network")
      return r ?? []
    },
    async sendMessage(_t, _ig, recipient, message) {
      const f = failures.shift()
      if (f) throw f
      sent.push({ recipient, message })
      return { message_id: `m${++n}` }
    },
    async replyToComment(_t, commentId, text) {
      replies.push({ commentId, text })
      return { id: `r${replies.length}` }
    },
    async getProfile() {
      return { username: "alguien", is_user_follow_business: follows() }
    },
    async getMedia(_t, id) {
      return { id, timestamp: new Date().toISOString() }
    },
    async listMedia() {
      return { data: [] }
    },
    async getMe() {
      return { user_id: IG_ID, username: "micuenta" }
    },
    async subscribe() {},
    async refreshToken() {
      return { access_token: "nuevo", expires_in: 5_000_000 }
    },
  }
  return { ig, sent, failures, replies, existing, repliesRead }
}

async function setup(db: Db, { status = "live", maxFollowAsks = 3, publicReplies = [] as string[] } = {}) {
  const [u] = await db.query<{ id: string }>(`insert into users (email, password_hash) values ('yo@x.com', 'x') returning id`)
  const [acc] = await db.query<{ id: string }>(
    `insert into ig_accounts (user_id, ig_user_id, username, access_token_enc, token_expires_at)
     values ($1, $2, 'micuenta', $3, now() + interval '50 days') returning id`,
    [u.id, IG_ID, encrypt("token-de-prueba", KEY)],
  )
  const graph = commentToDmGraph({
    opening: "¿Te paso el link?",
    openingButton: "Sí",
    followPrompt: "Seguime primero",
    followedButton: "Ya te sigo",
    linkText: "Acá está",
    links: [{ title: "Abrir", url: "https://example.com/guia" }],
    maxFollowAsks,
  })
  const [a] = await db.query<{ id: string }>(
    `insert into automations (ig_account_id, name, status) values ($1, 'Test', $2) returning id`,
    [acc.id, status],
  )
  const [v] = await db.query<{ id: string }>(`insert into automation_versions (automation_id, version, graph) values ($1, 1, $2) returning id`, [
    a.id,
    JSON.stringify(graph),
  ])
  await db.query(`update automations set live_version_id = $2 where id = $1`, [a.id, v.id])
  await db.query(
    `insert into triggers (automation_id, ig_account_id, type, post_scope, keywords_include, keywords_exclude, match, is_active, public_replies)
     values ($1, $2, 'comment', 'any', '{link}', '{precio}', 'contains', true, $3)`,
    [a.id, acc.id, publicReplies],
  )
  return { accountId: acc.id, automationId: a.id }
}

const commentHook = (id: string, text: string, from = "u1", media = "media1") => ({
  object: "instagram",
  entry: [{ id: IG_ID, time: 1, changes: [{ field: "comments", value: { id, text, from: { id: from, username: "alguien" }, media: { id: media } } }] }],
})

const tapHook = (from: string, payload: string, mid: string) => ({
  object: "instagram",
  entry: [{ id: IG_ID, time: 1, messaging: [{ sender: { id: from }, recipient: { id: IG_ID }, timestamp: 1, postback: { mid, payload, title: "x" } }] }],
})

const textOf = (m: IgMessage) => ("attachment" in m ? m.attachment.payload.text : m.text)

function postbackPayload(m: IgMessage, index = 0): string {
  if (!("attachment" in m)) throw new Error("no es un template")
  const b = m.attachment.payload.buttons.filter((x) => x.type === "postback")[index]
  if (!b || b.type !== "postback") throw new Error("sin postback")
  return b.payload
}

describe("engine", () => {
  let db: Db
  let follows: boolean
  let ig: ReturnType<typeof fakeInstagram>
  let deps: EngineDeps

  beforeEach(async () => {
    db = await openDb({ pgliteDir: "memory://", url: "" })
    follows = true
    ig = fakeInstagram(() => follows)
    deps = { db, ig: ig.ig, encKey: KEY }
  })

  async function hook(body: unknown) {
    await ingest(db, toIngestItems(body))
    await processPending(deps)
  }

  it("comment with the keyword → private reply with a button", async () => {
    await setup(db)
    await hook(commentHook("c1", "Quiero el LINK!"))
    expect(ig.sent).toHaveLength(1)
    expect(ig.sent[0].recipient).toEqual({ comment_id: "c1" })
    expect(textOf(ig.sent[0].message)).toBe("¿Te paso el link?")
    const [ce] = await db.query(`select status, private_reply_mid from comment_events`)
    expect(ce).toMatchObject({ status: "replied", private_reply_mid: "m1" })
    const [run] = await db.query(`select status, current_node, waiting_for from flow_runs`)
    expect(run).toMatchObject({ status: "waiting", current_node: "open", waiting_for: "button" })
  })

  it("public reply: answers under the comment with one of the variants, only once", async () => {
    const variantes = ["¡Te escribí por privado!", "Revisa tus mensajes", "Te mandé todo por DM"]
    await setup(db, { publicReplies: variantes })
    await hook(commentHook("c1", "link"))
    await hook(commentHook("c1", "link"))
    expect(ig.replies).toHaveLength(1)
    expect(ig.replies[0].commentId).toBe("c1")
    expect(variantes).toContain(ig.replies[0].text)
    const [ce] = await db.query(`select public_reply_id from comment_events`)
    expect(ce).toMatchObject({ public_reply_id: "r1" })
  })

  it("with no variants it does not reply publicly", async () => {
    await setup(db)
    await hook(commentHook("c1", "link"))
    expect(ig.replies).toHaveLength(0)
  })

  it("the same webhook twice → a single DM", async () => {
    await setup(db)
    await hook(commentHook("c1", "link"))
    await hook(commentHook("c1", "link"))
    expect(ig.sent).toHaveLength(1)
    const [{ n }] = await db.query<{ n: number }>(`select count(*)::int n from webhook_events`)
    expect(n).toBe(1)
  })

  it("taps the button and follows → gets the link and finishes", async () => {
    await setup(db)
    await hook(commentHook("c1", "link"))
    await hook(tapHook("u1", postbackPayload(ig.sent[0].message), "t1"))
    expect(ig.sent).toHaveLength(2)
    expect(ig.sent[1].recipient).toEqual({ id: "u1" })
    const m = ig.sent[1].message
    expect("attachment" in m && m.attachment.payload.buttons[0]).toMatchObject({ type: "web_url", url: "https://example.com/guia" })
    const [run] = await db.query(`select status from flow_runs`)
    expect(run.status).toBe("done")
    const [c] = await db.query(`select opted_in, follows_business from contacts`)
    expect(c).toMatchObject({ opted_in: true, follows_business: true })
    const steps = (await db.query<{ step: string }>(`select step from automation_events order by id`)).map((r) => r.step)
    expect(steps).toEqual(["triggered", "dm_sent", "opened", "followed", "link_sent"])
  })

  it("does not follow → asks to follow; Following checks again; on the third try sends the link anyway", async () => {
    await setup(db)
    follows = false
    await hook(commentHook("c1", "link"))
    await hook(tapHook("u1", postbackPayload(ig.sent[0].message), "t1"))
    expect(textOf(ig.sent[1].message)).toBe("Seguime primero")
    // the profile button points to the account
    const ask = ig.sent[1].message
    expect("attachment" in ask && ask.attachment.payload.buttons[0]).toMatchObject({ type: "web_url", url: "https://www.instagram.com/micuenta" })
    await hook(tapHook("u1", postbackPayload(ig.sent[1].message), "t2"))
    await hook(tapHook("u1", postbackPayload(ig.sent[2].message), "t3"))
    await hook(tapHook("u1", postbackPayload(ig.sent[3].message), "t4"))
    expect(ig.sent.map((s) => textOf(s.message))).toEqual([
      "¿Te paso el link?",
      "Seguime primero",
      "Seguime primero",
      "Seguime primero",
      "Acá está",
    ])
    const [run] = await db.query(`select status from flow_runs`)
    expect(run.status).toBe("done")
  })

  it("until they follow: without following they never get the link; once they follow, they do", async () => {
    await setup(db, { maxFollowAsks: 0 })
    follows = false
    await hook(commentHook("c1", "link"))
    await hook(tapHook("u1", postbackPayload(ig.sent[0].message), "t1"))
    for (let i = 1; i <= 6; i++) await hook(tapHook("u1", postbackPayload(ig.sent[i].message), `t${i + 1}`))
    expect(ig.sent.map((s) => textOf(s.message)).filter((t) => t === "Acá está")).toHaveLength(0)
    expect(ig.sent).toHaveLength(8)
    const [waiting] = await db.query(`select status, current_node from flow_runs`)
    expect(waiting).toMatchObject({ status: "waiting", current_node: "ask" })
    follows = true
    await hook(tapHook("u1", postbackPayload(ig.sent[7].message), "t9"))
    expect(textOf(ig.sent[8].message)).toBe("Acá está")
    const [run] = await db.query(`select status from flow_runs`)
    expect(run.status).toBe("done")
  })

  it("Meta cannot say whether they follow → after three tries the link goes out, without asking again", async () => {
    await setup(db, { maxFollowAsks: 0 })
    deps.followRetryMs = [0, 0]
    let reads = 0
    ig.ig.getProfile = async () => {
      reads++
      throw new IgError("An unknown error has occurred.", 500, 1)
    }
    await hook(commentHook("c1", "link"))
    await hook(tapHook("u1", postbackPayload(ig.sent[0].message), "t1"))
    expect(reads).toBe(3)
    expect(ig.sent.map((s) => textOf(s.message))).toEqual(["¿Te paso el link?", "Acá está"])
    const [run] = await db.query(`select status, vars from flow_runs`)
    expect(run).toMatchObject({ status: "done", vars: { follow_unverified: true } })
    // it does not count as a follow in the stats
    expect(await db.query(`select 1 from automation_events where step = 'followed'`)).toHaveLength(0)
  })

  it("the follow check fails once and then says no → asks to follow", async () => {
    await setup(db, { maxFollowAsks: 0 })
    deps.followRetryMs = [0, 0]
    let reads = 0
    ig.ig.getProfile = async () => {
      if (++reads === 1) throw new Error("network")
      return { username: "alguien", is_user_follow_business: false }
    }
    await hook(commentHook("c1", "link"))
    await hook(tapHook("u1", postbackPayload(ig.sent[0].message), "t1"))
    expect(textOf(ig.sent[1].message)).toBe("Seguime primero")
  })

  it("a typo in the word fires it; the exact word of another automation goes first", async () => {
    const a = await setup(db)
    await db.query(`update triggers set keywords_include = '{cierre}' where automation_id = $1`, [a.automationId])
    const [b] = await db.query<{ id: string }>(
      `insert into automations (ig_account_id, name, status, live_version_id)
       select ig_account_id, 'Cierra', 'live', live_version_id from automations where id = $1 returning id`,
      [a.automationId],
    )
    await db.query(
      `insert into triggers (automation_id, ig_account_id, type, post_scope, keywords_include, match, is_active)
       values ($1, $2, 'comment', 'any', '{cierra}', 'contains', true)`,
      [b.id, a.accountId],
    )
    await hook(commentHook("c1", "Sierre", "u1"))
    await hook(commentHook("c2", "cierra", "u2"))
    await hook(commentHook("c3", "qué bueno", "u3"))
    expect(ig.sent).toHaveLength(2)
    const rows = await db.query(`select automation_id from flow_runs order by started_at`)
    expect(rows.map((r) => r.automation_id)).toEqual([a.automationId, b.id])
  })

  it("Meta limit when sending → retries later and does not lose the person", async () => {
    await setup(db)
    let clock = new Date()
    deps.now = () => clock
    ig.failures.push(new IgError("Calls to this api have exceeded the rate limit.", 400, 613))
    await hook(commentHook("c1", "link"))
    expect(ig.sent).toHaveLength(0)
    const [r1] = await db.query(`select status, waiting_for, attempts from flow_runs`)
    expect(r1).toMatchObject({ status: "waiting", waiting_for: "time", attempts: 0 })
    const [ce1] = await db.query(`select status from comment_events`)
    expect(ce1.status).toBe("matched")
    // before the time, it does nothing
    expect(await resumeDueRuns(deps)).toBe(0)
    clock = new Date(clock.getTime() + 4 * 60_000)
    expect(await resumeDueRuns(deps)).toBe(1)
    expect(ig.sent).toHaveLength(1)
    expect(textOf(ig.sent[0].message)).toBe("¿Te paso el link?")
    const [r2] = await db.query(`select status, current_node, waiting_for, attempts from flow_runs`)
    expect(r2).toMatchObject({ status: "waiting", current_node: "open", waiting_for: "button", attempts: 0 })
    const [ce2] = await db.query(`select status, public_reply_id from comment_events`)
    expect(ce2).toMatchObject({ status: "replied" })
    // and the rest of the flow continues normally
    await hook(tapHook("u1", postbackPayload(ig.sent[0].message), "t1"))
    expect(textOf(ig.sent[1].message)).toBe("Acá está")
  })

  it("Meta limit → pauses the private replies: the queue does not call Meta until the pause ends", async () => {
    await setup(db)
    let clock = new Date()
    deps.now = () => clock
    let calls = 0
    const send = ig.ig.sendMessage
    ig.ig.sendMessage = (...a) => (calls++, send(...a))
    ig.failures.push(new IgError("The rate limit has exceeded", 400, 4))
    await hook(commentHook("c1", "link", "u1"))
    await hook(commentHook("c2", "link", "u2"))
    await hook(commentHook("c3", "link", "u3"))
    // only the first one reached Meta; the other two waited without spending quota
    expect(calls).toBe(1)
    const waiting = await db.query(`select status, waiting_for, attempts from flow_runs order by started_at`)
    expect(waiting).toEqual(Array(3).fill({ status: "waiting", waiting_for: "time", attempts: 0 }))
    clock = new Date(clock.getTime() + 4 * 60_000)
    expect(await resumeDueRuns(deps)).toBe(3)
    // oldest comment first
    expect(ig.sent.map((s) => s.recipient)).toEqual([{ comment_id: "c1" }, { comment_id: "c2" }, { comment_id: "c3" }])
  })

  it("Meta limit for hours → each probe waits longer, the run never fails, and it goes out when Meta allows", async () => {
    await setup(db)
    let clock = new Date()
    deps.now = () => clock
    const calls: number[] = []
    const send = ig.ig.sendMessage
    ig.ig.sendMessage = (...a) => (calls.push(clock.getTime()), send(...a))
    for (let i = 0; i < 7; i++) ig.failures.push(new IgError("The rate limit has exceeded", 400, 4))
    await hook(commentHook("c1", "link"))
    for (let s = 0; s < 600 && ig.sent.length === 0; s++) {
      clock = new Date(clock.getTime() + 60_000)
      await resumeDueRuns(deps)
      const [r] = await db.query(`select status from flow_runs`)
      expect(r.status).toBe("waiting")
    }
    expect(ig.sent).toHaveLength(1)
    const gaps = calls.slice(1).map((t, i) => (t - calls[i]) / 60_000)
    expect(gaps).toEqual([3, 6, 12, 24, 48, 60, 60])
    const [ce] = await db.query(`select status from comment_events`)
    expect(ce.status).toBe("replied")
    // the pause and its strikes are gone: the next limit starts again at 3 minutes
    const left = await db.query(`select key from app_settings where key like 'ig_pause%'`)
    expect(left).toHaveLength(0)
    expect(pauseMinutes(1)).toBe(3)
  })

  it("when the pause ends only one worker probes Meta; the rest wait for its answer", async () => {
    await setup(db)
    let clock = new Date()
    deps.now = () => clock
    let calls = 0
    let release!: () => void
    const blocked = new Promise<void>((r) => (release = r))
    let block = false
    const send = ig.ig.sendMessage
    ig.ig.sendMessage = async (...a) => {
      calls++
      if (block) {
        block = false
        await blocked
      }
      return send(...a)
    }
    ig.failures.push(new IgError("The rate limit has exceeded", 400, 4))
    for (let i = 1; i <= 3; i++) await hook(commentHook(`c${i}`, "link", `u${i}`))
    expect(calls).toBe(1)
    clock = new Date(clock.getTime() + 4 * 60_000)
    block = true
    const first = resumeDueRuns(deps, 1)
    await vi.waitFor(() => expect(calls).toBe(2))
    // while the probe is on its way, another worker takes the other two but does not call Meta
    expect(await resumeDueRuns(deps)).toBe(2)
    expect(calls).toBe(2)
    release()
    await first
    expect(ig.sent.map((s) => s.recipient)).toEqual([{ comment_id: "c1" }])
    clock = new Date(clock.getTime() + 61_000)
    expect(await resumeDueRuns(deps)).toBe(2)
    expect(ig.sent.map((s) => s.recipient)).toEqual([1, 2, 3].map((i) => ({ comment_id: `c${i}` })))
  })

  it("once Meta lets them through, the held private replies go out slowly for 35 minutes, in order", async () => {
    await setup(db)
    const t0 = new Date()
    let clock = t0
    deps.now = () => clock
    const at: number[] = []
    const send = ig.ig.sendMessage
    ig.ig.sendMessage = (...a) => (at.push(clock.getTime()), send(...a))
    ig.failures.push(new IgError("The rate limit has exceeded", 400, 4))
    for (let i = 1; i <= 12; i++) await hook(commentHook(`c${i}`, "link", `u${i}`))
    expect(at).toHaveLength(1)
    for (let s = 0; s < 6 * 60 && ig.sent.length < 12; s++) {
      clock = new Date(clock.getTime() + 10_000)
      await resumeDueRuns(deps)
    }
    expect(ig.sent.map((s) => s.recipient)).toEqual(Array.from({ length: 12 }, (_, i) => ({ comment_id: `c${i + 1}` })))
    const ok = at.slice(1)
    for (const t of ok) expect(ok.filter((x) => x > t - 60_000 && x <= t).length).toBeLessThanOrEqual(SLOW_CAPS.perMinute)
    // after the slow exit the normal cap is back: a burst goes out right away
    clock = new Date(t0.getTime() + 2 * 3600_000)
    for (let i = 13; i <= 17; i++) await hook(commentHook(`c${i}`, "link", `u${i}`))
    expect(ig.sent).toHaveLength(17)
  })

  it("Meta's estimated time to regain access sets the pause", async () => {
    await setup(db)
    const clock = new Date()
    deps.now = () => clock
    ig.failures.push(new IgError("The rate limit has exceeded", 400, 4, {}, 20))
    await hook(commentHook("c1", "link"))
    const until = await pausedUntil(db, (await db.query<{ id: string }>(`select id from ig_accounts`))[0].id, "private_reply", clock)
    expect(until?.getTime()).toBe(clock.getTime() + 20 * 60_000)
    const [r] = await db.query<{ resume_at: Date }>(`select resume_at from flow_runs`)
    expect(new Date(r.resume_at).getTime()).toBe(clock.getTime() + 20 * 60_000)
  })

  it("a private reply limit does not stop the DMs of people already in the flow", async () => {
    await setup(db)
    await hook(commentHook("c1", "link", "u1"))
    ig.failures.push(new IgError("The rate limit has exceeded", 400, 4))
    await hook(commentHook("c2", "link", "u2"))
    await hook(tapHook("u1", postbackPayload(ig.sent[0].message), "t1"))
    expect(textOf(ig.sent[1].message)).toBe("Acá está")
  })

  it("own cap: past it the rest line up, nobody is lost, and they go out in comment order", async () => {
    await setup(db)
    const t0 = new Date()
    let clock = t0
    deps.now = () => clock
    deps.caps = { perMinute: 2, perHour: 3 }
    const at: number[] = []
    const send = ig.ig.sendMessage
    ig.ig.sendMessage = (...a) => (at.push(clock.getTime()), send(...a))
    for (let i = 1; i <= 5; i++) await hook(commentHook(`c${i}`, "link", `u${i}`))
    // two go out right away, the other three wait their turn
    expect(ig.sent).toHaveLength(2)
    const held = await db.query<{ status: string; error: { capped?: boolean } }>(`select status, error from flow_runs where status = 'waiting' and waiting_for = 'time'`)
    expect(held).toHaveLength(3)
    expect(held.every((r) => r.error.capped)).toBe(true)
    expect(await hasHeldRuns(db)).toBe(true)
    expect(await resumeDueRuns(deps)).toBe(0)
    // a minute later the minute has room again, but a new comment does not jump the line
    clock = new Date(t0.getTime() + 61_000)
    await hook(commentHook("c6", "link", "u6"))
    expect(ig.sent).toHaveLength(2)
    for (let s = 0; s < 3 * 360; s++) {
      clock = new Date(clock.getTime() + 10_000)
      await resumeDueRuns(deps)
    }
    expect(ig.sent.map((s) => s.recipient)).toEqual([1, 2, 3, 4, 5, 6].map((i) => ({ comment_id: `c${i}` })))
    // never more than the cap in any minute or hour
    for (const t of at) {
      expect(at.filter((x) => x > t - 60_000 && x <= t).length).toBeLessThanOrEqual(2)
      expect(at.filter((x) => x > t - 3600_000 && x <= t).length).toBeLessThanOrEqual(3)
    }
    const ce = await db.query<{ status: string }>(`select status from comment_events`)
    expect(ce.every((c) => c.status === "replied")).toBe(true)
    expect(await hasHeldRuns(db)).toBe(false)
  })

  it("a run whose turn comes with the cap full keeps its place at the front of the line", async () => {
    await setup(db)
    const t0 = new Date()
    let clock = t0
    deps.now = () => clock
    deps.caps = { perMinute: 40, perHour: 2 }
    for (let i = 1; i <= 4; i++) await hook(commentHook(`c${i}`, "link", `u${i}`))
    expect(ig.sent).toHaveLength(2)
    const turnOf = async (c: string) => {
      const [r] = await db.query<{ id: string; resume_at: Date }>(
        `select r.id, r.resume_at from flow_runs r join comment_events ce on ce.id = r.comment_event_id where ce.comment_id = $1`,
        [c],
      )
      return { id: r.id, at: new Date(r.resume_at).getTime() }
    }
    const c4 = await turnOf("c4")
    // c3's turn comes early, with the hour still full
    await db.query(`update flow_runs set resume_at = $2 where id = $1`, [(await turnOf("c3")).id, new Date(t0.getTime() + 10 * 60_000)])
    clock = new Date(t0.getTime() + 10 * 60_000)
    await resumeDueRuns(deps)
    expect(ig.sent).toHaveLength(2)
    const c3 = await turnOf("c3")
    expect(c3.at).toBe(t0.getTime() + 3600_000)
    expect(c3.at).toBeLessThan(c4.at)
    expect((await turnOf("c4")).at).toBe(c4.at)
  })

  it("the line is spread again at the pace of the hourly cap, in comment order, when the cap goes up", async () => {
    await setup(db)
    const t0 = new Date()
    let clock = t0
    deps.now = () => clock
    deps.caps = { perMinute: 1, perHour: 300 }
    for (let i = 1; i <= 5; i++) await hook(commentHook(`c${i}`, "link", `u${i}`))
    expect(ig.sent).toHaveLength(1)
    const line = async () =>
      db.query<{ comment_id: string; resume_at: Date }>(
        `select ce.comment_id, r.resume_at from flow_runs r join comment_events ce on ce.id = r.comment_event_id
         where r.status = 'waiting' and r.waiting_for = 'time' order by r.resume_at`,
      )
    // turns far apart and out of order, as after the slow exit
    const far = { c2: 40, c3: 10, c4: 20, c5: 30 }
    for (const [c, min] of Object.entries(far)) {
      await db.query(
        `update flow_runs r set resume_at = $2 from comment_events ce where ce.id = r.comment_event_id and ce.comment_id = $1`,
        [c, new Date(t0.getTime() + min * 60_000)],
      )
    }
    // the per-minute cap goes back to normal: 300 per hour is one about every 12 s
    deps.caps = { perMinute: 40, perHour: 300 }
    expect(await repackLines(deps)).toBe(4)
    const turns = await line()
    expect(turns.map((r) => r.comment_id)).toEqual(["c2", "c3", "c4", "c5"])
    const at = turns.map((r) => new Date(r.resume_at).getTime())
    expect(at[0]).toBeGreaterThanOrEqual(t0.getTime() + 10_000)
    for (let i = 1; i < at.length; i++) {
      expect(at[i] - at[i - 1]).toBeGreaterThanOrEqual(10_000)
      expect(at[i] - at[i - 1]).toBeLessThanOrEqual(15_000)
    }
    // a second pass moves nothing, and a new comment goes behind the last turn
    expect(await repackLines(deps)).toBe(0)
    await hook(commentHook("c6", "link", "u6"))
    const after = await line()
    expect(after.map((r) => r.comment_id)).toEqual(["c2", "c3", "c4", "c5", "c6"])
    for (let s = 0; s < 40 && ig.sent.length < 6; s++) {
      clock = new Date(clock.getTime() + 5_000)
      await repackLines(deps)
      await resumeDueRuns(deps)
    }
    expect(ig.sent.map((s) => s.recipient)).toEqual([1, 2, 3, 4, 5, 6].map((i) => ({ comment_id: `c${i}` })))
  })

  it("the random gap spaces private replies and keeps comment order, without delaying DMs", async () => {
    await setup(db)
    const t0 = new Date()
    let clock = t0
    deps.now = () => clock
    const gaps = [20_000, 45_000, 5_000, 60_000, 30_000]
    let g = 0
    deps.gap = () => gaps[g++ % gaps.length]
    const at: number[] = []
    const send = ig.ig.sendMessage
    ig.ig.sendMessage = (...a) => (at.push(clock.getTime()), send(...a))
    for (let i = 1; i <= 4; i++) await hook(commentHook(`c${i}`, "link", `u${i}`))
    // only the first one goes out right away, the rest get spaced turns
    expect(ig.sent).toHaveLength(1)
    // a tap is a DM: it goes out at once, the gap is only for private replies
    await hook(tapHook("u1", postbackPayload(ig.sent[0].message), "t1"))
    expect(ig.sent).toHaveLength(2)
    for (let s = 0; s < 60; s++) {
      clock = new Date(clock.getTime() + 5_000)
      await resumeDueRuns(deps)
    }
    const replies = ig.sent.filter((s) => "comment_id" in s.recipient)
    expect(replies.map((s) => s.recipient)).toEqual([1, 2, 3, 4].map((i) => ({ comment_id: `c${i}` })))
    const replyAt = at.filter((_, i) => "comment_id" in ig.sent[i].recipient)
    for (let i = 1; i < replyAt.length; i++) expect(replyAt[i] - replyAt[i - 1]).toBeGreaterThanOrEqual(5_000)
    expect(replyAt[replyAt.length - 1] - replyAt[0]).toBeGreaterThanOrEqual(20_000 + 45_000 + 5_000)
    expect(await hasHeldRuns(db)).toBe(false)
  })

  it("the short random pause goes only before private replies", async () => {
    await setup(db)
    let pauses = 0
    deps.jitter = () => (pauses++, 0)
    await hook(commentHook("c1", "link"))
    await hook(tapHook("u1", postbackPayload(ig.sent[0].message), "t1"))
    expect(ig.sent).toHaveLength(2)
    expect(pauses).toBe(1)
  })

  it("a run held for Meta keeps the wake-up chain going until it goes out", async () => {
    await setup(db)
    ig.failures.push(new IgError("The rate limit has exceeded", 400, 4))
    await hook(commentHook("c1", "link"))
    expect(await hasHeldRuns(db)).toBe(true)
    const ms = await nextDueInMs(db)
    expect(ms).toBeGreaterThan(170_000)
    expect(ms).toBeLessThanOrEqual(180_000)
    deps.now = () => new Date(Date.now() + 4 * 60_000)
    expect(await resumeDueRuns(deps)).toBe(1)
    expect(await hasHeldRuns(db)).toBe(false)
    const [r] = await db.query(`select error from flow_runs`)
    expect(r.error).toBeNull()
  })

  it("past the deadline the queue takes no new work and nothing is lost", async () => {
    await setup(db)
    await ingest(db, toIngestItems(commentHook("c1", "link")))
    expect(await processPending({ ...deps, deadline: Date.now() - 1 })).toBe(0)
    const [ev] = await db.query(`select status from webhook_events`)
    expect(ev.status).toBe("pending")
    expect(await processPending(deps)).toBe(1)
    expect(ig.sent).toHaveLength(1)
  })

  const closed = () => new IgError("(#10) This message is sent outside of allowed window.", 400, 10)

  it("Meta has not opened the window yet after the tap → it tries again and the link goes out once", async () => {
    await setup(db)
    let clock = new Date()
    deps.now = () => clock
    await hook(commentHook("c1", "link"))
    const payload = postbackPayload(ig.sent[0].message)
    ig.failures.push(closed(), closed())
    await hook(tapHook("u1", payload, "t1"))
    expect(ig.sent).toHaveLength(1)
    expect(await hasHeldRuns(db)).toBe(true)
    clock = new Date(clock.getTime() + 6_000)
    await resumeDueRuns(deps)
    expect(ig.sent).toHaveLength(1)
    clock = new Date(clock.getTime() + 16_000)
    await resumeDueRuns(deps)
    expect(ig.sent).toHaveLength(2)
    expect(textOf(ig.sent[1].message)).toBe("Acá está")
    // an extra tap afterwards sends nothing else
    await hook(tapHook("u1", payload, "t2"))
    await resumeDueRuns(deps)
    expect(ig.sent).toHaveLength(2)
  })

  it("the link was given up for the window → a new tap sends it", async () => {
    await setup(db)
    let clock = new Date()
    deps.now = () => clock
    await hook(commentHook("c1", "link"))
    const payload = postbackPayload(ig.sent[0].message)
    for (let i = 0; i < 6; i++) ig.failures.push(closed())
    await hook(tapHook("u1", payload, "t1"))
    for (let i = 0; i < 8; i++) {
      clock = new Date(clock.getTime() + 11 * 60_000)
      await resumeDueRuns(deps)
    }
    expect(ig.failures).toHaveLength(0)
    expect((await db.query<{ status: string }>(`select status from flow_runs`))[0].status).toBe("failed")
    await hook(tapHook("u1", payload, "t2"))
    await resumeDueRuns(deps)
    expect(ig.sent).toHaveLength(2)
    expect(textOf(ig.sent[1].message)).toBe("Acá está")
  })

  it("an error that waiting will not fix → the run fails without retrying", async () => {
    await setup(db)
    ig.failures.push(new IgError("Invalid OAuth access token", 400, 190))
    await hook(commentHook("c1", "link"))
    const [run] = await db.query(`select status from flow_runs`)
    expect(run.status).toBe("failed")
    const [acc] = await db.query(`select status from ig_accounts`)
    expect(acc.status).toBe("expired")
  })

  it("multipost: the keyword works on any of the chosen posts and no others", async () => {
    await setup(db)
    await db.query(`update triggers set post_scope = 'specific', media_ids = '{reelA,reelB}'`)
    await hook(commentHook("c1", "link", "u1", "reelB"))
    await hook(commentHook("c2", "link", "u2", "reelA"))
    await hook(commentHook("c3", "link", "u3", "otroPost"))
    expect(ig.sent.map((s) => s.recipient)).toEqual([{ comment_id: "c1" }, { comment_id: "c2" }])
  })

  it("any post: the same person gets a DM for each different post they comment on", async () => {
    await setup(db)
    await hook(commentHook("c1", "link", "u1", "post1"))
    await hook(commentHook("c2", "Link", "u1", "post2"))
    await hook(commentHook("c3", "LINK", "u1", "post2"))
    expect(ig.sent.map((s) => s.recipient)).toEqual([{ comment_id: "c1" }, { comment_id: "c2" }])
  })

  it("if they start following on the second try, they get the link", async () => {
    await setup(db)
    follows = false
    await hook(commentHook("c1", "link"))
    await hook(tapHook("u1", postbackPayload(ig.sent[0].message), "t1"))
    follows = true
    await hook(tapHook("u1", postbackPayload(ig.sent[1].message), "t2"))
    expect(ig.sent.map((s) => textOf(s.message))).toEqual(["¿Te paso el link?", "Seguime primero", "Acá está"])
  })

  it("ignores own comments, comments without the keyword or with a blocking word", async () => {
    await setup(db)
    await hook(commentHook("c1", "link", IG_ID))
    await hook(commentHook("c2", "me encantó"))
    await hook(commentHook("c3", "link y precio?"))
    await hook(commentHook("c4", "linkedin"))
    expect(ig.sent).toHaveLength(0)
  })

  it("the same person comments twice on the same post → a single DM", async () => {
    await setup(db)
    await hook(commentHook("c1", "link"))
    await hook(commentHook("c2", "link otra vez"))
    expect(ig.sent).toHaveLength(1)
    const statuses = (await db.query<{ status: string }>(`select status from comment_events order by created_at`)).map((r) => r.status)
    expect(statuses).toEqual(["replied", "ignored"])
  })

  it("a tap from someone else or a repeated tap does not advance the run", async () => {
    await setup(db)
    await hook(commentHook("c1", "link"))
    const payload = postbackPayload(ig.sent[0].message)
    await hook(tapHook("otra", payload, "t1"))
    expect(ig.sent).toHaveLength(1)
    await hook(tapHook("u1", payload, "t2"))
    await hook(tapHook("u1", payload, "t3")) // repeated: the run already moved on
    expect(ig.sent).toHaveLength(2)
  })

  it("draft automation → does not reply", async () => {
    await setup(db, { status: "draft" })
    await hook(commentHook("c1", "link"))
    expect(ig.sent).toHaveLength(0)
  })

  it("24 h window closed → does not send and the run expires", async () => {
    await setup(db)
    follows = false
    await hook(commentHook("c1", "link"))
    deps.now = () => new Date(Date.now() + 25 * 3600_000)
    await hook(tapHook("u1", postbackPayload(ig.sent[0].message), "t1"))
    expect(ig.sent).toHaveLength(1)
    const [run] = await db.query(`select status, error from flow_runs`)
    expect(run.status).toBe("expired")
  })

  describe("skip comments already answered", () => {
    const skipOn = (automationId: string) => db.query(`update automations set skip_replied = true where id = $1`, [automationId])

    it("on: a comment the account already answered is skipped; one it did not answer gets the DM", async () => {
      const { automationId } = await setup(db)
      await skipOn(automationId)
      ig.existing.c1 = [{ id: "x1", from: { id: "otro", username: "alguien_mas" } }, { id: "x2", from: { id: IG_ID, username: "micuenta" } }]
      ig.existing.c2 = [{ id: "x3", from: { id: "otro", username: "alguien_mas" } }]
      ig.existing.c3 = [{ id: "x4", username: "MiCuenta" }]
      await hook(commentHook("c1", "link", "u1"))
      await hook(commentHook("c2", "link", "u2"))
      await hook(commentHook("c3", "link", "u3"))
      expect(ig.sent.map((s) => s.recipient)).toEqual([{ comment_id: "c2" }])
      const runs = await db.query(
        `select ce.comment_id, ce.status ce_status, r.status, r.error->>'message' why
         from flow_runs r join comment_events ce on ce.id = r.comment_event_id order by ce.comment_id`,
      )
      expect(runs).toEqual([
        { comment_id: "c1", ce_status: "ignored", status: "cancelled", why: "the comment was already answered" },
        { comment_id: "c2", ce_status: "replied", status: "waiting", why: null },
        { comment_id: "c3", ce_status: "ignored", status: "cancelled", why: "the comment was already answered" },
      ])
      // skipped comments never took a turn in the line
      const [{ n }] = await db.query<{ n: number }>(`select count(*)::int n from send_log`)
      expect(n).toBe(1)
    })

    it("off, the default: it replies even if the account already answered, without asking Instagram", async () => {
      await setup(db)
      ig.existing.c1 = [{ id: "x1", from: { id: IG_ID } }]
      await hook(commentHook("c1", "link"))
      expect(ig.sent).toHaveLength(1)
      expect(ig.repliesRead).toEqual([])
    })

    it("on: if the replies cannot be read, it sends as usual", async () => {
      const { automationId } = await setup(db)
      await skipOn(automationId)
      ig.existing.c1 = "fail"
      await hook(commentHook("c1", "link"))
      expect(ig.sent).toHaveLength(1)
    })

    it("on: a message sent by hand from the inbox after the comment counts as answered, a note does not", async () => {
      const { automationId, accountId } = await setup(db)
      await skipOn(automationId)
      let clock = new Date()
      deps.now = () => clock
      ig.failures.push(new IgError("The rate limit has exceeded", 400, 4))
      await hook(commentHook("c1", "link", "u1"))
      await hook(commentHook("c2", "link", "u2"))
      const contact = async (igsid: string) =>
        (await db.query<{ id: string }>(`select id from contacts where ig_account_id = $1 and igsid = $2`, [accountId, igsid]))[0].id
      await db.query(`insert into messages (contact_id, direction, kind, body, sent_by) values ($1, 'out', 'text', '"hola"', 'human')`, [
        await contact("u1"),
      ])
      await db.query(`insert into messages (contact_id, direction, kind, body, sent_by) values ($1, 'out', 'note', '"nota"', 'human')`, [
        await contact("u2"),
      ])
      clock = new Date(clock.getTime() + 4 * 60_000)
      await resumeDueRuns(deps)
      expect(ig.sent.map((s) => s.recipient)).toEqual([{ comment_id: "c2" }])
    })

    it("on: works for runs already waiting, and a skipped probe gives the pause back so the next one probes right away", async () => {
      const { automationId } = await setup(db)
      let clock = new Date()
      deps.now = () => clock
      ig.failures.push(new IgError("The rate limit has exceeded", 400, 4))
      for (let i = 1; i <= 3; i++) await hook(commentHook(`c${i}`, "link", `u${i}`))
      expect(ig.sent).toHaveLength(0)
      // while they wait, the account answers c1 by hand and turns the switch on
      ig.existing.c1 = [{ id: "x1", from: { id: IG_ID } }]
      await skipOn(automationId)
      clock = new Date(clock.getTime() + 4 * 60_000)
      await resumeDueRuns(deps)
      expect(ig.sent.map((s) => s.recipient)).toEqual([{ comment_id: "c2" }, { comment_id: "c3" }])
      const [r1] = await db.query(
        `select r.status from flow_runs r join comment_events ce on ce.id = r.comment_event_id where ce.comment_id = 'c1'`,
      )
      expect(r1.status).toBe("cancelled")
    })
  })

  it("a payload with an unexpected shape breaks nothing", async () => {
    await setup(db)
    await hook(tapHook("u1", "cualquier-cosa", "t1"))
    await hook(tapHook("u1", payloadFor("00000000-0000-0000-0000-000000000000", "yes"), "t2"))
    expect(ig.sent).toHaveLength(0)
    const [{ failed }] = await db.query<{ failed: number }>(`select count(*)::int failed from webhook_events where status = 'failed'`)
    expect(failed).toBe(0)
  })
})

describe("priority: a post's own automation beats a global one", () => {
  let db: Db
  let ig: ReturnType<typeof fakeInstagram>
  let deps: EngineDeps
  let accountId: string

  type Auto = {
    name: string
    scope?: "any" | "specific" | "next"
    media?: string[]
    words?: string[]
    exclude?: string[]
    status?: "live" | "stopped" | "draft"
  }

  /** An automation whose first DM says its name, so the test can tell which one ran. */
  async function auto({ name, scope = "any", media = [], words = [], exclude = [], status = "live" }: Auto) {
    const graph = commentToDmGraph({
      opening: name,
      openingButton: "Sí",
      followPrompt: "Seguime",
      followedButton: "Listo",
      linkText: "Link",
      links: [{ title: "Abrir", url: "https://example.com" }],
    })
    const [a] = await db.query<{ id: string }>(
      `insert into automations (ig_account_id, name, status) values ($1, $2, $3) returning id`,
      [accountId, name, status],
    )
    const [v] = await db.query<{ id: string }>(`insert into automation_versions (automation_id, version, graph) values ($1, 1, $2) returning id`, [
      a.id,
      JSON.stringify(graph),
    ])
    await db.query(`update automations set live_version_id = $2 where id = $1`, [a.id, v.id])
    await db.query(
      `insert into triggers (automation_id, ig_account_id, type, post_scope, media_id, media_ids, keywords_include, keywords_exclude,
         match, is_active, armed_at)
       values ($1, $2, 'comment', $3, $4, $5, $6, $7, $8, $9, now() - interval '1 day')`,
      [
        a.id,
        accountId,
        scope,
        scope === "next" ? media[0] ?? null : null,
        scope === "specific" ? media : [],
        words,
        exclude,
        words.length ? "contains" : "any",
        status === "live",
      ],
    )
    // created_at apart, so "the oldest" is unambiguous
    await new Promise((r) => setTimeout(r, 5))
  }

  beforeEach(async () => {
    db = await openDb({ pgliteDir: "memory://", url: "" })
    ig = fakeInstagram(() => true)
    deps = { db, ig: ig.ig, encKey: KEY }
    const [u] = await db.query<{ id: string }>(`insert into users (email, password_hash) values ('yo@x.com', 'x') returning id`)
    const [acc] = await db.query<{ id: string }>(
      `insert into ig_accounts (user_id, ig_user_id, username, access_token_enc, token_expires_at)
       values ($1, $2, 'micuenta', $3, now() + interval '50 days') returning id`,
      [u.id, IG_ID, encrypt("token-de-prueba", KEY)],
    )
    accountId = acc.id
  })

  async function hook(body: unknown) {
    await ingest(db, toIngestItems(body))
    await processPending(deps)
  }
  const openings = () => ig.sent.map((s) => textOf(s.message))

  it("1. same keyword on the post: only the post's flow runs, even if the global one is older", async () => {
    await auto({ name: "Global", words: ["link"] })
    await auto({ name: "Reel A", scope: "specific", media: ["reelA"], words: ["link"] })
    await hook(commentHook("c1", "link", "u1", "reelA"))
    expect(openings()).toEqual(["Reel A"])
    const runs = await db.query(`select count(*)::int n from flow_runs`)
    expect(runs[0].n).toBe(1)
  })

  it("1. a repeated comment on the post does not fall back to the global one: still a single DM", async () => {
    await auto({ name: "Global", words: ["link"] })
    await auto({ name: "Reel A", scope: "specific", media: ["reelA"], words: ["link"] })
    await hook(commentHook("c1", "link", "u1", "reelA"))
    await hook(commentHook("c2", "link otra vez", "u1", "reelA"))
    expect(openings()).toEqual(["Reel A"])
  })

  it("1. also for a next-post automation once its post is assigned", async () => {
    await auto({ name: "Global", words: ["link"] })
    await auto({ name: "Próximo", scope: "next", media: ["reelN"], words: ["link"] })
    await hook(commentHook("c1", "link", "u1", "reelN"))
    expect(openings()).toEqual(["Próximo"])
  })

  it("2. on a post with its own automation, a keyword only the global one has fires the global one", async () => {
    await auto({ name: "Global", words: ["link"] })
    await auto({ name: "Reel A", scope: "specific", media: ["reelA"], words: ["guia"] })
    await hook(commentHook("c1", "pásame el link", "u1", "reelA"))
    await hook(commentHook("c2", "la guía", "u2", "reelA"))
    expect(openings()).toEqual(["Global", "Reel A"])
  })

  it("2. a blocking word of the post's automation lets the global one reply", async () => {
    await auto({ name: "Global", words: ["link"] })
    await auto({ name: "Reel A", scope: "specific", media: ["reelA"], words: ["link"], exclude: ["precio"] })
    await hook(commentHook("c1", "link y precio", "u1", "reelA"))
    expect(openings()).toEqual(["Global"])
  })

  it("3. on posts without their own automation the global one works as before", async () => {
    await auto({ name: "Global", words: ["link"] })
    await auto({ name: "Reel A", scope: "specific", media: ["reelA"], words: ["link"] })
    await hook(commentHook("c1", "link", "u1", "otroPost"))
    await hook(commentHook("c2", "LINK", "u2", "reelB"))
    expect(openings()).toEqual(["Global", "Global"])
  })

  it("4. priority uses the same comparison as firing: case, accents, punctuation and whole words", async () => {
    await auto({ name: "Global", words: ["guia"] })
    await auto({ name: "Reel A", scope: "specific", media: ["reelA"], words: ["Guía"] })
    await hook(commentHook("c1", "¡Pásame la GUÍA, porfa!", "u1", "reelA"))
    await hook(commentHook("c2", "  guia  ", "u2", "reelA"))
    await hook(commentHook("c3", "guiado", "u3", "reelA"))
    expect(openings()).toEqual(["Reel A", "Reel A"])
  })

  it("4. a post's automation for any comment also beats a global one with keywords", async () => {
    await auto({ name: "Global", words: ["link"] })
    await auto({ name: "Reel A", scope: "specific", media: ["reelA"] })
    await hook(commentHook("c1", "link", "u1", "reelA"))
    expect(openings()).toEqual(["Reel A"])
  })

  it("4. among global ones, keywords still beat any comment, and then the oldest", async () => {
    await auto({ name: "Cualquiera" })
    await auto({ name: "Global 1", words: ["link"] })
    await auto({ name: "Global 2", words: ["link"] })
    await hook(commentHook("c1", "link", "u1", "post1"))
    await hook(commentHook("c2", "hola", "u2", "post1"))
    expect(openings()).toEqual(["Global 1", "Cualquiera"])
  })

  it("5. a paused or unpublished post automation does not block the global one", async () => {
    await auto({ name: "Global", words: ["link"] })
    await auto({ name: "Pausada", scope: "specific", media: ["reelA"], words: ["link"], status: "stopped" })
    await auto({ name: "Borrador", scope: "specific", media: ["reelB"], words: ["link"], status: "draft" })
    await hook(commentHook("c1", "link", "u1", "reelA"))
    await hook(commentHook("c2", "link", "u2", "reelB"))
    expect(openings()).toEqual(["Global", "Global"])
  })

  it("5. a live automation whose trigger is turned off does not block the global one", async () => {
    await auto({ name: "Global", words: ["link"] })
    await auto({ name: "Reel A", scope: "specific", media: ["reelA"], words: ["link"] })
    await db.query(`update triggers t set is_active = false from automations a where a.id = t.automation_id and a.name = 'Reel A'`)
    await hook(commentHook("c1", "link", "u1", "reelA"))
    expect(openings()).toEqual(["Global"])
  })
})

const dmHook = (from: string, text: string, mid: string) => ({
  object: "instagram",
  entry: [{ id: IG_ID, time: 1, messaging: [{ sender: { id: from }, recipient: { id: IG_ID }, timestamp: 1, message: { mid, text } }] }],
})

describe("DM keyword", () => {
  let db: Db
  let follows: boolean
  let ig: ReturnType<typeof fakeInstagram>
  let deps: EngineDeps

  beforeEach(async () => {
    db = await openDb({ pgliteDir: "memory://", url: "" })
    follows = true
    ig = fakeInstagram(() => follows)
    deps = { db, ig: ig.ig, encKey: KEY }
  })

  async function hook(body: unknown) {
    await ingest(db, toIngestItems(body))
    await processPending(deps)
  }

  async function withDm() {
    const s = await setup(db)
    await db.query(
      `insert into triggers (automation_id, ig_account_id, type, keywords_include, keywords_exclude, match, is_active)
       values ($1, $2, 'dm_keyword', '{link}', '{precio}', 'contains', true)`,
      [s.automationId, s.accountId],
    )
    return s
  }

  const steps = async () => (await db.query<{ step: string }>(`select step from automation_events order by id`)).map((r) => r.step)

  it("a DM with the word skips the opening and, if they follow, gets the link as a normal DM", async () => {
    await withDm()
    await hook(dmHook("u1", "Hola! me pasas el LINK?", "d1"))
    expect(ig.sent).toHaveLength(1)
    expect(ig.sent[0].recipient).toEqual({ id: "u1" })
    expect(textOf(ig.sent[0].message)).toBe("Acá está")
    const [run] = await db.query(`select status, vars from flow_runs`)
    expect(run).toMatchObject({ status: "done", vars: { source: "dm", dm_sent: true } })
    expect(await steps()).toEqual(["triggered", "followed", "dm_sent", "link_sent"])
    // a DM is not a private reply: it does not use the private reply cap
    const [{ n }] = await db.query<{ n: number }>(`select count(*)::int n from send_log`)
    expect(n).toBe(0)
  })

  it("if they do not follow, asks to follow, and Following sends the link", async () => {
    await withDm()
    follows = false
    await hook(dmHook("u1", "link", "d1"))
    expect(textOf(ig.sent[0].message)).toBe("Seguime primero")
    follows = true
    await hook(tapHook("u1", postbackPayload(ig.sent[0].message), "t1"))
    expect(ig.sent).toHaveLength(2)
    expect(textOf(ig.sent[1].message)).toBe("Acá está")
  })

  it("without the word, with a blocked word or without the checkbox, it only saves the message", async () => {
    const s = await withDm()
    await hook(dmHook("u1", "hola, cómo estás?", "d1"))
    await hook(dmHook("u2", "link y precio?", "d2"))
    await db.query(`delete from triggers where automation_id = $1 and type = 'dm_keyword'`, [s.automationId])
    await hook(dmHook("u3", "link", "d3"))
    expect(ig.sent).toHaveLength(0)
    const [{ n }] = await db.query<{ n: number }>(`select count(*)::int n from messages where direction = 'in'`)
    expect(n).toBe(3)
  })

  it("the same word again within 10 minutes, or the same webhook twice, does not repeat the flow", async () => {
    await withDm()
    await hook(dmHook("u1", "link", "d1"))
    await hook(dmHook("u1", "link", "d1"))
    await hook(dmHook("u1", "LINK!!", "d2"))
    expect(ig.sent).toHaveLength(1)
    const [{ n }] = await db.query<{ n: number }>(`select count(*)::int n from flow_runs`)
    expect(n).toBe(1)
  })

  it("at most 5 a day per person", async () => {
    await withDm()
    for (let i = 0; i < 7; i++) {
      await hook(dmHook("u1", "link", `d${i}`))
      await db.query(`update flow_runs set started_at = started_at - interval '11 minutes'`)
    }
    expect(ig.sent).toHaveLength(5)
  })

  it("a stopped automation does not answer by DM", async () => {
    const s = await withDm()
    await db.query(`update automations set status = 'stopped' where id = $1`, [s.automationId])
    await hook(dmHook("u1", "link", "d1"))
    expect(ig.sent).toHaveLength(0)
  })

  it("a run of a comment waiting for the tap gives way to the DM, with no double message", async () => {
    await withDm()
    await hook(commentHook("c1", "link"))
    expect(ig.sent).toHaveLength(1)
    await hook(dmHook("u1", "link", "d1"))
    expect(ig.sent).toHaveLength(2)
    expect(textOf(ig.sent[1].message)).toBe("Acá está")
    const runs = await db.query<{ status: string }>(`select status from flow_runs order by started_at, id`)
    expect(runs.map((r) => r.status).sort()).toEqual(["cancelled", "done"])
    // the old button no longer does anything
    await hook(tapHook("u1", postbackPayload(ig.sent[0].message), "t1"))
    expect(ig.sent).toHaveLength(2)
  })

  const owner = async () => (await db.query<{ id: string }>(`select id from users limit 1`))[0].id

  /** A comment held by Meta's limit: it waits in the queue without a private reply. */
  async function heldComment(id: string, text: string, from = "u1", media = "media1") {
    ig.failures.push(new IgError("The rate limit has exceeded", 400, 4))
    await hook(commentHook(id, text, from, media))
    // with the pause already on, Meta is not called: the failure must not reach the next send
    ig.failures.length = 0
  }

  it("a DM with the word answers the earlier comment still in the queue and takes it out", async () => {
    const variantes = ["¡Te escribí por privado!", "Revisa tus mensajes"]
    const s = await withDm()
    await db.query(`update triggers set public_replies = $2 where automation_id = $1 and type = 'comment'`, [s.automationId, variantes])
    deps.now = () => new Date()
    await heldComment("c1", "quiero el link")
    expect(ig.sent).toHaveLength(0)
    expect(await queueCount(db, await owner())).toBe(1)

    await hook(dmHook("u1", "link", "d1"))
    // the flow goes by DM, and the comment gets one of the replies
    expect(ig.sent.map((m) => m.recipient)).toEqual([{ id: "u1" }])
    expect(textOf(ig.sent[0].message)).toBe("Acá está")
    expect(ig.replies).toHaveLength(1)
    expect(ig.replies[0].commentId).toBe("c1")
    expect(variantes).toContain(ig.replies[0].text)
    const [ce] = await db.query<{ status: string; public_reply_id: string; error: { via_dm?: string } }>(
      `select status, public_reply_id, error from comment_events`,
    )
    expect(ce).toMatchObject({ status: "replied", public_reply_id: "r1" })
    expect(ce.error.via_dm).toBeTruthy()
    expect(await queueCount(db, await owner())).toBe(0)
    expect(await steps()).toContain("public_replied")

    // when Meta lets private replies through again, that comment gets nothing more
    deps.now = () => new Date(Date.now() + 2 * 3600_000)
    await resumeDueRuns(deps)
    expect(ig.sent).toHaveLength(1)
    // and a new comment from the same person on that post is still ignored
    await hook(commentHook("c2", "link otra vez"))
    expect(ig.sent).toHaveLength(1)
    expect(ig.replies).toHaveLength(1)
  })

  it("with public replies off it uses the texts saved in the automation; with none, it only takes it out of the queue", async () => {
    const s = await withDm()
    await db.query(`update automations set wizard = $2 where id = $1`, [
      s.automationId,
      JSON.stringify({ publicReplies: { on: false, texts: ["Te lo mandé por DM 💌", " "] } }),
    ])
    await heldComment("c1", "link")
    await hook(dmHook("u1", "link", "d1"))
    expect(ig.replies).toEqual([{ commentId: "c1", text: "Te lo mandé por DM 💌" }])

    await db.query(`update automations set wizard = '{}' where id = $1`, [s.automationId])
    await heldComment("c2", "link", "u2")
    await hook(dmHook("u2", "link", "d2"))
    expect(ig.replies).toHaveLength(1)
    expect(await queueCount(db, await owner())).toBe(0)
  })

  it("only DM, or a comment with another word, works as before", async () => {
    const s = await withDm()
    // another automation with its own word, whose comment waits in the queue
    const [{ live_version_id }] = await db.query<{ live_version_id: string }>(`select live_version_id from automations where id = $1`, [s.automationId])
    const [other] = await db.query<{ id: string }>(
      `insert into automations (ig_account_id, name, status, live_version_id) values ($1, 'Otra', 'live', $2) returning id`,
      [s.accountId, live_version_id],
    )
    await db.query(
      `insert into triggers (automation_id, ig_account_id, type, post_scope, keywords_include, keywords_exclude, match, is_active, public_replies)
       values ($1, $2, 'comment', 'any', '{guia}', '{}', 'contains', true, '{Listo}')`,
      [other.id, s.accountId],
    )
    await heldComment("c1", "la guia porfa")
    await hook(dmHook("u1", "link", "d1"))
    expect(ig.sent.map((m) => m.recipient)).toEqual([{ id: "u1" }])
    expect(ig.replies).toHaveLength(0)
    const [ce] = await db.query(`select status from comment_events`)
    expect(ce.status).toBe("matched")
    expect(await queueCount(db, await owner())).toBe(1)
  })
})

describe("Meta signature", () => {
  it("accepts the right signature and rejects the rest", () => {
    const body = '{"object":"instagram"}'
    const sig = "sha256=" + createHmac("sha256", "secreto").update(body).digest("hex")
    expect(verifyMetaSignature(body, sig, "secreto")).toBe(true)
    expect(verifyMetaSignature(body + " ", sig, "secreto")).toBe(false)
    expect(verifyMetaSignature(body, sig, "otro")).toBe(false)
    expect(verifyMetaSignature(body, null, "secreto")).toBe(false)
  })
})

describe("keywords", () => {
  it("normalizes case, accents and punctuation, and matches whole words", () => {
    expect(matchesKeyword("Pasame el LINK!!", "link")).toBe(true)
    expect(matchesKeyword("quiero info 🙏", "INFO")).toBe(true)
    expect(matchesKeyword("Guía", "guia")).toBe(true)
    expect(matchesKeyword("linkedin", "link")).toBe(false)
    expect(matchesKeyword("precio del curso", "precio del curso")).toBe(true)
  })

  it("accepts a typo only in short texts and long enough words", () => {
    for (const t of ["sierre", "Cierrre!", "ceirre", "cirre", "cierra", "cierre por favor"]) expect(almostMatchesKeyword(t, "CIERRE")).toBe(true)
    for (const t of ["equipos", "quipo", "eqipo"]) expect(almostMatchesKeyword(t, "EQUIPO")).toBe(true)
    for (const t of ["gion", "guin", "giuon"]) expect(almostMatchesKeyword(t, "GUION")).toBe(true)
    for (const t of ["cierto", "tiene", "claro", "🔥", ""]) expect(almostMatchesKeyword(t, "CIERRE")).toBe(false)
    expect(almostMatchesKeyword("unión", "GUION")).toBe(false)
    expect(almostMatchesKeyword("mi", "IA")).toBe(false)
    expect(almostMatchesKeyword("el hermano sierra la puerta", "CIERRE")).toBe(false)
  })
})
