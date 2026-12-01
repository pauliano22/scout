// GET /api/cron/recover-abandoned — CRON_SECRET-protected.
// Finds signup sessions that never reached 'complete' and marks them for
// recovery sequence. Returns count of recoveries processed.

import { NextRequest, NextResponse } from 'next/server'
import { createClient as createServiceClient } from '@supabase/supabase-js'

export const dynamic = 'force-dynamic'
export const maxDuration = 120

function authorized(req: NextRequest): boolean {
  const secret = process.env.CRON_SECRET
  if (!secret) return false
  return req.headers.get('authorization') === `Bearer ${secret}` ||
         req.headers.get('x-cron-secret') === secret
}

// PostgREST caps a response at 1000 rows and puts .in() filters in the URL, so
// both reads below must be paged/chunked — an unchunked .in() over every session
// overflowed the request-header limit (400 "Request Header Or Cookie Too Large")
// on every run from at least 2026-11-18.
const PAGE = 1000
const IN_CHUNK = 100

function chunks<T>(arr: T[], size = IN_CHUNK): T[][] {
  const out: T[][] = []
  for (let i = 0; i < arr.length; i += size) out.push(arr.slice(i, i + size))
  return out
}

async function selectIn<T>(
  build: (ids: string[]) => PromiseLike<{ data: T[] | null; error: any }>,
  ids: string[],
): Promise<{ data: T[]; error: any }> {
  const data: T[] = []
  for (const part of chunks(ids)) {
    const { data: rows, error } = await build(part)
    if (error) return { data, error }
    data.push(...(rows ?? []))
  }
  return { data, error: null }
}

export async function GET(request: NextRequest) {
  if (!authorized(request)) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
  }

  const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL
  const serviceRoleKey = process.env.SUPABASE_SERVICE_ROLE_KEY
  if (!supabaseUrl || !serviceRoleKey) {
    return NextResponse.json({ error: 'Server misconfigured: missing Supabase credentials' }, { status: 500 })
  }

  const supabase = createServiceClient(supabaseUrl, serviceRoleKey)

  try {
    // Find sessions that started signup but never reached 'complete'
    // and don't already have a recovery_sent record.
    //
    // Strategy: get all sessions with at least one event, then filter out
    // those that have hit 'complete'. Remaining sessions are "abandoned" —
    // but only once their newest event is over an hour old, so someone
    // mid-signup when the cron fires isn't flagged.
    const allSessions: { session_id: string; created_at: string }[] = []
    let sessionError: any = null
    for (let from = 0; ; from += PAGE) {
      const { data, error } = await supabase
        .from('signup_events')
        .select('session_id, created_at')
        .order('created_at', { ascending: true })
        .range(from, from + PAGE - 1)
      if (error) { sessionError = error; break }
      allSessions.push(...(data ?? []))
      if (!data || data.length < PAGE) break
    }

    if (sessionError) {
      console.error('[recover-abandoned] session fetch error:', sessionError)
      return NextResponse.json({ error: 'Failed to query sessions' }, { status: 500 })
    }

    const cutoff = Date.now() - 60 * 60 * 1000
    const latestBySession = new Map<string, number>()
    for (const row of allSessions) {
      const ts = new Date(row.created_at).getTime()
      if (ts > (latestBySession.get(row.session_id) ?? 0)) {
        latestBySession.set(row.session_id, ts)
      }
    }
    const sessionSet = new Set<string>()
    for (const [sessionId, latest] of latestBySession) {
      if (latest < cutoff) sessionSet.add(sessionId)
    }

    if (sessionSet.size === 0) {
      return NextResponse.json({ processed: 0 })
    }

    // Find which of these sessions reached 'complete'
    const { data: completed, error: completedError } = await selectIn<{ session_id: string }>(
      (ids) => supabase.from('signup_events').select('session_id').eq('step', 'complete').in('session_id', ids),
      Array.from(sessionSet),
    )

    if (completedError) {
      console.error('[recover-abandoned] completed fetch error:', completedError)
      return NextResponse.json({ error: 'Failed to query completed sessions' }, { status: 500 })
    }

    const completedSessions = new Set(completed.map((r) => r.session_id))
    const abandonedSessions = Array.from(sessionSet).filter((s) => !completedSessions.has(s))

    if (abandonedSessions.length === 0) {
      return NextResponse.json({ processed: 0 })
    }

    // Check which abandoned sessions already have a recovery entry
    const { data: existingRecoveries, error: existingError } = await selectIn<{ session_id: string }>(
      (ids) => supabase.from('abandoned_registrations').select('session_id').in('session_id', ids),
      abandonedSessions,
    )
    if (existingError) {
      // Without this list every abandoned session would be re-inserted as new.
      console.error('[recover-abandoned] existing recoveries fetch error:', existingError)
      return NextResponse.json({ error: 'Failed to query existing recoveries' }, { status: 500 })
    }

    const alreadyTracked = new Set(existingRecoveries.map((r) => r.session_id))
    const newAbandoned = abandonedSessions.filter((s) => !alreadyTracked.has(s))

    if (newAbandoned.length === 0) {
      return NextResponse.json({ processed: 0 })
    }

    // Get last event info for each abandoned session (to extract email if available)
    // Chunks are disjoint by session, so per-session newest-first order holds.
    const { data: lastEvents, error: lastEventsError } = await selectIn<{ session_id: string; step: string; metadata: unknown }>(
      (ids) => supabase.from('signup_events').select('session_id, step, metadata')
        .in('session_id', ids).order('created_at', { ascending: false }),
      newAbandoned,
    )
    if (lastEventsError) {
      console.error('[recover-abandoned] last events fetch error:', lastEventsError)
      return NextResponse.json({ error: 'Failed to query session events' }, { status: 500 })
    }

    // Build recovery records grouped by session. last_step = the most recent
    // event, but the email comes from the most recent event that CARRIES one —
    // a trailing diagnostic (submit_blocked/auth_error, migration 068) has no
    // email and must not shadow the submit event's real address.
    const lastStepBySession = new Map<string, string>()
    const emailBySession = new Map<string, string>()
    for (const event of lastEvents) {
      if (!lastStepBySession.has(event.session_id)) lastStepBySession.set(event.session_id, event.step)
      if (!emailBySession.has(event.session_id)) {
        const meta = (event.metadata ?? {}) as Record<string, unknown>
        if (typeof meta.email === 'string' && meta.email) emailBySession.set(event.session_id, meta.email)
      }
    }

    const recoveryRecords: Array<{
      email: string
      session_id: string
      last_step: string
      recovery_sent_at: string
    }> = Array.from(lastStepBySession.entries()).map(([session_id, last_step]) => ({
      email: emailBySession.get(session_id) ?? `${session_id}@unknown.scout`,
      session_id,
      last_step,
      recovery_sent_at: new Date().toISOString(),
    }))

    if (recoveryRecords.length > 0) {
      const { error: insertError } = await supabase
        .from('abandoned_registrations')
        .insert(recoveryRecords)

      if (insertError) {
        console.error('[recover-abandoned] insert error:', insertError)
        return NextResponse.json({ error: 'Failed to insert recovery records' }, { status: 500 })
      }
    }

    return NextResponse.json({ processed: recoveryRecords.length })
  } catch (e: any) {
    console.error('[recover-abandoned] error:', e?.message ?? e)
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 })
  }
}
