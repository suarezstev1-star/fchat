// Client for the Instagram API. It speaks both logins Meta offers:
// - Instagram Login: tokens that start with IG, calls to graph.instagram.com.
// - Unified Login, Facebook Login for Business: tokens that start with EAA, calls to
//   graph.facebook.com. It is what Meta recommends for new apps.
// The host is picked per token, so accounts connected with either login keep working side by side.
// The engine receives an InstagramClient: tests use a fake one.

export type IgMessage =
  | { text: string; quick_replies?: { content_type: "text"; title: string; payload: string }[] }
  | {
      attachment: {
        type: "template"
        payload: {
          template_type: "button"
          text: string
          buttons: ({ type: "postback"; title: string; payload: string } | { type: "web_url"; title: string; url: string })[]
        }
      }
    }

export type IgRecipient = { id: string } | { comment_id: string }

export type IgMediaItem = {
  id: string
  caption?: string
  media_type?: "IMAGE" | "VIDEO" | "CAROUSEL_ALBUM"
  media_product_type?: "FEED" | "REELS" | "STORY" | "AD"
  media_url?: string
  thumbnail_url?: string
  permalink?: string
  timestamp: string
}

export type IgProfile ={ username?: string; name?: string; is_user_follow_business?: boolean }

export class IgError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly code?: number,
    readonly body?: unknown,
    /** Minutes Meta says are left until it lets calls through again, when it says so. */
    readonly retryAfterMin?: number,
  ) {
    super(message)
  }
  /** 190 = expired or revoked token */
  get tokenInvalid() {
    return this.code === 190
  }
  /** Meta says the 24 h window is closed. Right after a tap it can still say so for a moment. */
  get outsideWindow() {
    return this.code === 10 && /outside of allowed window/i.test(this.message)
  }
  /** Meta usage limit: waiting fixes it, and every call made meanwhile wastes quota. */
  get rateLimited() {
    if (this.status === 429) return true
    if (this.code !== undefined && [4, 17, 32, 613].includes(this.code)) return true
    return /rate limit|request limit|too many/i.test(this.message)
  }
}

/** estimated_time_to_regain_access, in minutes, from Meta's usage headers. */
export function regainMinutes(headers: Headers): number | undefined {
  let max: number | undefined
  for (const name of ["x-business-use-case-usage", "x-app-usage"]) {
    const raw = headers.get(name)
    if (!raw) continue
    try {
      const walk = (v: unknown): void => {
        if (Array.isArray(v)) v.forEach(walk)
        else if (v && typeof v === "object") {
          for (const [k, x] of Object.entries(v)) {
            if (k === "estimated_time_to_regain_access" && typeof x === "number" && x > 0) max = Math.max(max ?? 0, x)
            else walk(x)
          }
        }
      }
      walk(JSON.parse(raw))
    } catch {
      // a header that is not JSON is ignored
    }
  }
  return max
}

export type IgCommentReply = { id: string; from?: { id?: string; username?: string }; username?: string }

/** A token from Facebook Login, Unified Login or a system user: they start with EAA. */
export function isFacebookToken(token: string): boolean {
  return token.startsWith("EAA")
}

/** Graph API host for a token: Facebook tokens only work on graph.facebook.com. */
export function graphHost(token: string): string {
  return isFacebookToken(token) ? "https://graph.facebook.com" : "https://graph.instagram.com"
}

/**
 * Seconds stored as the lifetime of a token that never expires: about 10 years, so the
 * worker never tries to renew it. Unified Login system-user tokens never expire by default.
 */
export const NEVER_EXPIRES_SEC = 10 * 365 * 86400

export type IgAccountInfo = {
  user_id: string
  username: string
  profile_picture_url?: string
  /** With Unified Login, the token of the Facebook Page linked to the account, when there is one. */
  token?: string
}

async function graphCall<T>(
  fetchImpl: typeof fetch,
  apiVersion: string,
  token: string,
  method: "GET" | "POST",
  path: string,
  params?: Record<string, string>,
  body?: unknown,
): Promise<T> {
  const url = new URL(`${graphHost(token)}/${apiVersion}/${path}`)
  for (const [k, v] of Object.entries(params ?? {})) url.searchParams.set(k, v)
  const res = await fetchImpl(url, {
    method,
    headers: { Authorization: `Bearer ${token}`, ...(body ? { "Content-Type": "application/json" } : {}) },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(20_000),
  })
  const json = (await res.json().catch(() => ({}))) as { error?: { message?: string; code?: number } }
  if (!res.ok || json.error) {
    throw new IgError(json.error?.message ?? `HTTP ${res.status}`, res.status, json.error?.code, json, regainMinutes(res.headers))
  }
  return json as T
}

type IgRef = { id: string; username?: string }

/**
 * Instagram accounts a Facebook token can act for. With a Unified Login system-user token
 * they are the ones chosen in the login dialog; with a Page token, the Page's account.
 * Meta documents messaging with Facebook Login using the token of the Page linked to the
 * Instagram account: if the token can list Pages, each account carries its Page's token.
 */
export async function facebookAccounts(apiVersion: string, token: string, fetchImpl: typeof fetch = fetch): Promise<IgAccountInfo[]> {
  const get = <T>(path: string, params: Record<string, string>) => graphCall<T>(fetchImpl, apiVersion, token, "GET", path, params)
  const pages = await get<{ data?: { id: string; access_token?: string; instagram_business_account?: IgRef }[] }>("me/accounts", {
    fields: "id,access_token,instagram_business_account{id,username}",
    limit: "100",
  })
    .then((r) => (r.data ?? []).filter((p) => p.instagram_business_account))
    .catch(() => [])
  const pageToken = new Map(pages.filter((p) => p.access_token).map((p) => [p.instagram_business_account!.id, p.access_token!]))

  let list: IgRef[]
  try {
    const r = await get<{ data?: IgRef[] }>("me/assigned_instagram_accounts", { fields: "id,username", limit: "100" })
    list = r.data ?? []
  } catch (e) {
    // a Page token has no assigned accounts: its Instagram account hangs from the Page
    const page = await get<{ instagram_business_account?: IgRef }>("me", { fields: "instagram_business_account{id,username}" }).catch(() => null)
    if (page?.instagram_business_account) list = [page.instagram_business_account]
    else if (pages.length) list = []
    else throw e
  }
  // accounts reachable only through a Page count too
  for (const p of pages) if (!list.some((a) => a.id === p.instagram_business_account!.id)) list.push(p.instagram_business_account!)

  const out: IgAccountInfo[] = []
  for (const a of list) {
    // the picture and, if missing, the username, from the account itself; not worth failing over
    const p = await get<{ username?: string; profile_picture_url?: string }>(a.id, { fields: "username,profile_picture_url" }).catch(
      () => ({}) as { username?: string; profile_picture_url?: string },
    )
    const username = a.username ?? p.username
    if (!username) continue
    const own = pageToken.get(a.id)
    out.push({
      user_id: a.id,
      username,
      ...(p.profile_picture_url ? { profile_picture_url: p.profile_picture_url } : {}),
      ...(own ? { token: own } : {}),
    })
  }
  return out
}

export interface InstagramClient {
  sendMessage(token: string, igUserId: string, recipient: IgRecipient, message: IgMessage): Promise<{ message_id: string }>
  replyToComment(token: string, commentId: string, text: string): Promise<{ id: string }>
  getCommentReplies(token: string, commentId: string): Promise<IgCommentReply[]>
  getProfile(token: string, igsid: string): Promise<IgProfile>
  getMedia(token: string, mediaId: string): Promise<IgMediaItem>
  listMedia(token: string, igUserId: string, after?: string): Promise<{ data: IgMediaItem[]; after?: string }>
  getMe(token: string): Promise<IgAccountInfo>
  subscribe(token: string, igUserId: string, fields: string[]): Promise<void>
  refreshToken(token: string): Promise<{ access_token: string; expires_in: number }>
}

export function httpInstagram(apiVersion: string, fetchImpl: typeof fetch = fetch): InstagramClient {
  const call = <T>(token: string, method: "GET" | "POST", path: string, params?: Record<string, string>, body?: unknown) =>
    graphCall<T>(fetchImpl, apiVersion, token, method, path, params, body)

  return {
    sendMessage: (token, igUserId, recipient, message) =>
      call(token, "POST", `${igUserId}/messages`, undefined, { recipient, message }),
    replyToComment: (token, commentId, text) => call(token, "POST", `${commentId}/replies`, { message: text }),
    getCommentReplies: async (token, commentId) => {
      const r = await call<{ data?: IgCommentReply[] }>(token, "GET", `${commentId}/replies`, { fields: "id,from,username", limit: "50" })
      return r.data ?? []
    },
    getProfile: (token, igsid) => call(token, "GET", igsid, { fields: "username,name,is_user_follow_business" }),
    getMedia: (token, mediaId) =>
      call(token, "GET", mediaId, { fields: "id,timestamp,caption,media_type,media_product_type,media_url,thumbnail_url,permalink" }),
    listMedia: async (token, igUserId, after) => {
      const r = await call<{ data: IgMediaItem[]; paging?: { cursors?: { after?: string }; next?: string } }>(token, "GET", `${igUserId}/media`, {
        fields: "id,caption,media_type,media_product_type,media_url,thumbnail_url,permalink,timestamp",
        limit: "24",
        ...(after ? { after } : {}),
      })
      return { data: r.data ?? [], after: r.paging?.next ? r.paging.cursors?.after : undefined }
    },
    getMe: async (token) => {
      if (!isFacebookToken(token)) return call(token, "GET", "me", { fields: "user_id,username,profile_picture_url" })
      // with Unified Login, /me is the system user: the Instagram account is an assigned asset
      const [first] = await facebookAccounts(apiVersion, token, fetchImpl)
      if (!first) throw new IgError("the token has no Instagram account assigned", 400)
      return first
    },
    subscribe: async (token, igUserId, fields) => {
      try {
        await call(token, "POST", `${igUserId}/subscribed_apps`, { subscribed_fields: fields.join(",") })
      } catch (e) {
        if (!isFacebookToken(token)) throw e
        // With Facebook Login Meta documents the subscription on the Page linked to the account,
        // with its Page token, where /me is the Page. A system user's /me is not a Page: that fails too.
        const page = await call<{ id?: string; instagram_business_account?: { id: string } }>(token, "GET", "me", {
          fields: "id,instagram_business_account",
        }).catch(() => null)
        if (!page?.id || page.instagram_business_account?.id !== igUserId) throw e
        await call(token, "POST", `${page.id}/subscribed_apps`, { subscribed_fields: "feed" }).catch(() => {
          throw e
        })
      }
    },
    refreshToken: async (token) => {
      // Unified Login tokens are not renewed: system-user ones do not expire, the rest are reconnected
      if (isFacebookToken(token)) throw new IgError("Facebook Login tokens are not renewed: reconnect the account", 400)
      const url = new URL("https://graph.instagram.com/refresh_access_token")
      url.searchParams.set("grant_type", "ig_refresh_token")
      url.searchParams.set("access_token", token)
      const res = await fetchImpl(url, { signal: AbortSignal.timeout(20_000) })
      const json = (await res.json()) as { access_token?: string; expires_in?: number; error?: { message?: string; code?: number } }
      if (!res.ok || !json.access_token) throw new IgError(json.error?.message ?? "refresh failed", res.status, json.error?.code, json)
      return { access_token: json.access_token, expires_in: json.expires_in ?? 60 * 86400 }
    },
  }
}
