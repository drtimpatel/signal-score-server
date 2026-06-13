// Signal Score — back office.
//
// A small server that does the three things the browser app cannot do on its own:
//   1. Sends signal reminders as real push notifications, even when the app is
//      closed (delivered by the phone/desktop, with a one-tap "Done" button).
//   2. Records a "Done" tap straight from the notification — filling the streak
//      with zero active logging.
//   3. Sends emails (e.g. a welcome note) — active once an email API key is set.
//
// Storage is a single JSON file (store.json) — no database to set up.
// Push keys (VAPID) are generated automatically on first run.

import express from 'express'
import cors from 'cors'
import webpush from 'web-push'
import fs from 'fs'
import path from 'path'
import { fileURLToPath } from 'url'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const PORT = process.env.PORT || 4000

// DATA_DIR lets the host keep data on a persistent disk that survives restarts
// and redeploys. Defaults to the app folder for local development.
const DATA_DIR = process.env.DATA_DIR || __dirname
try { fs.mkdirSync(DATA_DIR, { recursive: true }) } catch { /* already exists */ }
const STORE_PATH = path.join(DATA_DIR, 'store.json')
const VAPID_PATH = path.join(DATA_DIR, 'vapid.json')

// ── Persistent store (plain JSON file) ──────────────────────────────────────
function loadStore() {
  try {
    return JSON.parse(fs.readFileSync(STORE_PATH, 'utf8'))
  } catch {
    return { subscribers: {} } // { [id]: { subscription, email, schedule, interval, tzOffset, progress, sentLog } }
  }
}
function saveStore(s) {
  fs.writeFileSync(STORE_PATH, JSON.stringify(s, null, 2))
}
let store = loadStore()

// ── Web Push keys (VAPID) — stable across restarts ───────────────────────────
// Priority: explicit env vars → persisted file → generate + persist. Keeping
// them stable matters: if the keys change, existing phone subscriptions break.
function loadOrCreateVapid() {
  if (process.env.VAPID_PUBLIC_KEY && process.env.VAPID_PRIVATE_KEY) {
    return { publicKey: process.env.VAPID_PUBLIC_KEY, privateKey: process.env.VAPID_PRIVATE_KEY }
  }
  try {
    return JSON.parse(fs.readFileSync(VAPID_PATH, 'utf8'))
  } catch {
    const keys = webpush.generateVAPIDKeys()
    try { fs.writeFileSync(VAPID_PATH, JSON.stringify(keys, null, 2)) } catch { /* read-only fs */ }
    console.log('Generated new VAPID keys → vapid.json')
    return keys
  }
}
const vapid = loadOrCreateVapid()
webpush.setVapidDetails(
  process.env.VAPID_SUBJECT || 'mailto:hello@signalmedicine.co',
  vapid.publicKey,
  vapid.privateKey,
)

// ── Helpers ─────────────────────────────────────────────────────────────────
// Stable id for a subscription (its endpoint is unique per device/browser).
function subId(subscription) {
  const e = subscription?.endpoint || ''
  let h = 0
  for (let i = 0; i < e.length; i++) h = (h * 31 + e.charCodeAt(i)) | 0
  return 'sub_' + Math.abs(h).toString(36)
}

// User-local "minutes since midnight" and date string, given their tz offset
// (Date.getTimezoneOffset() in minutes, as the browser reports it).
function userClock(tzOffset = 0) {
  const utcMs = Date.now()
  const localMs = utcMs - tzOffset * 60 * 1000
  const d = new Date(localMs)
  const minutes = d.getUTCHours() * 60 + d.getUTCMinutes()
  const date = d.toISOString().slice(0, 10) // YYYY-MM-DD in user-local terms
  const weekday = d.getUTCDay() // 0 = Sun … 6 = Sat
  return { minutes, date, weekday }
}

async function sendPush(sub, payload) {
  try {
    await webpush.sendNotification(sub.subscription, JSON.stringify(payload))
    return true
  } catch (err) {
    // 404/410 mean the subscription is dead — drop it.
    if (err.statusCode === 404 || err.statusCode === 410) {
      delete store.subscribers[sub.id]
      saveStore(store)
    }
    console.warn('push failed:', err.statusCode || err.message)
    return false
  }
}

// ── Email (activates when an API key is present) ─────────────────────────────
// Uses Resend's simple HTTP API. Set RESEND_API_KEY + EMAIL_FROM to go live.
async function sendEmail(to, subject, html) {
  const key = process.env.RESEND_API_KEY
  const from = process.env.EMAIL_FROM || 'Signal Score <onboarding@resend.dev>'
  if (!key) {
    console.log(`[email not sent — no RESEND_API_KEY] would send "${subject}" to ${to}`)
    return { sent: false, reason: 'no_api_key' }
  }
  try {
    const res = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ from, to, subject, html }),
    })
    const ok = res.ok
    return { sent: ok, status: res.status }
  } catch (err) {
    console.warn('email failed:', err.message)
    return { sent: false, reason: err.message }
  }
}

// ── HTTP API ────────────────────────────────────────────────────────────────
const app = express()
app.use(cors())
app.use(express.json({ limit: '256kb' }))

app.get('/api/health', (_req, res) => res.json({ ok: true, subscribers: Object.keys(store.subscribers).length }))

// The browser needs the public key to register for push.
app.get('/api/vapid-public-key', (_req, res) => res.json({ key: vapid.publicKey }))

// Register a device for reminders. Body carries the precomputed daily schedule
// (the browser already knows each nudge's time/title/body), plus the optional
// hourly movement interval, the email, and the timezone offset.
app.post('/api/subscribe', (req, res) => {
  const { subscription, email, schedule = [], interval = null, tzOffset = 0, apiBase = '' } = req.body || {}
  if (!subscription?.endpoint) return res.status(400).json({ error: 'missing subscription' })
  const id = subId(subscription)
  const existing = store.subscribers[id] || {}
  store.subscribers[id] = {
    id,
    subscription,
    email: email ?? existing.email ?? null,
    schedule,
    interval,
    tzOffset,
    apiBase, // where the "Done" button posts back to
    progress: existing.progress || {}, // { date: [signalIds] }
    sentLog: existing.sentLog || {}, // { dateKey: true } to avoid duplicate sends
  }
  saveStore(store)
  res.json({ ok: true, id })
})

// Record a "Done" tap (called by the service worker from the notification).
app.post('/api/confirm', (req, res) => {
  const { id, signal, date } = req.body || {}
  const sub = store.subscribers[id]
  if (!sub) return res.status(404).json({ error: 'unknown subscriber' })
  const day = date || userClock(sub.tzOffset).date
  const list = sub.progress[day] || []
  if (!list.includes(signal)) list.push(signal)
  sub.progress[day] = list
  saveStore(store)
  res.json({ ok: true, progress: sub.progress })
})

// The app reads back the streak (including Done taps made while it was closed).
app.get('/api/progress', (req, res) => {
  const sub = store.subscribers[req.query.id]
  res.json({ progress: sub?.progress || {} })
})

// Fire one reminder immediately — used to prove the pipe works end to end.
app.post('/api/test-notification', async (req, res) => {
  const sub = store.subscribers[req.body?.id]
  if (!sub) return res.status(404).json({ error: 'unknown subscriber' })
  const { date } = userClock(sub.tzOffset)
  const ok = await sendPush(sub, {
    title: 'Signal Score reminder',
    body: 'This is a test. Tap “Done” to fill today’s streak.',
    signal: sub.schedule?.[0]?.signal || 'light',
    date,
    id: sub.id,
    apiBase: req.body?.apiBase || '',
  })
  res.json({ ok })
})

// Send the welcome email (no-op with a friendly log until a key is configured).
app.post('/api/welcome-email', async (req, res) => {
  const { email, score } = req.body || {}
  if (!email) return res.status(400).json({ error: 'missing email' })
  const html = `
    <div style="font-family:Arial,sans-serif;background:#061026;color:#FCFCFC;padding:32px;border-radius:12px">
      <h1 style="color:#00F0C8;margin:0 0 12px">Your Signal Score is ${score ?? ''}</h1>
      <p style="color:#A8B8C8;line-height:1.6">Your dashboard, restoration plan, and daily signal reminders are ready.
      This score reflects how completely your daily environment is delivering the biological signals your body evolved to receive.</p>
      <p style="color:#A8B8C8">— Dr Tim Patel, Signal Medicine</p>
    </div>`
  const result = await sendEmail(email, `Your Signal Score is ${score ?? 'ready'}`, html)
  res.json(result)
})

// ── Reminder scheduler ───────────────────────────────────────────────────────
// Every 30s, check each subscriber's local clock and fire any nudge whose time
// has just arrived (within a 1-minute window), once per day per nudge.
const intervalNudgeWindowMin = 60 // hourly
setInterval(async () => {
  for (const sub of Object.values(store.subscribers)) {
    const { minutes, date, weekday } = userClock(sub.tzOffset)

    // Fixed daily reminders.
    for (const item of sub.schedule || []) {
      if (Math.abs(minutes - item.time) > 0) continue // exact-minute match
      const key = `${date}:${item.signal}:${item.time}`
      if (sub.sentLog[key]) continue
      sub.sentLog[key] = true
      saveStore(store)
      await sendPush(sub, {
        title: item.title,
        body: item.body || '',
        signal: item.signal,
        date,
        id: sub.id,
        apiBase: sub.apiBase || '',
      })
    }

    // Hourly movement interval, within working hours.
    const iv = sub.interval
    if (iv?.enabled) {
      const inHours = minutes >= iv.startMin && minutes <= iv.endMin
      const isWeekend = weekday === 0 || weekday === 6
      const dayAllowed = iv.weekends || !isWeekend
      const onTheHour = minutes % intervalNudgeWindowMin === iv.startMin % intervalNudgeWindowMin
      if (inHours && dayAllowed && onTheHour) {
        const key = `${date}:interval:${minutes}`
        if (!sub.sentLog[key]) {
          sub.sentLog[key] = true
          saveStore(store)
          await sendPush(sub, {
            title: iv.title || 'Stand and move. 5 minutes.',
            body: iv.body || '',
            signal: 'movement',
            date,
            id: sub.id,
            apiBase: sub.apiBase || '',
          })
        }
      }
    }
  }
}, 30 * 1000)

// Trim the sent-log nightly so it doesn't grow forever.
setInterval(() => {
  const cutoff = new Date(Date.now() - 3 * 86400000).toISOString().slice(0, 10)
  for (const sub of Object.values(store.subscribers)) {
    for (const key of Object.keys(sub.sentLog)) {
      if (key.slice(0, 10) < cutoff) delete sub.sentLog[key]
    }
  }
  saveStore(store)
}, 6 * 3600 * 1000)

app.listen(PORT, () => {
  console.log(`Signal Score back office running on http://localhost:${PORT}`)
  console.log(`Email sending: ${process.env.RESEND_API_KEY ? 'LIVE' : 'OFF (set RESEND_API_KEY to enable)'}`)
})
