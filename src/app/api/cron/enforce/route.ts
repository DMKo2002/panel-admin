// GET /api/cron/enforce — corre 1 vez por día (Vercel Cron, ver vercel.json).
//
// Aplica el modelo de trial y gracia (2026-07-31):
//   · Trial vencido (7 días) → email de warning una sola vez (trial_warned_at).
//   · Trial vencido + 7 días de gracia sin pagar → suspende la tienda pública
//     (tenants.status = 'suspended', suspended_reason = 'trial_expired').
//   · Plan pago con exceso de cupo: warning a mitad de la gracia de 14 días
//     (limit_warned_at) y suspensión al vencer (suspended_reason = 'over_limit').
//   · Reactivación automática: si el tenant pagó (plan_status = 'active') o
//     volvió a estar dentro del cupo, se levanta la suspensión que puso el cron.
//     Las suspensiones manuales (suspended_reason null) no se tocan.
//
// 2026-08-19: se agregó el vencimiento de pagos manuales por transferencia
// (ver /api/superadmin/mark-plan-paid) — un tenant marcado como pagado por
// 1/6/12 meses tiene manual_paid_until; si se cumple esa fecha y nadie lo
// vuelve a marcar como pagado, mismo patrón de warning + gracia de 7 días
// (PAID_TERM_GRACE_DAYS) → suspensión (suspended_reason = 'manual_payment_expired').
//
// 2026-08-25: se agregó el vencimiento de "dar de baja" del camino de
// Mercado Pago (ver /api/billing/cancel) — a diferencia de todo lo anterior,
// acá NO hay suspensión: el tenant decidió irse a propósito, así que al
// llegar next_billing_date simplemente baja a plan gratis, sin días de
// gracia ni avisos (billing_paused_by_user es justamente lo que evita que
// esto se confunda con un cobro fallido). legacy_manual_billing queda
// explícitamente afuera de esta sección — ver memoria de proyecto "Gounuri
// billing/subscriptions".
//
// La suspensión funciona porque el middleware de tienda-core solo resuelve
// tenants con status = 'active' — la tienda pública deja de responder sola.
//
// Seguridad: exige el header Authorization: Bearer ${CRON_SECRET} (Vercel lo
// manda automáticamente si CRON_SECRET está seteado en el proyecto).

import { NextResponse } from 'next/server'
import { createServiceClient } from '@/lib/supabase/service'
import { getTenantUsage, GRACE_DAYS, TRIAL_GRACE_DAYS, PAID_TERM_GRACE_DAYS } from '@/lib/usage'
import { getPlanForTenant } from '@/lib/plans'
import { sendEmail, emailReferidoDescuentoTerminando } from '@/lib/email'
import { getPlatformPaymentSettings } from '@/lib/platformBilling'

export const dynamic = 'force-dynamic'
export const maxDuration = 60

const PANEL = process.env.NEXT_PUBLIC_APP_URL ?? 'https://panel.gounuri.com'
// Contacto de reserva para estos mails de trial/exceso de cupo — fallback
// hardcodeado si por lo que sea falla getPlatformPaymentSettings (ver el
// aviso final de pago manual, más abajo, que sí usa la config real de
// superadmin). 2026-08-22: gounuri.com/perfil/plan volvió a tener self-serve
// real (Mercado Pago y/o transferencia) — GOUNURI_PLAN_URL de acá abajo es
// ese link.
const CONTACTO_EMAIL = 'info@gounuri.com'
const GOUNURI_PLAN_URL = 'https://www.gounuri.com/perfil/plan'

async function ownerEmail(service: ReturnType<typeof createServiceClient>, tenantId: string): Promise<string | null> {
  const { data } = await service.from('users').select('email').eq('tenant_id', tenantId).eq('role', 'owner').limit(1)
  return data?.[0]?.email ?? null
}

// Bloque con los datos reales de transferencia (CBU/alias/WhatsApp, editables
// en /superadmin/pagos) para pegar en TODOS los mails que pueden terminar en
// un pago de suscripción — antes solo el aviso final de pago manual los
// llevaba y los clientes terminaban escribiendo a info@ para pedirlos
// (Candy by mate, 30/11/2026). Si no hay datos cargados o la lectura falla,
// devuelve solo el contacto de reserva.
async function bloqueDatosPago(service: ReturnType<typeof createServiceClient>): Promise<string> {
  const settings = await getPlatformPaymentSettings(service)
  const contacto = settings.contactEmail || CONTACTO_EMAIL
  const tieneDatos = settings.manualTransferEnabled && (settings.transferCbu || settings.transferAlias)
  const datosHtml = tieneDatos
    ? `
      <div style="background:#f9fafb;border-radius:8px;padding:14px 18px;margin:16px 0;">
        <p style="margin:0 0 6px;"><strong>Datos para transferir</strong></p>
        ${settings.transferCbu ? `<p style="margin:0 0 4px;"><strong>CBU:</strong> ${settings.transferCbu}</p>` : ''}
        ${settings.transferAlias ? `<p style="margin:0;"><strong>Alias:</strong> ${settings.transferAlias}</p>` : ''}
      </div>`
    : ''
  const whatsappHtml = settings.whatsappNumber
    ? `<p>WhatsApp: <a href="https://wa.me/${settings.whatsappNumber.replace(/\D/g, '')}">+${settings.whatsappNumber}</a></p>`
    : ''
  return `${datosHtml}
    <p>Elegí tu plan y el monto exacto desde <a href="${GOUNURI_PLAN_URL}">gounuri.com/perfil/plan</a>
    y mandanos el comprobante a <a href="mailto:${contacto}">${contacto}</a> para activarlo.</p>
    ${whatsappHtml}`
}

export async function GET(req: Request) {
  const secret = process.env.CRON_SECRET
  if (!secret || req.headers.get('authorization') !== `Bearer ${secret}`) {
    return NextResponse.json({ error: 'No autorizado' }, { status: 401 })
  }

  const service = createServiceClient()
  const now = Date.now()
  const acciones: string[] = []

  // ── 1. Trials vencidos ──────────────────────────────────────────────────────
  const { data: trialTenants } = await service
    .from('tenants')
    .select('id, name, plan, trial_ends_at, trial_warned_at, status')
    .eq('plan_status', 'trial')
    .not('trial_ends_at', 'is', null)
    .lte('trial_ends_at', new Date(now).toISOString())

  for (const t of trialTenants ?? []) {
    const vencidoHaceDias = Math.floor((now - new Date(t.trial_ends_at).getTime()) / 86_400_000)

    if (vencidoHaceDias >= TRIAL_GRACE_DAYS && t.status === 'active') {
      // Gracia agotada → suspender
      await service.from('tenants')
        .update({ status: 'suspended', suspended_reason: 'trial_expired' })
        .eq('id', t.id)
      acciones.push(`suspendido trial_expired: ${t.name}`)

      const email = await ownerEmail(service, t.id)
      if (email) {
        await sendEmail({
          to: email,
          subject: `Tu tienda ${t.name} fue suspendida — gounuri`,
          html: `
            <h2>Tu tienda fue suspendida</h2>
            <p>Terminó tu período de prueba y los ${TRIAL_GRACE_DAYS} días para activar tu plan.</p>
            <p><strong>Tus datos y tu catálogo están intactos.</strong> Pagá tu plan y la reactivamos al instante:</p>
            ${await bloqueDatosPago(service)}
          `,
        }).catch(() => {})
      }
    } else if (t.status === 'active' && !t.trial_warned_at) {
      // Recién vencido → warning (una sola vez)
      await service.from('tenants').update({ trial_warned_at: new Date(now).toISOString() }).eq('id', t.id)
      acciones.push(`warning trial: ${t.name}`)

      const email = await ownerEmail(service, t.id)
      if (email) {
        const plan = getPlanForTenant(t.plan)
        await sendEmail({
          to: email,
          subject: `Tu prueba gratis terminó — activá tu plan (${TRIAL_GRACE_DAYS} días) — gounuri`,
          html: `
            <h2>Terminó tu período de prueba</h2>
            <p>Tu tienda <strong>${t.name}</strong> sigue online, pero tenés <strong>${TRIAL_GRACE_DAYS} días</strong> para activar tu plan.
            Pasado ese plazo la tienda se suspende (sin perder ningún dato).</p>
            <p>El pago se hace por transferencia. Tu plan ${plan.nombre} es de
            $${plan.precioARS.toLocaleString('es-AR')}/mes:</p>
            ${await bloqueDatosPago(service)}
          `,
        }).catch(() => {})
      }
    }
  }

  // ── 2. Exceso de cupo (gracia de 14 días) ───────────────────────────────────
  const { data: overTenants } = await service
    .from('tenants')
    .select('id, name, over_limit_since, limit_warned_at, status, plan_status')
    .not('over_limit_since', 'is', null)

  for (const t of overTenants ?? []) {
    // Recomputar el uso real: si ya se regularizó, getTenantUsage limpia
    // over_limit_since solo y no hay nada más que hacer.
    let usage
    try {
      usage = await getTenantUsage(service, t.id)
    } catch {
      continue
    }
    if (!usage.overLimit) continue

    const diasExcedido = Math.floor((now - new Date(t.over_limit_since).getTime()) / 86_400_000)

    if (diasExcedido >= GRACE_DAYS && t.status === 'active') {
      await service.from('tenants')
        .update({ status: 'suspended', suspended_reason: 'over_limit' })
        .eq('id', t.id)
      acciones.push(`suspendido over_limit: ${t.name}`)

      const email = await ownerEmail(service, t.id)
      if (email) {
        await sendEmail({
          to: email,
          subject: `Tu tienda ${t.name} fue suspendida por exceso de límites — gounuri`,
          html: `
            <h2>Tu tienda fue suspendida</h2>
            <p>Pasaron los ${GRACE_DAYS} días de gracia y tu tienda sigue por encima de los límites del plan.</p>
            <p><strong>Tus datos están intactos.</strong> Subí de plan o liberá espacio y la tienda vuelve a estar online:</p>
            <p><a href="${PANEL}/dashboard/uso">Ver plan y uso</a></p>
            <p>Para subir de plan por transferencia:</p>
            ${await bloqueDatosPago(service)}
          `,
        }).catch(() => {})
      }
    } else if (t.status === 'active' && !t.limit_warned_at && diasExcedido >= Math.floor(GRACE_DAYS / 2)) {
      // Warning a mitad de la gracia (una sola vez)
      await service.from('tenants').update({ limit_warned_at: new Date(now).toISOString() }).eq('id', t.id)
      acciones.push(`warning over_limit: ${t.name}`)

      const email = await ownerEmail(service, t.id)
      if (email) {
        const diasRestantes = GRACE_DAYS - diasExcedido
        await sendEmail({
          to: email,
          subject: `Tu tienda ${t.name} superó los límites del plan — quedan ${diasRestantes} días — gounuri`,
          html: `
            <h2>Superaste los límites de tu plan</h2>
            <p>Tu tienda sigue online, pero quedan <strong>${diasRestantes} días</strong> para regularizar el uso
            (liberar espacio, borrar productos o subir de plan). Pasado ese plazo la tienda se suspende.</p>
            <p><a href="${PANEL}/dashboard/uso">Ver plan y uso</a></p>
            <p>Para subir de plan por transferencia:</p>
            ${await bloqueDatosPago(service)}
          `,
        }).catch(() => {})
      }
    }
  }

  // ── 3. Pagos manuales (transferencia) vencidos ──────────────────────────────
  // Mismo patrón que la sección 1 (trial), pero para tenants marcados como
  // pagados a mano por 1/6/12 meses desde /superadmin — ver comentario del
  // encabezado. Solo mira tenants con plan_status='active' Y manual_paid_until
  // seteado: un tenant en trial nunca entra acá (usa la sección 1), y un
  // tenant que paga por Mercado Pago no tiene manual_paid_until.
  const { data: paidTenants } = await service
    .from('tenants')
    .select('id, name, status, manual_paid_until, manual_payment_warned_at, manual_payment_final_warned_at')
    .eq('plan_status', 'active')
    .not('manual_paid_until', 'is', null)
    .lte('manual_paid_until', new Date(now).toISOString())

  for (const t of paidTenants ?? []) {
    const vencidoHaceDias = Math.floor((now - new Date(t.manual_paid_until).getTime()) / 86_400_000)
    const diasDeGraciaRestantes = PAID_TERM_GRACE_DAYS - vencidoHaceDias

    if (vencidoHaceDias >= PAID_TERM_GRACE_DAYS && t.status === 'active') {
      await service.from('tenants')
        .update({ status: 'suspended', suspended_reason: 'manual_payment_expired' })
        .eq('id', t.id)
      acciones.push(`suspendido manual_payment_expired: ${t.name}`)

      const email = await ownerEmail(service, t.id)
      if (email) {
        await sendEmail({
          to: email,
          subject: `Tu tienda ${t.name} fue suspendida — gounuri`,
          html: `
            <h2>Tu tienda fue suspendida</h2>
            <p>Venció el plazo pagado y los ${PAID_TERM_GRACE_DAYS} días de gracia para renovarlo.</p>
            <p><strong>Tus datos y tu catálogo están intactos.</strong> Renová y la reactivamos al instante:</p>
            ${await bloqueDatosPago(service)}
          `,
        }).catch(() => {})
      }
    } else if (t.status === 'active' && !t.manual_payment_final_warned_at && diasDeGraciaRestantes <= 3) {
      // Aviso final, más urgente, a los últimos 3 días de gracia antes de la
      // suspensión (2026-08-22, pedido explícito) — distinto del aviso de
      // arriba (que sale una sola vez, apenas vence el plazo, con
      // manual_payment_warned_at). Este SÍ lleva los datos reales de pago
      // (CBU/alias/WhatsApp, ver superadmin /superadmin/pagos) en vez de
      // solo pedir que escriban a mano — para que puedan resolverlo sin ida
      // y vuelta.
      await service.from('tenants').update({ manual_payment_final_warned_at: new Date(now).toISOString() }).eq('id', t.id)
      acciones.push(`aviso final (${diasDeGraciaRestantes}d) manual_payment_expired: ${t.name}`)

      const email = await ownerEmail(service, t.id)
      if (email) {
        const settings = await getPlatformPaymentSettings(service)
        const diasTxt = diasDeGraciaRestantes === 1 ? '1 día' : `${Math.max(diasDeGraciaRestantes, 0)} días`
        const datosTransferenciaHtml = settings.manualTransferEnabled && (settings.transferCbu || settings.transferAlias)
          ? `
            <div style="background:#f9fafb;border-radius:8px;padding:14px 18px;margin:16px 0;">
              ${settings.transferCbu ? `<p style="margin:0 0 4px;"><strong>CBU:</strong> ${settings.transferCbu}</p>` : ''}
              ${settings.transferAlias ? `<p style="margin:0;"><strong>Alias:</strong> ${settings.transferAlias}</p>` : ''}
            </div>`
          : ''
        const whatsappHtml = settings.whatsappNumber
          ? `<p>WhatsApp: <a href="https://wa.me/${settings.whatsappNumber.replace(/\D/g, '')}">+${settings.whatsappNumber}</a></p>`
          : ''
        await sendEmail({
          to: email,
          subject: `⚠️ Últimos ${diasTxt} — tu tienda ${t.name} se desactiva por pago pendiente — gounuri`,
          html: `
            <h2>Tu tienda se desactiva en ${diasTxt}</h2>
            <p>Venció el plazo pagado de tu plan y todavía no lo renovaste. Si no regularizás el pago,
            <strong>tu tienda ${t.name} se suspende en ${diasTxt}</strong> — tus datos y catálogo quedan intactos y se puede
            reactivar después, pero la tienda pública deja de responder.</p>
            ${datosTransferenciaHtml}
            <p>Renovar desde tu cuenta: <a href="${GOUNURI_PLAN_URL}">gounuri.com/perfil/plan</a></p>
            ${whatsappHtml}
            <p>Mail: <a href="mailto:${settings.contactEmail}">${settings.contactEmail}</a></p>
          `,
        }).catch(() => {})
      }
    } else if (t.status === 'active' && !t.manual_payment_warned_at) {
      await service.from('tenants').update({ manual_payment_warned_at: new Date(now).toISOString() }).eq('id', t.id)
      acciones.push(`warning manual_payment_expired: ${t.name}`)

      const email = await ownerEmail(service, t.id)
      if (email) {
        await sendEmail({
          to: email,
          subject: `Venció tu plazo pagado — renovalo en ${PAID_TERM_GRACE_DAYS} días — gounuri`,
          html: `
            <h2>Venció tu plazo pagado</h2>
            <p>Tu tienda <strong>${t.name}</strong> sigue online, pero tenés <strong>${PAID_TERM_GRACE_DAYS} días</strong> para
            renovar. Pasado ese plazo la tienda se suspende (sin perder ningún dato).</p>
            ${await bloqueDatosPago(service)}
          `,
        }).catch(() => {})
      }
    }
  }

  // ── 4. Reactivaciones ───────────────────────────────────────────────────────
  const { data: suspendidos } = await service
    .from('tenants')
    .select('id, name, plan_status, suspended_reason, manual_paid_until')
    .eq('status', 'suspended')
    .in('suspended_reason', ['trial_expired', 'over_limit', 'manual_payment_expired'])

  for (const t of suspendidos ?? []) {
    if (t.suspended_reason === 'trial_expired') {
      // El webhook de billing ya reactiva al pagar; esto es red de seguridad.
      if (t.plan_status === 'active') {
        await service.from('tenants')
          .update({ status: 'active', suspended_reason: null, trial_warned_at: null })
          .eq('id', t.id)
        acciones.push(`reactivado (pagó): ${t.name}`)
      }
    } else if (t.suspended_reason === 'over_limit') {
      let usage
      try {
        usage = await getTenantUsage(service, t.id)
      } catch {
        continue
      }
      if (!usage.overLimit) {
        await service.from('tenants')
          .update({ status: 'active', suspended_reason: null, limit_warned_at: null })
          .eq('id', t.id)
        acciones.push(`reactivado (regularizó): ${t.name}`)
      }
    } else if (t.suspended_reason === 'manual_payment_expired') {
      // mark-plan-paid ya reactiva al toque cuando lo marcan pagado de nuevo
      // (ver ese endpoint) — esto es red de seguridad, mismo criterio que
      // trial_expired arriba.
      if (t.manual_paid_until && new Date(t.manual_paid_until).getTime() > now) {
        await service.from('tenants')
          .update({ status: 'active', suspended_reason: null, manual_payment_warned_at: null, manual_payment_final_warned_at: null })
          .eq('id', t.id)
        acciones.push(`reactivado (renovó): ${t.name}`)
      }
    }
  }

  // ── 5. "Dar de baja" de Mercado Pago vencido ────────────────────────────────
  // El tenant canceló su preapproval desde /perfil/plan (ver
  // /api/billing/cancel) — billing_paused_by_user queda en true y el
  // servicio sigue activo hasta next_billing_date, SIN avisos de cobro
  // fallido (billing_paused_by_user es justamente lo que evita confundir
  // esto con la sección 3). Al llegar la fecha, sin días de gracia (fue
  // decisión del propio tenant), baja a plan gratis — nunca suspende la
  // tienda. legacy_manual_billing queda afuera a propósito, aunque hoy
  // nunca tendría next_billing_date seteado de todos modos.
  const { data: bajaTenants } = await service
    .from('tenants')
    .select('id, name, next_billing_date')
    .eq('billing_paused_by_user', true)
    .eq('legacy_manual_billing', false)
    .not('next_billing_date', 'is', null)
    .lte('next_billing_date', new Date(now).toISOString())

  for (const t of bajaTenants ?? []) {
    await service.from('tenants').update({
      plan: 'free',
      plan_status: 'canceled',
      billing_term: null,
      next_billing_date: null,
      billing_paused_by_user: false,
    }).eq('id', t.id)
    acciones.push(`bajado a free (dar de baja de MP venció): ${t.name}`)
  }

    // ── 6. Aviso de fin del descuento por referido ──────────────────────────────
  // (2026-09) Cuando termina el período de 20% off por haberse registrado con
  // un código de invitación (referido_descuento_hasta, ver
  // /api/billing/subscribe), el monto de la suscripción activa NO se ajusta
  // solo (ver comentario en lib/billing.ts/createPreapproval — mismo
  // criterio que el ajuste manual de precios por inflación). Esta sección
  // solo AVISA por mail al tenant y a Gounuri, y limpia el campo para no
  // avisar dos veces — el ajuste real de precio, si hace falta, se hace a
  // mano en Mercado Pago o el tenant se resuscribe desde su panel.
  const { data: descuentoVencido } = await service
    .from('tenants')
    .select('id, name')
    .not('referido_descuento_hasta', 'is', null)
    .lte('referido_descuento_hasta', new Date(now).toISOString())

  for (const t of descuentoVencido ?? []) {
    await service.from('tenants').update({ referido_descuento_hasta: null }).eq('id', t.id)

    try {
      const { data: ownerRows } = await service
        .from('users').select('email').eq('tenant_id', t.id).eq('role', 'owner').limit(1)
      const ownerEmail = ownerRows?.[0]?.email
      if (ownerEmail) {
        await sendEmail({
          to: ownerEmail,
          subject: 'Terminó tu descuento por invitación — gounuri',
          html: emailReferidoDescuentoTerminando({ tenantName: t.name, panelUrl: PANEL }),
        })
      }
      const settings = await getPlatformPaymentSettings(service)
      await sendEmail({
        to: settings.contactEmail,
        subject: `ℹ️ Terminó el descuento por referido de ${t.name}`,
        html: `<p><strong>${t.name}</strong> terminó su período de 20% off por invitación. Si hace falta ajustar el monto de su suscripción en Mercado Pago, es manual (no se toca solo).</p>`,
      })
    } catch (e) {
      console.error('[cron/enforce] error avisando fin de descuento por referido', t.id, e)
    }
    acciones.push(`aviso fin de descuento por referido: ${t.name}`)
  }

  return NextResponse.json({ ok: true, acciones })
}
