// Secrets and Instagram app details. Each one comes first from its environment
// variable and, if missing, from the database. That way a new installation works
// without setting anything in Vercel: secrets are generated the first time and the
// Instagram app is set up from the dashboard, in Connect your accounts.

import { randomBytes } from "node:crypto"
import { getDb } from "./db"
import { decrypt, encrypt } from "./crypto"

const g = globalThis as unknown as { __cfg?: Map<string, Promise<string>> }
const memo = (g.__cfg ??= new Map<string, Promise<string>>())

/** Reads a secret from app_settings or creates it. Two functions at once end up with the same one. */
function generated(key: string, make: () => string): Promise<string> {
  let p = memo.get(key)
  if (!p) {
    p = (async () => {
      const db = await getDb()
      await db.query(`insert into app_settings (key, value) values ($1, $2) on conflict (key) do nothing`, [key, make()])
      const [r] = await db.query<{ value: string }>(`select value from app_settings where key = $1`, [key])
      return r.value
    })().catch((e) => {
      memo.delete(key)
      throw e
    })
    memo.set(key, p)
  }
  return p
}

export const secrets = {
  /** Signs the session cookie and the OAuth state. */
  session: async () => process.env.SESSION_SECRET || generated("secret_session", () => randomBytes(32).toString("base64url")),
  /** Encrypts the Instagram tokens stored in the database: 32 bytes in base64. */
  tokenEncKey: async () => process.env.TOKEN_ENC_KEY || generated("secret_token_key", () => randomBytes(32).toString("base64")),
  /** What goes in the webhook Verify token field in Meta. */
  webhookVerify: async () =>
    process.env.WEBHOOK_VERIFY_TOKEN?.trim() || generated("secret_webhook_verify", () => `fchat-${randomBytes(12).toString("hex")}`),
}

/**
 * How accounts are connected:
 * - "unified": Instagram API with Facebook Login for Business, the Unified Login. Meta app ID
 *   and secret plus a login configuration ID. What Meta recommends for new apps.
 * - "instagram": Instagram API with Instagram Login. Instagram app ID and secret. Installations
 *   set up before FChat 1.2 use it and keep working as they are.
 */
export type IgLoginMode = "instagram" | "unified"

export type IgAppConfig = { appId: string; appSecret: string; source: "env" | "panel"; mode: IgLoginMode; configId?: string }

function unifiedFromEnv(): IgAppConfig | null {
  // FB_CONFIG_ID is the name this fork used before 1.2; there the IG_APP_* variables hold the Meta app
  const old = process.env.FB_CONFIG_ID?.trim()
  const id = process.env.META_APP_ID?.trim() || (old && process.env.IG_APP_ID?.trim())
  const secret = process.env.META_APP_SECRET?.trim() || (old && process.env.IG_APP_SECRET?.trim())
  const configId = process.env.META_CONFIG_ID?.trim() || old
  return id && secret && configId ? { appId: id, appSecret: secret, source: "env", mode: "unified", configId } : null
}

function instagramFromEnv(): IgAppConfig | null {
  const id = process.env.IG_APP_ID?.trim()
  const secret = process.env.IG_APP_SECRET?.trim()
  return id && secret ? { appId: id, appSecret: secret, source: "env", mode: "instagram" } : null
}

async function appFromPanel(): Promise<IgAppConfig | null> {
  const db = await getDb()
  const rows = await db.query<{ key: string; value: string }>(
    `select key, value from app_settings where key in ('ig_app_id', 'ig_app_secret_enc', 'ig_config_id')`,
  )
  const get = (k: string) => rows.find((r) => r.key === k)?.value
  const appId = get("ig_app_id")
  const enc = get("ig_app_secret_enc")
  if (!appId || !enc) return null
  const configId = get("ig_config_id") || process.env.FB_CONFIG_ID?.trim()
  const appSecret = decrypt(Buffer.from(enc, "base64"), await secrets.tokenEncKey())
  return configId ? { appId, appSecret, source: "panel", mode: "unified", configId } : { appId, appSecret, source: "panel", mode: "instagram" }
}

/**
 * The app accounts are connected with, or null if it has not been set yet. Environment
 * variables win: META_APP_ID, META_APP_SECRET and META_CONFIG_ID for Unified Login, then
 * IG_APP_ID and IG_APP_SECRET for Instagram Login. Without them, what was pasted in the dashboard.
 */
export async function igApp(): Promise<IgAppConfig | null> {
  return unifiedFromEnv() ?? instagramFromEnv() ?? appFromPanel()
}

/**
 * Every app secret this installation knows. Meta signs each webhook with the secret of the
 * app it comes from, and an installation that moved from Instagram Login to Unified Login
 * may still get notifications signed with the old one.
 */
export async function webhookSecrets(): Promise<string[]> {
  const panel = await appFromPanel().catch(() => null)
  const all = [unifiedFromEnv()?.appSecret, instagramFromEnv()?.appSecret, panel?.appSecret]
  return [...new Set(all.filter((s): s is string => !!s))]
}

/** Saves the app pasted in the dashboard. With a configuration ID it is Unified Login; without one, Instagram Login. */
export async function saveIgApp(appId: string, appSecret: string, configId?: string) {
  const db = await getDb()
  const enc = encrypt(appSecret, await secrets.tokenEncKey()).toString("base64")
  await db.tx(async (q) => {
    for (const [key, value] of [
      ["ig_app_id", appId],
      ["ig_app_secret_enc", enc],
      ...(configId ? [["ig_config_id", configId]] : []),
    ]) {
      await q.query(
        `insert into app_settings (key, value) values ($1, $2)
         on conflict (key) do update set value = excluded.value, updated_at = now()`,
        [key, value],
      )
    }
    if (!configId) await q.query(`delete from app_settings where key = 'ig_config_id'`)
  })
}

export async function getSetting(key: string): Promise<{ value: string; updated_at: Date } | null> {
  const [r] = await (await getDb()).query<{ value: string; updated_at: Date }>(`select value, updated_at from app_settings where key = $1`, [key])
  return r ?? null
}

export async function setSetting(key: string, value: string) {
  await (await getDb()).query(
    `insert into app_settings (key, value) values ($1, $2)
     on conflict (key) do update set value = excluded.value, updated_at = now()`,
    [key, value],
  )
}
