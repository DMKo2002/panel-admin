import { NextRequest, NextResponse } from 'next/server'
import { createClient } from '@/lib/supabase/server'
import { createServiceClient } from '@/lib/supabase/service'

// Ajuste masivo de precios por porcentaje (Productos > "Ajustar precios").
// dryRun: true  -> solo calcula el resumen (cantidad de productos/precios y ejemplos).
// dryRun: false -> aplica en una sola transacción y guarda el precio anterior
//                  en price_adjustments para poder deshacer (ver función adjust_prices).
export async function POST(req: NextRequest) {
  const supabase = await createClient()
  const { data: { user } } = await supabase.auth.getUser()
  if (!user) return NextResponse.json({ error: 'No autenticado' }, { status: 401 })

  const { data: _userRows } = await supabase.from('users').select('tenant_id').eq('id', user.id).limit(1)
  const tenantId = _userRows?.[0]?.tenant_id
  if (!tenantId) return NextResponse.json({ error: 'Sin tenant' }, { status: 403 })

  const body = await req.json().catch(() => null)
  const productIds: string[] = Array.isArray(body?.productIds) ? body.productIds : []
  const percent = Number(body?.percent)
  const types: string[] = (Array.isArray(body?.types) ? body.types : []).filter((t: string) => t === 'retail' || t === 'wholesale')
  const roundTo = [1, 10, 100, 1000].includes(Number(body?.roundTo)) ? Number(body.roundTo) : 1
  const dryRun = body?.dryRun !== false

  if (productIds.length === 0) return NextResponse.json({ error: 'No hay productos para ajustar' }, { status: 400 })
  if (!Number.isFinite(percent) || percent === 0) return NextResponse.json({ error: 'Ingresá un porcentaje distinto de 0' }, { status: 400 })
  if (types.length === 0) return NextResponse.json({ error: 'Elegí minorista y/o mayorista' }, { status: 400 })

  const service = createServiceClient()
  const { data, error } = await service.rpc('adjust_prices', {
    p_tenant_id: tenantId,
    p_product_ids: productIds,
    p_percent: percent,
    p_types: types,
    p_round: roundTo,
    p_dry_run: dryRun,
    p_user: user.id,
  })
  if (error) return NextResponse.json({ error: error.message }, { status: 400 })
  return NextResponse.json(data)
}
