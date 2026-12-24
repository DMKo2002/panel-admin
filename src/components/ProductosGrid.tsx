'use client'

import { useState, useMemo } from 'react'
import { useRouter } from 'next/navigation'
import Link from 'next/link'
import Badge from '@/components/Badge'
import { createClient } from '@/lib/supabase/client'
import {
  Plus, ImageOff, Search, X, SlidersHorizontal, LayoutGrid, List, Trash2, CheckSquare, Square,
  ArrowUpDown, GripVertical, MoveVertical, ArrowUpToLine, ArrowDownToLine, Loader2, Check, Eye, EyeOff, Percent,
} from 'lucide-react'
import Select from '@/components/Select'

interface ProductItem {
  id: string
  name: string
  sku?: string
  active: boolean
  cover?: string | null
  retailPrice?: number
  wholesalePrice?: number
  compareAtPrice?: number
  totalStock: number
  colors: string[]
  category?: string
  // Todas las categorías del producto (principal + tabla puente product_categories).
  categoryIds: string[]
  // Orden manual del tenant — menor aparece primero. Ver "Editar orden" abajo.
  sortOrder: number
  // Peso total de las fotos del producto (bytes). weightKnown=false si alguna
  // foto es de antes de trackear el peso (size_bytes null) -> el numero es un piso.
  weightBytes: number
  weightKnown: boolean
  // Viene de los datos demo del template (ver DemoNotice).
  isDemo?: boolean
}

interface ProductosGridProps {
  products: ProductItem[]
  categories: { id: string; name: string; slug: string; parent_id: string | null }[]
  ignoreStock?: boolean
}

const formatPrice = (n: number) =>
  new Intl.NumberFormat('es-AR', { style: 'currency', currency: 'ARS', maximumFractionDigits: 0 }).format(n)

// '—' sin fotos, 'X MB' si se conoce el peso exacto de todas las fotos, 'X MB+'
// si alguna foto es vieja (sin size_bytes trackeado) y el numero es un piso, no el total.
function formatWeight(bytes: number, known: boolean): string {
  if (bytes <= 0) return '—'
  const mb = bytes / (1024 * 1024)
  const label = mb < 0.1 ? `${Math.round(bytes / 1024)} KB` : `${mb.toFixed(1)} MB`
  return known ? label : `${label}+`
}

async function deleteProduct(supabase: ReturnType<typeof createClient>, id: string) {
  const { data: variantRows } = await supabase.from('variants').select('id').eq('product_id', id)
  const variantIds = (variantRows ?? []).map((v: any) => v.id)
  if (variantIds.length > 0) {
    await supabase.from('price_rules').delete().in('variant_id', variantIds)
    await supabase.from('variants').delete().in('id', variantIds)
  }
  await supabase.from('product_images').delete().eq('product_id', id)
  await supabase.from('products').delete().eq('id', id)
}

interface PricePreview {
  log_id?: string
  product_count: number
  rule_count: number
  sample: { name: string; type: string; old_price: number; new_price: number }[]
}

const fmtARS = (n: number) => new Intl.NumberFormat('es-AR', { style: 'currency', currency: 'ARS', maximumFractionDigits: 0 }).format(n)

export default function ProductosGrid({ products, categories, ignoreStock = false }: ProductosGridProps) {
  const router = useRouter()
  const supabase = createClient()

  const [q, setQ] = useState('')
  // Filtro por categoría: se elige una categoría "raíz" (id) y entran ella + todas sus
  // subcategorías (a cualquier nivel). catExcluded permite destildar las que no se quieren.
  const [catFilter, setCatFilter] = useState('')
  const [catExcluded, setCatExcluded] = useState<Set<string>>(new Set())
  const [stockFilter, setStockFilter] = useState<'all' | 'sin_stock' | 'bajo' | 'ok'>('all')
  const [discountOnly, setDiscountOnly] = useState(false)
  const [statusFilter, setStatusFilter] = useState<'all' | 'active' | 'inactive'>('all')
  const [orden, setOrden] = useState<'reciente' | 'precio-asc' | 'precio-desc' | 'nombre' | 'stock-asc'>('reciente')
  const [showFilters, setShowFilters] = useState(false)
  const [view, setView] = useState<'grid' | 'list'>('grid')
  const [selected, setSelected] = useState<Set<string>>(new Set())
  const [deleting, setDeleting] = useState(false)
  const [confirmBulkDelete, setConfirmBulkDelete] = useState(false)
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null)
  // Habilitar / inhabilitar en lote: null = modal cerrado, true/false = acción a confirmar.
  const [confirmBulkActive, setConfirmBulkActive] = useState<boolean | null>(null)
  const [togglingActive, setTogglingActive] = useState(false)
  const [bulkError, setBulkError] = useState('')
  // Ajuste masivo de precios por porcentaje. Se aplica a los seleccionados o,
  // si no hay selección, a todos los productos que se ven con los filtros actuales.
  const [priceOpen, setPriceOpen] = useState(false)
  const [pricePercent, setPricePercent] = useState('')
  const [priceRetail, setPriceRetail] = useState(true)
  const [priceWholesale, setPriceWholesale] = useState(true)
  const [priceRound, setPriceRound] = useState(100)
  const [pricePreview, setPricePreview] = useState<PricePreview | null>(null)
  const [priceDone, setPriceDone] = useState<PricePreview | null>(null)
  const [priceBusy, setPriceBusy] = useState(false)
  const [priceError, setPriceError] = useState('')

  // ── Editar orden (drag & drop, estilo springboard de iOS) ──────────────────
  // Modo aparte: mientras está activo se ignoran búsqueda/filtros/orden y se
  // muestran TODOS los productos (activos e inactivos) en su sort_order
  // actual, para que arrastrar tenga sentido (vecinos reales, no de una
  // sublista filtrada). orderedList vive en estado propio, separado de
  // `products` (prop), y se resincroniza cada vez que se entra al modo.
  const [editingOrder, setEditingOrder] = useState(false)
  const [orderedList, setOrderedList] = useState<ProductItem[]>([])
  const [draggingId, setDraggingId] = useState<string | null>(null)
  const [moveMenuFor, setMoveMenuFor] = useState<string | null>(null)
  const [savingOrder, setSavingOrder] = useState(false)

  function startEditingOrder() {
    setOrderedList([...products].sort((a, b) => a.sortOrder - b.sortOrder))
    setEditingOrder(true)
  }

  function finishEditingOrder() {
    setEditingOrder(false)
    setMoveMenuFor(null)
    router.refresh()
  }

  async function persistOrder(list: ProductItem[]) {
    setSavingOrder(true)
    try {
      await Promise.all(
        list.map((p, i) => supabase.from('products').update({ sort_order: (i + 1) * 10 }).eq('id', p.id))
      )
    } finally {
      setSavingOrder(false)
    }
  }

  // Reordena en vivo mientras arrastrás por encima de otra tarjeta — así se
  // ve de entrada dónde va a quedar (estilo iOS: los íconos se corren solos
  // apenas pasás por arriba). No persiste todavía: eso pasa una sola vez al
  // soltar (commitDrag), para no spamear updates en cada dragover.
  function previewReorder(fromId: string, toId: string) {
    if (fromId === toId) return
    setOrderedList(prev => {
      const fromIdx = prev.findIndex(p => p.id === fromId)
      const toIdx = prev.findIndex(p => p.id === toId)
      if (fromIdx === -1 || toIdx === -1 || fromIdx === toIdx) return prev
      const next = [...prev]
      const [moved] = next.splice(fromIdx, 1)
      next.splice(toIdx, 0, moved)
      return next
    })
  }

  function commitDrag() {
    setDraggingId(null)
    persistOrder(orderedList)
  }

  function moveToEnd(id: string, position: 'top' | 'bottom') {
    setOrderedList(prev => {
      const next = prev.filter(p => p.id !== id)
      const moved = prev.find(p => p.id === id)
      if (!moved) return prev
      position === 'top' ? next.unshift(moved) : next.push(moved)
      persistOrder(next)
      return next
    })
    setMoveMenuFor(null)
  }

  // Árbol de la categoría elegida: [{cat, depth}] en orden (padre, hijos, nietos...).
  const catTree = useMemo(() => {
    if (!catFilter) return [] as { cat: (typeof categories)[number]; depth: number }[]
    const out: { cat: (typeof categories)[number]; depth: number }[] = []
    const walk = (id: string, depth: number) => {
      const cat = categories.find(c => c.id === id)
      if (!cat) return
      out.push({ cat, depth })
      categories.filter(c => c.parent_id === id).forEach(c => walk(c.id, depth + 1))
    }
    walk(catFilter, 0)
    return out
  }, [categories, catFilter])

  // Categorías efectivamente incluidas en el filtro (árbol menos las destildadas).
  const activeCatIds = useMemo(
    () => new Set(catTree.filter(t => !catExcluded.has(t.cat.id)).map(t => t.cat.id)),
    [catTree, catExcluded]
  )

  function chooseCategory(id: string) {
    setCatFilter(id)
    setCatExcluded(new Set())
  }

  function toggleCatExcluded(id: string) {
    setCatExcluded(prev => {
      const n = new Set(prev)
      n.has(id) ? n.delete(id) : n.add(id)
      return n
    })
  }

  const filtered = useMemo(() => {
    let list = [...products]
    if (q.trim()) {
      const term = q.toLowerCase()
      list = list.filter(p =>
        p.name.toLowerCase().includes(term) ||
        (p.sku != null && p.sku.toLowerCase().includes(term))
      )
    }
    if (catFilter) list = list.filter(p => p.categoryIds.some(id => activeCatIds.has(id)))
    if (statusFilter === 'active') list = list.filter(p => p.active)
    else if (statusFilter === 'inactive') list = list.filter(p => !p.active)
    if (stockFilter === 'sin_stock') list = list.filter(p => p.totalStock === 0)
    else if (stockFilter === 'bajo') list = list.filter(p => p.totalStock > 0 && p.totalStock <= 3)
    else if (stockFilter === 'ok') list = list.filter(p => p.totalStock > 3)
    if (discountOnly) list = list.filter(p => p.compareAtPrice && p.compareAtPrice > (p.retailPrice ?? 0))
    switch (orden) {
      case 'precio-asc': list.sort((a, b) => (a.retailPrice ?? 0) - (b.retailPrice ?? 0)); break
      case 'precio-desc': list.sort((a, b) => (b.retailPrice ?? 0) - (a.retailPrice ?? 0)); break
      case 'nombre': list.sort((a, b) => a.name.localeCompare(b.name, 'es')); break
      case 'stock-asc': list.sort((a, b) => a.totalStock - b.totalStock); break
    }
    return list
  }, [products, q, catFilter, activeCatIds, statusFilter, stockFilter, discountOnly, orden])

  const activeFilterCount = [
    catFilter,
    statusFilter !== 'all' ? statusFilter : '',
    stockFilter !== 'all' ? stockFilter : '',
    discountOnly ? 'discount' : '',
  ].filter(Boolean).length

  function clearFilters() {
    setCatFilter(''); setCatExcluded(new Set()); setStatusFilter('all'); setStockFilter('all'); setDiscountOnly(false); setOrden('reciente'); setQ('')
  }

  function toggleSelect(id: string) {
    setSelected(prev => {
      const n = new Set(prev)
      n.has(id) ? n.delete(id) : n.add(id)
      return n
    })
  }

  function toggleSelectAll() {
    if (selected.size === filtered.length && filtered.length > 0) {
      setSelected(new Set())
    } else {
      setSelected(new Set(filtered.map(p => p.id)))
    }
  }

  function handleDeleteSingle(id: string, e: React.MouseEvent) {
    e.preventDefault()
    e.stopPropagation()
    setConfirmDeleteId(id)
  }

  async function handleConfirmSingleDelete() {
    if (!confirmDeleteId) return
    setDeleting(true)
    try {
      await deleteProduct(supabase, confirmDeleteId)
      router.refresh()
    } catch { }
    setDeleting(false)
    setConfirmDeleteId(null)
  }

  async function handleBulkDelete() {
    setDeleting(true)
    try {
      for (const id of Array.from(selected)) {
        await deleteProduct(supabase, id)
      }
      setSelected(new Set())
      setConfirmBulkDelete(false)
      router.refresh()
    } catch { }
    setDeleting(false)
  }

  // Habilita o inhabilita todos los productos seleccionados de una sola vez.
  // Un solo UPDATE ... IN (ids) filtrado por tenant (la RLS ya lo garantiza,
  // el eq('tenant_id') es cinturón y tirantes). Solo toca `active` del producto,
  // no sus variantes, así al re-habilitar vuelve todo como estaba.
  async function handleBulkSetActive(active: boolean) {
    const ids = Array.from(selected)
    if (ids.length === 0) return
    setTogglingActive(true)
    setBulkError('')
    try {
      const { error } = await supabase.from('products').update({ active }).in('id', ids)
      if (error) throw error
      setSelected(new Set())
      setConfirmBulkActive(null)
      router.refresh()
    } catch (e: any) {
      setBulkError(e?.message ?? 'No se pudo actualizar. Probá de nuevo.')
    }
    setTogglingActive(false)
  }

  const priceTargetIds = selected.size > 0 ? Array.from(selected) : filtered.map(p => p.id)

  function openPriceModal() {
    setPricePercent(''); setPricePreview(null); setPriceDone(null); setPriceError('')
    setPriceOpen(true)
  }

  async function callAdjust(dryRun: boolean) {
    const percent = Number(pricePercent.replace(',', '.'))
    const types = [priceRetail && 'retail', priceWholesale && 'wholesale'].filter(Boolean)
    setPriceBusy(true); setPriceError('')
    try {
      const res = await fetch('/api/productos/ajustar-precios', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ productIds: priceTargetIds, percent, types, roundTo: priceRound, dryRun }),
      })
      const data = await res.json()
      if (!res.ok) throw new Error(data?.error ?? 'No se pudo calcular')
      if (dryRun) setPricePreview(data)
      else { setPriceDone(data); setPricePreview(null); router.refresh() }
    } catch (e: any) {
      setPriceError(e?.message ?? 'Error inesperado')
    }
    setPriceBusy(false)
  }

  async function undoAdjust() {
    if (!priceDone?.log_id) return
    setPriceBusy(true); setPriceError('')
    try {
      const res = await fetch('/api/productos/ajustar-precios/deshacer', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ logId: priceDone.log_id }),
      })
      const data = await res.json()
      if (!res.ok) throw new Error(data?.error ?? 'No se pudo deshacer')
      setPriceDone(null); setPriceOpen(false); router.refresh()
    } catch (e: any) {
      setPriceError(e?.message ?? 'Error inesperado')
    }
    setPriceBusy(false)
  }

  // Atajo: selecciona todos los productos que hoy se ven filtrados (p. ej. toda
  // la categoría "Verano") para después habilitarlos/inhabilitarlos con un click.
  const selectedActiveCount = useMemo(
    () => products.filter(p => selected.has(p.id) && p.active).length,
    [products, selected]
  )
  const selectedInactiveCount = selected.size - selectedActiveCount
  const catFilterName = categories.find(c => c.id === catFilter)?.name

  const EmptyState = () => (
    products.length === 0 ? (
      <div className="py-16 text-center">
        <p className="text-zinc-400 mb-4">Todavia no hay productos cargados</p>
        <Link href="/dashboard/productos/nuevo" className="btn-primary inline-flex">
          <Plus size={16} /> Crear primer producto
        </Link>
      </div>
    ) : (
      <div className="py-16 text-center">
        <p className="text-zinc-400 mb-2">No hay productos con los filtros aplicados</p>
        <button onClick={clearFilters} className="text-sm text-zinc-500 underline hover:text-zinc-700">Limpiar filtros</button>
      </div>
    )
  )

  return (
    <div>
      {/* Barra de busqueda y controles */}
      <div className="px-8 py-4 border-b border-zinc-200 bg-white flex flex-col gap-3">
        <div className="flex items-center gap-3">
          <div className="relative flex-1 max-w-sm">
            <Search size={15} className="absolute left-3 top-1/2 -translate-y-1/2 text-zinc-400" />
            <input
              type="text" value={q} onChange={e => setQ(e.target.value)}
              placeholder="Buscar por nombre o SKU..."
              className="w-full pl-9 pr-8 py-2 text-sm border border-zinc-200 rounded-lg focus:outline-none focus:border-zinc-400 transition-colors"
            />
            {q && (
              <button onClick={() => setQ('')} className="absolute right-2 top-1/2 -translate-y-1/2 text-zinc-400 hover:text-zinc-700">
                <X size={14} />
              </button>
            )}
          </div>

          <button
            onClick={() => setShowFilters(v => !v)}
            className={`flex items-center gap-1.5 px-3 py-2 text-sm border rounded-lg transition-colors ${showFilters || activeFilterCount > 0 ? 'border-zinc-900 bg-zinc-900 text-white' : 'border-zinc-200 text-zinc-600 hover:border-zinc-400'}`}
          >
            <SlidersHorizontal size={15} />
            Filtros
            {activeFilterCount > 0 && (
              <span className={`text-xs font-medium rounded-full px-1.5 ${showFilters || activeFilterCount > 0 ? 'bg-white text-zinc-900' : 'bg-zinc-800 text-white'}`}>
                {activeFilterCount}
              </span>
            )}
          </button>

          <Select
            value={orden} onChange={e => setOrden(e.target.value as any)}
            className="text-sm border border-zinc-200 rounded-lg px-3 py-2 focus:outline-none focus:border-zinc-400 transition-colors text-zinc-600 bg-white"
          >
            <option value="reciente">Orden manual</option>
            <option value="precio-asc">Precio arriba</option>
            <option value="precio-desc">Precio abajo</option>
            <option value="nombre">Nombre A-Z</option>
            <option value="stock-asc">Stock arriba</option>
          </Select>

          {/* Vista toggle */}
          <div className="flex items-center border border-zinc-200 rounded-lg overflow-hidden">
            <button
              onClick={() => setView('grid')}
              className={`p-2 transition-colors ${view === 'grid' ? 'bg-zinc-900 text-white' : 'text-zinc-400 hover:text-zinc-600 hover:bg-zinc-50'}`}
              title="Vista galeria"
            >
              <LayoutGrid size={15} />
            </button>
            <button
              onClick={() => setView('list')}
              className={`p-2 transition-colors ${view === 'list' ? 'bg-zinc-900 text-white' : 'text-zinc-400 hover:text-zinc-600 hover:bg-zinc-50'}`}
              title="Vista lista"
            >
              <List size={15} />
            </button>
          </div>

          <button
            onClick={startEditingOrder}
            className="flex items-center gap-1.5 px-3 py-2 text-sm border border-zinc-200 text-zinc-600 rounded-lg hover:border-zinc-400 transition-colors"
            title="Arrastrar para reordenar los productos en la tienda"
          >
            <ArrowUpDown size={15} />
            Editar orden
          </button>

          <button
            onClick={openPriceModal}
            disabled={priceTargetIds.length === 0}
            className="flex items-center gap-1.5 px-3 py-2 text-sm border border-zinc-200 text-zinc-600 rounded-lg hover:border-zinc-400 transition-colors disabled:opacity-50"
            title="Subir o bajar precios por porcentaje a los productos seleccionados o filtrados"
          >
            <Percent size={15} />
            Ajustar precios
          </button>

          <span className="text-sm text-zinc-400 ml-auto">{filtered.length} productos</span>

          {/* Bulk action bar */}
          {selected.size > 0 && (
            <>
              {selectedInactiveCount > 0 && (
                <button
                  onClick={() => setConfirmBulkActive(true)}
                  className="flex items-center gap-1.5 px-3 py-2 text-sm border border-emerald-200 text-emerald-700 rounded-lg hover:bg-emerald-50 transition-colors"
                >
                  <Eye size={14} />
                  Habilitar {selectedInactiveCount}
                </button>
              )}
              {selectedActiveCount > 0 && (
                <button
                  onClick={() => setConfirmBulkActive(false)}
                  className="flex items-center gap-1.5 px-3 py-2 text-sm border border-zinc-300 text-zinc-700 rounded-lg hover:bg-zinc-50 transition-colors"
                >
                  <EyeOff size={14} />
                  Inhabilitar {selectedActiveCount}
                </button>
              )}
            </>
          )}
          {selected.size > 0 && (
            <button
              onClick={() => setConfirmBulkDelete(true)}
              className="flex items-center gap-1.5 px-3 py-2 text-sm border border-red-200 text-red-500 rounded-lg hover:bg-red-50 transition-colors"
            >
              <Trash2 size={14} />
              Eliminar {selected.size} seleccionados
            </button>
          )}
        </div>

        {showFilters && (
          <div className="flex flex-wrap items-center gap-4 pt-1 pb-1">
            {categories.length > 0 && (
              <div className="flex items-center gap-2">
                <span className="text-xs text-zinc-500 font-medium uppercase tracking-wide">Categoria</span>
                <Select
                  value={catFilter} onChange={e => chooseCategory(e.target.value)}
                  className="text-sm border border-zinc-200 rounded-lg px-3 py-1.5 focus:outline-none focus:border-zinc-400 transition-colors text-zinc-600 bg-white"
                >
                  <option value="">Todas</option>
                  {(() => {
                    const rows: { id: string; label: string }[] = []
                    const walk = (parentId: string | null, depth: number) => {
                      categories.filter(c => (c.parent_id ?? null) === parentId).forEach(c => {
                        rows.push({ id: c.id, label: `${'\u00A0\u00A0\u00A0'.repeat(depth)}${depth > 0 ? '↳ ' : ''}${c.name}` })
                        walk(c.id, depth + 1)
                      })
                    }
                    walk(null, 0)
                    // Subcategorías cuyo padre está inactivo no cuelgan de ningún root: se agregan al final.
                    const seen = new Set(rows.map(r => r.id))
                    categories.filter(c => !seen.has(c.id)).forEach(c => rows.push({ id: c.id, label: c.name }))
                    return rows.map(r => <option key={r.id} value={r.id}>{r.label}</option>)
                  })()}
                </Select>
              </div>
            )}
            <div className="flex items-center gap-2">
              <span className="text-xs text-zinc-500 font-medium uppercase tracking-wide">Estado</span>
              <div className="flex gap-1">
                {([
                  { value: 'all', label: 'Todos' },
                  { value: 'active', label: 'Activos' },
                  { value: 'inactive', label: 'Inactivos' },
                ] as const).map(opt => (
                  <button key={opt.value} onClick={() => setStatusFilter(opt.value)} className={`text-xs px-2.5 py-1 rounded-full border transition-colors ${statusFilter === opt.value ? 'bg-zinc-900 text-white border-zinc-900' : 'border-zinc-200 text-zinc-600 hover:border-zinc-400'}`}>{opt.label}</button>
                ))}
              </div>
            </div>
            {/* Separador entre filtros Estado y Stock */}
            <span aria-hidden className="h-5 w-px bg-zinc-900 mx-2" />
            <div className="flex items-center gap-2">
              <span className="text-xs text-zinc-500 font-medium uppercase tracking-wide">Stock</span>
              <div className="flex gap-1">
                {([
                  { value: 'all', label: 'Todos' },
                  { value: 'sin_stock', label: 'Sin stock' },
                  { value: 'bajo', label: 'Stock bajo' },
                  { value: 'ok', label: 'OK' },
                ] as const).map(opt => (
                  <button key={opt.value} onClick={() => setStockFilter(opt.value)} className={`text-xs px-2.5 py-1 rounded-full border transition-colors ${stockFilter === opt.value ? 'bg-zinc-900 text-white border-zinc-900' : 'border-zinc-200 text-zinc-600 hover:border-zinc-400'}`}>{opt.label}</button>
                ))}
              </div>
            </div>
            <label className="flex items-center gap-2 cursor-pointer">
              <input type="checkbox" checked={discountOnly} onChange={e => setDiscountOnly(e.target.checked)} className="w-4 h-4 accent-zinc-900 rounded" />
              <span className="text-xs text-zinc-600">Solo en descuento</span>
            </label>
            {activeFilterCount > 0 && (
              <button onClick={clearFilters} className="text-xs text-zinc-400 hover:text-zinc-700 underline transition-colors ml-auto">Limpiar filtros</button>
            )}
          </div>
        )}

        {catFilter && catTree.length > 1 && (
          <div className="flex flex-wrap items-center gap-x-4 gap-y-2 pt-1">
            <span className="text-xs text-zinc-500 font-medium uppercase tracking-wide">Incluye</span>
            {catTree.map(({ cat, depth }) => {
              const checked = !catExcluded.has(cat.id)
              const count = products.filter(p => p.categoryIds.includes(cat.id)).length
              return (
                <label key={cat.id} className="flex items-center gap-1.5 cursor-pointer" style={{ marginLeft: depth > 1 ? (depth - 1) * 12 : 0 }}>
                  <input type="checkbox" checked={checked} onChange={() => toggleCatExcluded(cat.id)} className="w-4 h-4 accent-zinc-900 rounded" />
                  <span className={`text-xs ${checked ? 'text-zinc-700' : 'text-zinc-400 line-through'}`}>
                    {depth === 0 ? `${cat.name} (directo)` : cat.name} <span className="text-zinc-400">{count}</span>
                  </span>
                </label>
              )
            })}
          </div>
        )}
      </div>

      {/* Bulk delete modal */}
      {confirmBulkDelete && (
        <div className="fixed inset-0 bg-black/40 flex items-center justify-center z-50">
          <div className="bg-white rounded-xl border border-zinc-200 p-6 max-w-sm w-full mx-4 shadow-xl">
            <h2 className="text-base font-semibold text-zinc-900 mb-2">¿Eliminar {selected.size} productos?</h2>
            <p className="text-sm text-zinc-500 mb-5">Se eliminarán también todas sus variantes, precios e imágenes. Esta acción no se puede deshacer.</p>
            <div className="flex gap-3">
              <button onClick={handleBulkDelete} disabled={deleting} className="flex-1 py-2 px-4 bg-red-500 hover:bg-red-600 text-white text-sm font-medium rounded-lg disabled:opacity-60 transition-colors">
                {deleting ? 'Eliminando...' : 'Sí, eliminar todo'}
              </button>
              <button onClick={() => setConfirmBulkDelete(false)} className="flex-1 btn-secondary justify-center">Cancelar</button>
            </div>
          </div>
        </div>
      )}

      {/* Habilitar / inhabilitar en lote */}
      {confirmBulkActive !== null && (
        <div className="fixed inset-0 bg-black/40 flex items-center justify-center z-50">
          <div className="bg-white rounded-xl border border-zinc-200 p-6 max-w-sm w-full mx-4 shadow-xl">
            <h2 className="text-base font-semibold text-zinc-900 mb-2">
              {confirmBulkActive
                ? `¿Habilitar ${selectedInactiveCount} producto${selectedInactiveCount === 1 ? '' : 's'}?`
                : `¿Inhabilitar ${selectedActiveCount} producto${selectedActiveCount === 1 ? '' : 's'}?`}
            </h2>
            <p className="text-sm text-zinc-500 mb-5">
              {confirmBulkActive
                ? 'Van a volver a mostrarse en la tienda.'
                : 'Dejan de mostrarse en la tienda, pero se conservan con todas sus variantes y precios. Los podés volver a habilitar cuando quieras.'}
            </p>
            {bulkError && <p className="text-sm text-red-500 mb-3">{bulkError}</p>}
            <div className="flex gap-3">
              <button onClick={() => handleBulkSetActive(confirmBulkActive)} disabled={togglingActive} className="flex-1 py-2 px-4 bg-zinc-900 hover:bg-zinc-800 text-white text-sm font-medium rounded-lg disabled:opacity-60 transition-colors">
                {togglingActive ? 'Guardando...' : confirmBulkActive ? 'Sí, habilitar' : 'Sí, inhabilitar'}
              </button>
              <button onClick={() => { setConfirmBulkActive(null); setBulkError('') }} className="flex-1 btn-secondary justify-center">Cancelar</button>
            </div>
          </div>
        </div>
      )}

      {/* Ajuste masivo de precios */}
      {priceOpen && (
        <div className="fixed inset-0 bg-black/40 flex items-center justify-center z-50">
          <div className="bg-white rounded-xl border border-zinc-200 p-6 max-w-md w-full mx-4 shadow-xl">
            <h2 className="text-base font-semibold text-zinc-900 mb-1">Ajustar precios</h2>
            <p className="text-sm text-zinc-500 mb-5">
              Se aplica a {priceTargetIds.length} producto{priceTargetIds.length === 1 ? '' : 's'}
              {selected.size > 0 ? ' seleccionados' : ' (los que se ven con los filtros actuales)'}.
            </p>

            {priceDone ? (
              <>
                <p className="text-sm text-zinc-700 mb-5">
                  Listo: se actualizaron {priceDone.rule_count} precios de {priceDone.product_count} productos.
                </p>
                {priceError && <p className="text-sm text-red-500 mb-3">{priceError}</p>}
                <div className="flex gap-3">
                  <button onClick={() => setPriceOpen(false)} className="flex-1 py-2 px-4 bg-zinc-900 hover:bg-zinc-800 text-white text-sm font-medium rounded-lg transition-colors">Cerrar</button>
                  <button onClick={undoAdjust} disabled={priceBusy} className="flex-1 btn-secondary justify-center disabled:opacity-60">
                    {priceBusy ? 'Deshaciendo...' : 'Deshacer este ajuste'}
                  </button>
                </div>
              </>
            ) : (
              <>
                <div className="space-y-4 mb-5">
                  <div>
                    <label className="block text-xs text-zinc-500 font-medium uppercase tracking-wide mb-1.5">Porcentaje</label>
                    <div className="relative w-40">
                      <input
                        type="text" inputMode="decimal" value={pricePercent}
                        onChange={e => { setPricePercent(e.target.value); setPricePreview(null) }}
                        placeholder="Ej: 10 o -5"
                        className="w-full pr-8 pl-3 py-2 text-sm border border-zinc-200 rounded-lg focus:outline-none focus:border-zinc-400"
                      />
                      <span className="absolute right-3 top-1/2 -translate-y-1/2 text-sm text-zinc-400">%</span>
                    </div>
                    <p className="text-xs text-zinc-400 mt-1">Usá un número negativo para bajar precios.</p>
                  </div>

                  <div>
                    <span className="block text-xs text-zinc-500 font-medium uppercase tracking-wide mb-1.5">Precios a ajustar</span>
                    <div className="flex gap-4 text-sm text-zinc-700">
                      <label className="flex items-center gap-2">
                        <input type="checkbox" checked={priceRetail} onChange={e => { setPriceRetail(e.target.checked); setPricePreview(null) }} />
                        Minorista
                      </label>
                      <label className="flex items-center gap-2">
                        <input type="checkbox" checked={priceWholesale} onChange={e => { setPriceWholesale(e.target.checked); setPricePreview(null) }} />
                        Mayorista
                      </label>
                    </div>
                    <p className="text-xs text-zinc-400 mt-1">El precio de oferta (&quot;antes&quot;) se ajusta en el mismo porcentaje.</p>
                  </div>

                  <div>
                    <span className="block text-xs text-zinc-500 font-medium uppercase tracking-wide mb-1.5">Redondeo</span>
                    <Select value={String(priceRound)} onChange={e => { setPriceRound(Number(e.target.value)); setPricePreview(null) }}>
                      <option value="1">Sin redondeo</option>
                      <option value="10">A la decena ($10)</option>
                      <option value="100">A la centena ($100)</option>
                      <option value="1000">Al millar ($1.000)</option>
                    </Select>
                  </div>
                </div>

                {pricePreview && (
                  <div className="mb-5 rounded-lg border border-zinc-200 bg-zinc-50 p-3">
                    <p className="text-sm text-zinc-700 mb-2">
                      Van a cambiar <strong>{pricePreview.rule_count}</strong> precios de <strong>{pricePreview.product_count}</strong> productos. Ejemplos:
                    </p>
                    <ul className="space-y-1">
                      {pricePreview.sample.map((x, i) => (
                        <li key={i} className="text-xs text-zinc-600 flex justify-between gap-3">
                          <span className="truncate">{x.name} <span className="text-zinc-400">({x.type === 'wholesale' ? 'mayorista' : 'minorista'})</span></span>
                          <span className="whitespace-nowrap">{fmtARS(Number(x.old_price))} → <strong>{fmtARS(Number(x.new_price))}</strong></span>
                        </li>
                      ))}
                    </ul>
                  </div>
                )}

                {priceError && <p className="text-sm text-red-500 mb-3">{priceError}</p>}
                <div className="flex gap-3">
                  {pricePreview ? (
                    <button onClick={() => callAdjust(false)} disabled={priceBusy || pricePreview.rule_count === 0} className="flex-1 py-2 px-4 bg-zinc-900 hover:bg-zinc-800 text-white text-sm font-medium rounded-lg disabled:opacity-60 transition-colors">
                      {priceBusy ? 'Aplicando...' : 'Aplicar ajuste'}
                    </button>
                  ) : (
                    <button onClick={() => callAdjust(true)} disabled={priceBusy || !pricePercent.trim() || (!priceRetail && !priceWholesale)} className="flex-1 py-2 px-4 bg-zinc-900 hover:bg-zinc-800 text-white text-sm font-medium rounded-lg disabled:opacity-60 transition-colors">
                      {priceBusy ? 'Calculando...' : 'Ver resumen'}
                    </button>
                  )}
                  <button onClick={() => setPriceOpen(false)} className="flex-1 btn-secondary justify-center">Cancelar</button>
                </div>
              </>
            )}
          </div>
        </div>
      )}

      {/* Single delete modal — mismo diseño que el modal de borrado masivo, reemplaza el confirm() nativo del navegador */}
      {confirmDeleteId && (
        <div className="fixed inset-0 bg-black/40 flex items-center justify-center z-50">
          <div className="bg-white rounded-xl border border-zinc-200 p-6 max-w-sm w-full mx-4 shadow-xl">
            <h2 className="text-base font-semibold text-zinc-900 mb-2">¿Eliminar este producto?</h2>
            <p className="text-sm text-zinc-500 mb-5">Se eliminarán también sus variantes e imágenes. Esta acción no se puede deshacer.</p>
            <div className="flex gap-3">
              <button onClick={handleConfirmSingleDelete} disabled={deleting} className="flex-1 py-2 px-4 bg-red-500 hover:bg-red-600 text-white text-sm font-medium rounded-lg disabled:opacity-60 transition-colors">
                {deleting ? 'Eliminando...' : 'Sí, eliminar'}
              </button>
              <button onClick={() => setConfirmDeleteId(null)} className="flex-1 btn-secondary justify-center">Cancelar</button>
            </div>
          </div>
        </div>
      )}

      {editingOrder && (
        <div className="sticky top-[73px] z-10 px-8 py-3 border-b border-amber-200 bg-amber-50 flex items-center justify-between">
          <div className="flex items-center gap-2 text-sm text-amber-800">
            <ArrowUpDown size={15} />
            <span>Mantené presionado y arrastrá — los demás productos se corren solos para mostrarte dónde va a quedar.</span>
            {savingOrder && <span className="flex items-center gap-1 text-amber-600"><Loader2 size={13} className="animate-spin" /> Guardando...</span>}
          </div>
          <button onClick={finishEditingOrder} className="flex items-center gap-1.5 px-3 py-1.5 text-sm font-medium bg-zinc-900 text-white rounded-lg hover:bg-zinc-800 transition-colors">
            <Check size={14} /> Listo
          </button>
        </div>
      )}

      <div className="px-8 py-6">

        {/* MODO EDITAR ORDEN — grilla arrastrable estilo springboard de iOS */}
        {editingOrder && (
          <div className="grid grid-cols-3 gap-4">
            {orderedList.map((product) => (
              <div
                key={product.id}
                draggable
                onDragStart={(e) => { e.dataTransfer.effectAllowed = 'move'; setDraggingId(product.id) }}
                onDragOver={(e) => { e.preventDefault(); if (draggingId) previewReorder(draggingId, product.id) }}
                onDrop={(e) => e.preventDefault()}
                onDragEnd={commitDrag}
                className={`relative bg-white rounded-xl border-2 overflow-hidden cursor-grab active:cursor-grabbing transition-all duration-150 ${
                  draggingId === product.id
                    ? 'opacity-60 scale-105 shadow-xl border-zinc-900 rotate-1 z-20'
                    : 'border-dashed border-zinc-300 hover:border-zinc-500 hover:shadow-md hover:-translate-y-0.5'
                }`}
              >
                <div className="absolute top-2 left-2 z-10 w-6 h-6 bg-zinc-900/80 rounded-full flex items-center justify-center text-white shadow-sm">
                  <GripVertical size={14} />
                </div>

                {/* Botón "Mover a" — alternativa al drag para no arriesgar un mover-arriba de más */}
                <div className="absolute top-2 right-2 z-10">
                  <button
                    onClick={() => setMoveMenuFor(moveMenuFor === product.id ? null : product.id)}
                    className="w-6 h-6 bg-white/90 rounded-full flex items-center justify-center text-zinc-400 hover:text-zinc-700 hover:bg-white transition-colors shadow-sm"
                    title="Mover a..."
                  >
                    <MoveVertical size={13} />
                  </button>
                  {moveMenuFor === product.id && (
                    <div className="absolute right-0 mt-1 w-44 bg-white rounded-lg border border-zinc-200 shadow-lg overflow-hidden">
                      <button
                        onClick={() => moveToEnd(product.id, 'top')}
                        className="w-full flex items-center gap-2 px-3 py-2 text-xs text-left text-zinc-600 hover:bg-zinc-50 transition-colors"
                      >
                        <ArrowUpToLine size={13} /> Mover arriba de todo
                      </button>
                      <button
                        onClick={() => moveToEnd(product.id, 'bottom')}
                        className="w-full flex items-center gap-2 px-3 py-2 text-xs text-left text-zinc-600 hover:bg-zinc-50 transition-colors border-t border-zinc-100"
                      >
                        <ArrowDownToLine size={13} /> Mover abajo de todo
                      </button>
                    </div>
                  )}
                </div>

                <div className="h-40 bg-zinc-50 flex items-center justify-center relative overflow-hidden pointer-events-none">
                  {product.cover
                    ? <img src={product.cover} alt={product.name} className="w-full h-full object-cover" />
                    : <ImageOff size={28} className="text-zinc-300" />
                  }
                  {!product.active && (
                    <div className="absolute inset-0 bg-white/70 flex items-center justify-center">
                      <Badge variant="zinc">Inactivo</Badge>
                    </div>
                  )}
                </div>
                <div className="p-4 pointer-events-none">
                  <p className="font-medium text-zinc-900 text-sm truncate">{product.name}{product.isDemo && <span className="ml-1.5 align-middle text-[9px] font-semibold tracking-wide px-1.5 py-0.5 rounded bg-amber-100 text-amber-700">DEMO</span>}</p>
                  {product.sku && <p className="text-[11px] text-zinc-400 font-mono mt-0.5">{product.sku}</p>}
                </div>
              </div>
            ))}
          </div>
        )}

        {/* VISTA GALERIA */}
        {!editingOrder && view === 'grid' && (
          <div>
            {filtered.length > 0 && (
              <div className="flex items-center gap-2 mb-3">
                <button onClick={toggleSelectAll} className="flex items-center gap-1.5 text-xs text-zinc-500 hover:text-zinc-700 transition-colors">
                  {selected.size === filtered.length && filtered.length > 0
                    ? <CheckSquare size={14} className="text-zinc-700" />
                    : <Square size={14} />
                  }
                  {selected.size === filtered.length && filtered.length > 0
                    ? 'Deseleccionar todo'
                    : catFilterName ? `Seleccionar toda la categoría «${catFilterName}» (${filtered.length})` : 'Seleccionar todo'}
                </button>
              </div>
            )}
            <div className="grid grid-cols-3 gap-4">
              {filtered.length === 0 ? (
                <div className="col-span-3"><EmptyState /></div>
              ) : filtered.map((product) => {
                const hasDiscount = product.compareAtPrice && product.compareAtPrice > (product.retailPrice ?? 0)
                const discountPct = hasDiscount ? Math.round((1 - product.retailPrice! / product.compareAtPrice!) * 100) : null
                const isSelected = selected.has(product.id)
                return (
                  <div key={product.id} className={`relative bg-white rounded-xl border overflow-hidden transition-all group ${isSelected ? 'border-primary-400 shadow-sm ring-1 ring-primary-200' : 'border-zinc-200 hover:border-zinc-300 hover:shadow-sm'}`}>
                    {/* Selection checkbox */}
                    <button
                      onClick={() => toggleSelect(product.id)}
                      className="absolute top-2 left-2 z-10 w-7 h-7 rounded-md bg-white/90 border border-zinc-200 shadow-sm flex items-center justify-center hover:border-zinc-400 transition-colors"
                      title="Seleccionar"
                      aria-label={isSelected ? 'Quitar de la selección' : 'Seleccionar'}
                    >
                      {isSelected
                        ? <CheckSquare size={16} className="text-primary-600" />
                        : <Square size={16} className="text-zinc-400" />
                      }
                    </button>
                    {/* Delete button */}
                    <button
                      onClick={(e) => handleDeleteSingle(product.id, e)}
                      disabled={deleting}
                      className="absolute top-2 right-2 z-10 w-6 h-6 bg-white/90 rounded-full flex items-center justify-center text-zinc-400 hover:text-red-500 hover:bg-white transition-colors shadow-sm opacity-0 group-hover:opacity-100"
                      title="Eliminar"
                    >
                      <Trash2 size={12} />
                    </button>
                    <Link href={`/dashboard/productos/${product.id}`}>
                      <div className="h-40 bg-zinc-50 flex items-center justify-center relative overflow-hidden">
                        {product.cover
                          ? <img src={product.cover} alt={product.name} className="w-full h-full object-cover group-hover:scale-105 transition-transform duration-300" />
                          : <ImageOff size={28} className="text-zinc-300" />
                        }
                        {!product.active && (
                          <div className="absolute inset-0 bg-white/70 flex items-center justify-center">
                            <Badge variant="zinc">Inactivo</Badge>
                          </div>
                        )}
                        {discountPct && (
                          <div className="absolute top-2 left-8 bg-zinc-900 text-white text-[10px] tracking-wide uppercase px-2 py-0.5 rounded">
                            -{discountPct}%
                          </div>
                        )}
                      </div>
                      <div className="p-4">
                        <p className="font-medium text-zinc-900 text-sm truncate">{product.name}{product.isDemo && <span className="ml-1.5 align-middle text-[9px] font-semibold tracking-wide px-1.5 py-0.5 rounded bg-amber-100 text-amber-700">DEMO</span>}</p>
                        <div className="flex items-center gap-2 mt-0.5">
                          {product.sku && <p className="text-[11px] text-zinc-400 font-mono">{product.sku}</p>}
                          <p className="text-[11px] text-zinc-400">{formatWeight(product.weightBytes, product.weightKnown)}</p>
                        </div>
                        <div className="mt-1.5 space-y-0.5">
                          {product.retailPrice != null && (
                            <p className="text-xs text-zinc-500">
                              Minorista: <span className="text-zinc-800 font-medium">{formatPrice(product.retailPrice)}</span>
                              {hasDiscount && <span className="text-zinc-400 line-through ml-1.5">{formatPrice(product.compareAtPrice!)}</span>}
                            </p>
                          )}
                          {product.wholesalePrice != null && (
                            <p className="text-xs text-zinc-500">Mayorista: <span className="text-zinc-800 font-medium">{formatPrice(product.wholesalePrice)}</span></p>
                          )}
                        </div>
                        <div className="mt-3">
                          {ignoreStock
                            ? <Badge variant="green">Disponible</Badge>
                            : product.totalStock === 0
                            ? <Badge variant="red">Sin stock</Badge>
                            : product.totalStock <= 3
                            ? <Badge variant="amber">Stock bajo: {product.totalStock}</Badge>
                            : <Badge variant="green">Stock: {product.totalStock}</Badge>
                          }
                        </div>
                      </div>
                    </Link>
                  </div>
                )
              })}
            </div>
          </div>
        )}

        {/* VISTA LISTA */}
        {!editingOrder && view === 'list' && (
          <div className="bg-white rounded-xl border border-zinc-200 overflow-x-auto">
            {filtered.length === 0 ? <EmptyState /> : (
              <table className="w-full text-sm">
                <thead>
                  <tr className="border-b border-zinc-100">
                    <th className="px-4 py-3 w-8">
                      <button onClick={toggleSelectAll}>
                        {selected.size === filtered.length && filtered.length > 0
                          ? <CheckSquare size={14} className="text-zinc-700" />
                          : <Square size={14} className="text-zinc-300" />
                        }
                      </button>
                    </th>
                    <th className="text-left text-xs font-medium text-zinc-400 px-4 py-3 w-12"></th>
                    <th className="text-left text-xs font-medium text-zinc-400 px-4 py-3">Producto</th>
                    <th className="text-left text-xs font-medium text-zinc-400 px-4 py-3">SKU</th>
                    <th className="text-left text-xs font-medium text-zinc-400 px-4 py-3">Peso</th>
                    <th className="text-left text-xs font-medium text-zinc-400 px-4 py-3">Minorista</th>
                    <th className="text-left text-xs font-medium text-zinc-400 px-4 py-3">Mayorista</th>
                    <th className="text-left text-xs font-medium text-zinc-400 px-4 py-3">Stock</th>
                    <th className="text-left text-xs font-medium text-zinc-400 px-4 py-3">Estado</th>
                    <th className="w-10"></th>
                  </tr>
                </thead>
                <tbody>
                  {filtered.map((product) => {
                    const hasDiscount = product.compareAtPrice && product.compareAtPrice > (product.retailPrice ?? 0)
                    const isSelected = selected.has(product.id)
                    return (
                      <tr key={product.id} className={`border-b border-zinc-50 transition-colors ${isSelected ? 'bg-primary-50' : 'hover:bg-zinc-50'}`}>
                        <td className="px-4 py-2">
                          <button onClick={() => toggleSelect(product.id)}>
                            {isSelected
                              ? <CheckSquare size={14} className="text-primary-600" />
                              : <Square size={14} className="text-zinc-300" />
                            }
                          </button>
                        </td>
                        <td className="px-4 py-2 cursor-pointer" onClick={() => { window.location.href = `/dashboard/productos/${product.id}` }}>
                          <div className="w-10 h-10 rounded-lg overflow-hidden bg-zinc-100 flex items-center justify-center flex-shrink-0">
                            {product.cover
                              ? <img src={product.cover} alt={product.name} className="w-full h-full object-cover" />
                              : <ImageOff size={14} className="text-zinc-300" />
                            }
                          </div>
                        </td>
                        <td className="px-4 py-2 cursor-pointer" onClick={() => { window.location.href = `/dashboard/productos/${product.id}` }}>
                          <p className="font-medium text-zinc-900 truncate max-w-xs">{product.name}{product.isDemo && <span className="ml-1.5 align-middle text-[9px] font-semibold tracking-wide px-1.5 py-0.5 rounded bg-amber-100 text-amber-700">DEMO</span>}</p>
                        </td>
                        <td className="px-4 py-2">
                          {product.sku
                            ? <span className="font-mono text-xs text-zinc-500">{product.sku}</span>
                            : <span className="text-zinc-300">-</span>
                          }
                        </td>
                        <td className="px-4 py-2">
                          <span className="text-xs text-zinc-500">{formatWeight(product.weightBytes, product.weightKnown)}</span>
                        </td>
                        <td className="px-4 py-2">
                          {product.retailPrice != null ? (
                            <span>
                              <span className="font-medium text-zinc-800">{formatPrice(product.retailPrice)}</span>
                              {hasDiscount && <span className="text-zinc-400 line-through text-xs ml-1.5">{formatPrice(product.compareAtPrice!)}</span>}
                            </span>
                          ) : <span className="text-zinc-300">-</span>}
                        </td>
                        <td className="px-4 py-2">
                          {product.wholesalePrice != null
                            ? <span className="font-medium text-zinc-800">{formatPrice(product.wholesalePrice)}</span>
                            : <span className="text-zinc-300">-</span>
                          }
                        </td>
                        <td className="px-4 py-2">
                          {ignoreStock
                            ? <Badge variant="green">Disponible</Badge>
                            : product.totalStock === 0
                            ? <Badge variant="red">Sin stock</Badge>
                            : product.totalStock <= 3
                            ? <Badge variant="amber">{product.totalStock}</Badge>
                            : <Badge variant="green">{product.totalStock}</Badge>
                          }
                        </td>
                        <td className="px-4 py-2">
                          {product.active ? <Badge variant="green">Activo</Badge> : <Badge variant="zinc">Inactivo</Badge>}
                        </td>
                        <td className="px-4 py-2">
                          <button
                            onClick={(e) => handleDeleteSingle(product.id, e)}
                            disabled={deleting}
                            className="text-zinc-300 hover:text-red-400 transition-colors disabled:opacity-50"
                            title="Eliminar"
                          >
                            <Trash2 size={14} />
                          </button>
                        </td>
                      </tr>
                    )
                  })}
                </tbody>
              </table>
            )}
          </div>
        )}

      </div>
    </div>
  )
}
