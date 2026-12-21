// TEMPORARY one-off: reword and re-submit one DRAFT template. Delete after use.
import { it } from 'vitest';
import { createClient } from '@supabase/supabase-js';

const NAME = 'amstago_dmc_quote_request_pdf';
const NEW_BODY =
  'Hi {{1}}, Amstago needs your best net rate for request {{2}}: {{3}}, {{4}}, {{5}}, covering {{6}}.\n\nHotel option: {{7}}. The full day-wise plan is in the attached PDF. Please reply quoting {{2}} at your earliest convenience.';

it.runIf(process.env.RESUBMIT_MODE === 'send')('resubmit one template', async () => {
  process.env.ENCRYPTION_KEY = process.env.REAL_ENCRYPTION_KEY!;
  const { loadWhatsAppCredentials } = await import('@/lib/whatsapp/credentials');
  const { submitMessageTemplate } = await import('@/lib/whatsapp/meta-api');
  const { validateTemplatePayload } = await import(
    '@/lib/whatsapp/template-validators'
  );
  const { buildMetaTemplatePayload } = await import(
    '@/lib/whatsapp/template-components'
  );
  const { normalizeStatus } = await import(
    '@/lib/whatsapp/template-status-normalize'
  );

  const db = createClient(
    process.env.NEXT_PUBLIC_SUPABASE_URL!,
    process.env.SUPABASE_SERVICE_ROLE_KEY!
  );
  const { data: row, error } = await db
    .from('message_templates')
    .select('*')
    .eq('name', NAME)
    .eq('status', 'DRAFT')
    .is('meta_template_id', null)
    .single();
  if (error) throw error;

  const payload = {
    name: row.name,
    category: row.category,
    language: row.language,
    header_type: row.header_type ?? undefined,
    header_content: row.header_content ?? undefined,
    header_media_url: row.header_media_url ?? undefined,
    header_handle: row.header_handle ?? undefined,
    body_text: NEW_BODY,
    footer_text: row.footer_text ?? undefined,
    buttons: row.buttons ?? undefined,
    sample_values: row.sample_values ?? undefined,
  };
  try {
    validateTemplatePayload(payload as never);
    const creds = await loadWhatsAppCredentials(db, row.user_id);
    if (!creds?.wabaId) throw new Error('no WABA credentials for this user');
    const meta = await submitMessageTemplate({
      wabaId: creds.wabaId,
      accessToken: creds.accessToken,
      payload: buildMetaTemplatePayload(payload as never),
    });
    await db
      .from('message_templates')
      .update({
        body_text: NEW_BODY,
        status: normalizeStatus(meta.status),
        meta_template_id: meta.id,
        submission_error: null,
        last_submitted_at: new Date().toISOString(),
      })
      .eq('id', row.id);
    console.log(`[resubmit] SENT ${NAME}: ${meta.status} id=${meta.id}`);
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    console.log(`[resubmit] FAILED ${NAME}: ${msg}`);
    await db
      .from('message_templates')
      .update({ body_text: NEW_BODY, submission_error: msg })
      .eq('id', row.id);
  }
}, 60000);
