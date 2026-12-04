import { createClient } from 'jsr:@supabase/supabase-js@2'
import { tenantGuard } from '../_shared/tenant-guard.ts'
import { errorResponse, handleError } from '../_shared/error-response.ts'
import { handleCors, withCors } from '../_shared/cors.ts'
import { loadTenantBranding } from '../_shared/email/branding.ts'
import { sendBranded, senderFromEnv } from '../_shared/email/send.ts'
import { renderOfferNotice } from '../_shared/email/auth-templates.ts'

const SUPABASE_URL = Deno.env.get('SUPABASE_URL') ?? ''
const SERVICE_ROLE_KEY = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? ''
const DEFAULT_OFFER_COMPANY_NAME = 'Your Organization'

type SendOfferBody = {
  jotformSubmissionId?: string
  position?: string
  salary?: string
  startDate?: string
  email?: string
  firstName?: string
  lastName?: string
}

function clean(value: string | null | undefined, fallback: string): string {
  const trimmed = value?.trim()
  return trimmed ? trimmed : fallback
}

Deno.serve(async (req: Request) => {
  const preflight = handleCors(req)
  if (preflight) return preflight

  try {
    const ctx = tenantGuard(req)
    const admin = createClient(SUPABASE_URL, SERVICE_ROLE_KEY, {
      auth: { persistSession: false },
    })

    const body = await req.json() as SendOfferBody
    const {
      jotformSubmissionId,
      position,
      salary,
      startDate,
      email,
      firstName,
      lastName,
    } = body

    if (!email) {
      return withCors(
        errorResponse('BAD_REQUEST', 'Email is required', 400),
        req,
      )
    }

    const normalizedEmail = email.toLowerCase().trim()

    let { data: applicant, error: fetchError } = await admin
      .from('applicants')
      .select('id')
      .eq('tenant_id', ctx.tenantId)
      .eq('airtable_id', jotformSubmissionId ?? '')
      .maybeSingle()

    if (!applicant && !fetchError) {
      ;({ data: applicant, error: fetchError } = await admin
        .from('applicants')
        .select('id')
        .eq('tenant_id', ctx.tenantId)
        .eq('email', normalizedEmail)
        .maybeSingle())
    }

    if (fetchError) throw new Error(`Failed to fetch applicant: ${fetchError.message}`)

    let applicantId = applicant?.id

    if (!applicantId) {
      const { data: newApplicant, error: createError } = await admin
        .from('applicants')
        .insert({
          tenant_id: ctx.tenantId,
          source: 'jotform',
          email: normalizedEmail,
          full_name: `${firstName ?? ''} ${lastName ?? ''}`.trim() || null,
          position_applied: position ?? null,
          status: 'Offer',
          airtable_id: jotformSubmissionId ?? null,
        })
        .select('id')
        .single()

      if (createError) throw new Error(`Failed to create applicant: ${createError.message}`)
      applicantId = newApplicant.id
    } else {
      const { error: updateError } = await admin
        .from('applicants')
        .update({
          status: 'Offer',
          email: normalizedEmail,
          full_name: `${firstName ?? ''} ${lastName ?? ''}`.trim() || null,
          airtable_id: jotformSubmissionId ?? null,
        })
        .eq('tenant_id', ctx.tenantId)
        .eq('id', applicantId)

      if (updateError) throw new Error(`Failed to update applicant: ${updateError.message}`)
    }

    const { data: offer, error: offerError } = await admin
      .from('offers')
      .insert({
        tenant_id: ctx.tenantId,
        applicant_id: applicantId,
        position_title: position,
        salary,
        start_date: startDate,
        status: 'Pending_Approval',
        created_by: ctx.userId,
      })
      .select()
      .eq('tenant_id', ctx.tenantId)
      .single()

    if (offerError) throw new Error(`Failed to create offer: ${offerError.message}`)

    const { data: tenantSettings } = await admin
      .from('tenant_settings')
      .select('offer_company_name')
      .eq('tenant_id', ctx.tenantId)
      .single()

    const branding = await loadTenantBranding(admin, ctx.tenantId, Deno.env.get('EMAIL_FALLBACK_NAME'))
    const companyName = clean(tenantSettings?.offer_company_name, clean(branding.name, DEFAULT_OFFER_COMPANY_NAME))
    const notice = renderOfferNotice({
      branding,
      companyName,
      position,
      candidateName: firstName ?? undefined,
      link: `${Deno.env.get('PUBLIC_APP_URL') ?? 'https://example.com'}/offer/${offer.secure_token}`,
    })

    // The offer row exists either way; the response says plainly whether the
    // provider accepted the email (no false success). Outcome is in integration_log.
    const sent = await sendBranded(senderFromEnv(admin), {
      branding,
      kind: 'offer',
      to: normalizedEmail,
      email: notice,
      idempotencyKey: `offer:${offer.id}`,
    })
    const emailStatus = sent.ok
      ? { sent: true, messageId: sent.messageId }
      : { sent: false, errorCode: sent.code === 'EMAIL_NOT_CONFIGURED' ? 'EMAIL_NOT_CONFIGURED' : 'EMAIL_SEND_FAILED' }

    return withCors(
      new Response(JSON.stringify({ success: true, offer, email: emailStatus }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      }),
      req,
    )
  } catch (err) {
    return withCors(handleError(err), req)
  }
})
