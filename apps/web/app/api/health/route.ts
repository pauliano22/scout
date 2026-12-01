// GET /api/health — public uptime probe.
//
// Checks the dependencies the product actually needs: Supabase (DB), Anthropic
// (drafts, résumé parsing, plans, enrichment) and OpenAI (search embeddings).
// The AI checks make a tiny real request, because a valid key on an org with no
// credits still fails every real call (the Aug and Oct–Nov 2026 outages). They
// are cached per instance so this public endpoint can't be used to run up cost.

import { NextResponse } from 'next/server'
import { createClient as createServiceClient } from '@supabase/supabase-js'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

interface CheckResult {
  status: 'ok' | 'error' | 'skipped'
  error?: string
}

const AI_CHECK_TTL_MS = 10 * 60 * 1000
const TIMEOUT_MS = 8000
const aiCache = new Map<string, { at: number; result: CheckResult }>()

async function cached(name: string, fn: () => Promise<CheckResult>): Promise<CheckResult> {
  const hit = aiCache.get(name)
  if (hit && Date.now() - hit.at < AI_CHECK_TTL_MS) return hit.result
  const result = await fn()
  aiCache.set(name, { at: Date.now(), result })
  return result
}

// Provider error bodies can be long; keep the useful part only.
function short(msg: string): string {
  return msg.length > 200 ? msg.slice(0, 200) + '…' : msg
}

async function providerError(res: Response): Promise<string> {
  const body = await res.text().catch(() => '')
  try {
    const parsed = JSON.parse(body)
    return short(`${res.status}: ${parsed?.error?.message ?? body}`)
  } catch {
    return short(`${res.status}: ${body}`)
  }
}

async function checkSupabase(): Promise<CheckResult> {
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY
  if (!url || !key) return { status: 'error', error: 'Supabase env vars missing' }
  try {
    const db = createServiceClient(url, key, { auth: { persistSession: false } })
    const { error } = await db.from('profiles').select('id', { head: true }).limit(1)
    return error ? { status: 'error', error: short(error.message) } : { status: 'ok' }
  } catch (err: any) {
    return { status: 'error', error: short(err?.message || 'Unknown Supabase error') }
  }
}

async function checkAnthropic(): Promise<CheckResult> {
  const key = process.env.ANTHROPIC_API_KEY
  if (!key) return { status: 'error', error: 'ANTHROPIC_API_KEY not configured' }
  try {
    const res = await fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers: { 'x-api-key': key, 'anthropic-version': '2023-06-01', 'content-type': 'application/json' },
      body: JSON.stringify({
        model: 'claude-haiku-4-5-20251001',
        max_tokens: 1,
        messages: [{ role: 'user', content: 'ping' }],
      }),
      signal: AbortSignal.timeout(TIMEOUT_MS),
      cache: 'no-store',
    })
    return res.ok ? { status: 'ok' } : { status: 'error', error: await providerError(res) }
  } catch (err: any) {
    return { status: 'error', error: short(err?.message || 'Anthropic request failed') }
  }
}

async function checkOpenAI(): Promise<CheckResult> {
  const key = process.env.OPENAI_API_KEY
  if (!key) return { status: 'error', error: 'OPENAI_API_KEY not configured' }
  try {
    const res = await fetch('https://api.openai.com/v1/embeddings', {
      method: 'POST',
      headers: { Authorization: `Bearer ${key}`, 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'text-embedding-3-small', input: 'ping' }),
      signal: AbortSignal.timeout(TIMEOUT_MS),
      cache: 'no-store',
    })
    return res.ok ? { status: 'ok' } : { status: 'error', error: await providerError(res) }
  } catch (err: any) {
    return { status: 'error', error: short(err?.message || 'OpenAI request failed') }
  }
}

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type, Authorization',
}

export async function GET() {
  const [supabase, anthropic, openai] = await Promise.all([
    checkSupabase(),
    cached('anthropic', checkAnthropic),
    cached('openai', checkOpenAI),
  ])

  const details = { supabase, anthropic, openai }
  const checks = Object.fromEntries(Object.entries(details).map(([k, v]) => [k, v.status]))
  const allOk = Object.values(details).every((c) => c.status !== 'error')

  return NextResponse.json(
    { status: allOk ? 'ok' : 'degraded', checks, details, uptime: process.uptime() },
    { status: allOk ? 200 : 503, headers: { ...CORS, 'Cache-Control': 'no-store' } },
  )
}

export async function OPTIONS() {
  return NextResponse.json({}, { headers: CORS })
}
