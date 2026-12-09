import { NextResponse, type NextRequest } from 'next/server'
import { createClient } from '@supabase/supabase-js'
import { getCallerAccess } from '@/lib/serverAccess'
import { canAccessModule } from '@/lib/modules'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'
export const maxDuration = 60

const TZ = '+04:00'
const LOG_BATCH_SIZE = 1000
const DEVICE_PAGE_SIZE = 2000
const DEVICE_BATCH_SIZE = 500

function master() {
  return createClient(
    process.env.NEXT_PUBLIC_MASTER_SUPABASE_URL!,
    process.env.MASTER_SUPABASE_SERVICE_ROLE_KEY!,
    { auth: { autoRefreshToken: false, persistSession: false } }
  )
}

function isDate(value: string) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false
  const parsed = new Date(`${value}T00:00:00Z`)
  return !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value
}

export async function GET(request: NextRequest) {
  const access = await getCallerAccess(request)
  if (!access.ok) return NextResponse.json({ error: access.error }, { status: access.status })
  if (!canAccessModule(access.modules, 'stock-master')) {
    return NextResponse.json({ error: 'Forbidden' }, { status: 403 })
  }

  const params = new URL(request.url).searchParams
  const fromDate = params.get('from') || ''
  const toDate = params.get('to') || ''
  if (!isDate(fromDate) || !isDate(toDate) || fromDate > toDate) {
    return NextResponse.json({ error: 'Provide a valid date range with From on or before To.' }, { status: 400 })
  }

  const from = new Date(`${fromDate}T00:00:00${TZ}`)
  const to = new Date(new Date(`${toDate}T00:00:00${TZ}`).getTime() + 86_400_000)
  const offset = Number(params.get('offset') || 0)
  if (!Number.isSafeInteger(offset) || offset < 0) {
    return NextResponse.json({ error: 'Invalid export page.' }, { status: 400 })
  }

  const db = master()
  const pushedAt = new Map<string, string>()
  const exportedLogs = []
  let logOffset = offset
  let done = false

  while (!done && pushedAt.size < DEVICE_PAGE_SIZE) {
    const { data: batch, error: logError } = await db.from('drfone_push_log')
      .select('id,created_at,status,dry_run,received,inserted,updated,skipped_older,rejected,error,source_ip,imeis')
      .gte('created_at', from.toISOString())
      .lt('created_at', to.toISOString())
      .order('created_at', { ascending: false })
      .order('id', { ascending: false })
      .range(logOffset, logOffset + LOG_BATCH_SIZE - 1)

    if (logError) {
      console.error('drfone pushes export: log read failed', logError.message)
      return NextResponse.json({ error: 'Could not load push history for export.' }, { status: 500 })
    }

    let processed = 0
    for (const log of batch || []) {
      const newImeis = log.status === 200 && !log.dry_run
        ? (log.imeis || []).filter((imei: string) => !pushedAt.has(imei))
        : []
      if (pushedAt.size > 0 && pushedAt.size + newImeis.length > DEVICE_PAGE_SIZE) break

      processed++
      exportedLogs.push(log)
      if (log.status === 200 && !log.dry_run) {
        for (const imei of log.imeis || []) {
          if (!pushedAt.has(imei)) pushedAt.set(imei, log.created_at)
        }
      }
      if (pushedAt.size >= DEVICE_PAGE_SIZE) break
    }

    logOffset += processed
    if (processed < (batch?.length || 0)) break
    done = !batch || (batch.length < LOG_BATCH_SIZE)
  }

  const imeis = [...pushedAt.keys()]
  const columns = 'imei,imei2,model_no,model,gb,color,carrier,serial,firmware,version,os,fail,pass,wipe,fmi,jailbreak,region_code,battery_serial,battery_health,design_capacity,current_capacity,cycle_count,mdm_lock,grade,tester_name,test_time,sim_lock,customer_name,invoice_no,comments,created_at'
  const chunks = []
  for (let offset = 0; offset < imeis.length; offset += DEVICE_BATCH_SIZE) {
    chunks.push(imeis.slice(offset, offset + DEVICE_BATCH_SIZE))
  }
  const results = await Promise.all(
    chunks.map(chunk => db.from('device_master').select(columns).in('imei', chunk))
  )

  const failedResult = results.find(result => result.error)
  if (failedResult?.error) {
    console.error('drfone pushes export: device read failed', failedResult.error.message)
    return NextResponse.json({ error: 'Could not load device details for export.' }, { status: 500 })
  }

  const details = []
  for (const device of results.flatMap(result => result.data || [])) {
    const pushedAtForDevice = pushedAt.get(device.imei)
    if (!pushedAtForDevice) continue
    details.push({
      ...device,
      pushed_at: pushedAtForDevice,
      is_new: Math.abs(new Date(device.created_at).getTime() - new Date(pushedAtForDevice).getTime()) < 120_000,
      is_test: /0{8,}/.test(device.imei) || /^ABCDEFGH/i.test(String(device.serial || '')),
    })
  }

  details.sort((a, b) => String(b.pushed_at).localeCompare(String(a.pushed_at)))
  return NextResponse.json({
    nextOffset: logOffset,
    done,
    devices: details,
    logs: exportedLogs,
  })
}
