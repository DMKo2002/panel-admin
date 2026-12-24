import { NextRequest, NextResponse } from 'next/server'
import { createClient } from '@/lib/supabase/server'
import { createServiceClient } from '@/lib/supabase/service'

// Deshace un ajuste masivo de precios: vuelve cada precio al valor anterior
// guardado en price_adjustments (ver función undo_price_adjustment).
export async function POST(req: NextRequest) {
  const supabase = await createClient()
  const { data: { user } } = await supabase.auth.getUser()
  if (!user) return NextResponse.json({ error: 'No autenticado' }, { status: 401 })

  const { data: _userRows } = await supabase.from('users').select('tenant_id').eq('id', user.id).limit(1)
  const tenantId = _userRows?.[0]?.tenant_id
  if (!tenantId) return NextResponse.json({ error: 'Sin tenant' }, { status: 403 })

  const body = await req.json().catch(() => null)
  const logId = typeof body?.logId === 'string' ? body.logId : ''
  if (!logId) return NextResponse.json({ error: 'logId requerido' }, { status: 400 })

  const service = createServiceClient()
  const { data, error } = await service.rpc('undo_price_adjustment', { p_tenant_id: tenantId, p_log_id: logId })
  if (error) return NextResponse.json({ error: error.message }, { status: 400 })
  return NextResponse.json(data)
}
