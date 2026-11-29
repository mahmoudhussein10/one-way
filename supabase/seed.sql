-- One Way Finance platform — seed data
-- Seeds the `original` campaign (the existing landing page as template
-- `original-v1` + the existing form as form schema v1) and backfills
-- historical leads (campaign_id null -> original).
--
-- Idempotent: safe to re-run. Nothing is deleted and no encrypted lead
-- data is touched — the backfill only stamps campaign_id on rows that
-- have none. Run AFTER supabase/migrations/001_platform.sql.
--
-- NOTE (contract wording): docs/SCHEMA_CONTRACT.md says the backfill
-- happens "in the migration"; the Phase 1 task assigns it to this seed
-- file, which is the only ordering that works — the migration cannot
-- backfill to a campaign that the seed has not created yet.

begin;

-- Campaign `original`: the existing landing page, published on Meta.
insert into public.campaigns (slug, name, objective, platform, status, published_at)
values (
  'original',
  'One Way Finance — Original',
  'Initial financing-qualification funnel',
  'meta',
  'published',
  now()
)
on conflict (slug) do nothing;

-- Landing page: template `original-v1`, content copied from the live
-- index.html hero / steps (Arabic copy unchanged).
insert into public.landing_pages (campaign_id, template, content, status, version)
select c.id, 'original-v1',
  jsonb_build_object(
    'template', 'original-v1',
    'eyebrow', 'تمويل لنمو خطوتك',
    'heading', 'خلّي خطوتك الجاية أقرب.',
    'heroText', 'جاوب على شوية أسئلة بسيطة عشان نراجع مدى مناسبة طلبك لشروط التمويل.',
    'offer', jsonb_build_array(
      jsonb_build_object('amount', 'حتى 1,500,000', 'label', 'جنيه تمويل'),
      jsonb_build_object('amount', 'حتى 3 سنوات', 'label', 'فترات سداد')
    ),
    'reassurance', 'طلب مبدئي، والموافقة النهائية بعد مراجعة الشركة',
    'steps', jsonb_build_array(
      jsonb_build_object('n', '01', 'title', 'املأ نموذج واحد بسيط', 'text', 'بياناتك الأساسية وطبيعة شغلك في مكان واحد.'),
      jsonb_build_object('n', '02', 'title', 'نراجع طلبك مبدئيًا', 'text', 'المراجعة النهائية حسب سياسة الشركة.'),
      jsonb_build_object('n', '03', 'title', 'نتواصل معاك', 'text', 'نوضح لك الخطوات التالية بعد المراجعة.')
    )
  ),
  'published', 1
from public.campaigns c
where c.slug = 'original'
  and not exists (
    select 1 from public.landing_pages lp
    where lp.campaign_id = c.id and lp.template = 'original-v1'
  );

-- First version snapshot of the landing page.
insert into public.landing_page_versions (landing_page_id, version, content, note)
select lp.id, 1, lp.content, 'Seed: original landing page as template original-v1'
from public.landing_pages lp
join public.campaigns c on c.id = lp.campaign_id
where c.slug = 'original' and lp.template = 'original-v1'
on conflict (landing_page_id, version) do nothing;

-- Form schema v1: the fields of the existing form (app.js `answers` +
-- option groups), in display order. Conditional fields carry a `showWhen`
-- rule mirroring the client-side rendering logic.
insert into public.form_schemas (campaign_id, name, version, fields, steps)
select c.id, 'Original application form', 1,
  jsonb_build_array(
    jsonb_build_object('name', 'name', 'type', 'text', 'label', 'الاسم بالكامل', 'placeholder', 'اكتب اسمك', 'required', true, 'autocomplete', 'name'),
    jsonb_build_object('name', 'phone', 'type', 'tel', 'label', 'رقم الموبايل / واتساب', 'placeholder', 'اكتب رقم تقدر نكلمك عليه', 'required', true, 'autocomplete', 'tel', 'inputmode', 'tel', 'maxlength', 15),
    jsonb_build_object('name', 'workType', 'type', 'choice', 'label', 'بتشتغل إيه؟', 'required', true, 'options', jsonb_build_array(
      jsonb_build_object('value', 'shop', 'label', 'محل تجاري'),
      jsonb_build_object('value', 'kiosk', 'label', 'كشك'),
      jsonb_build_object('value', 'company', 'label', 'صاحب شركة / مؤسسة'),
      jsonb_build_object('value', 'restaurant', 'label', 'مطعم أو كافيه'),
      jsonb_build_object('value', 'trade', 'label', 'تجارة وتوزيع'),
      jsonb_build_object('value', 'workshop', 'label', 'ورشة أو نشاط صناعي'),
      jsonb_build_object('value', 'service', 'label', 'خدمات أو عمل حر'),
      jsonb_build_object('value', 'employee', 'label', 'موظف في شركة أو جهة'),
      jsonb_build_object('value', 'other', 'label', 'نشاط أو عمل آخر')
    )),
    jsonb_build_object('name', 'employmentSector', 'type', 'choice', 'label', 'جهة عملك تبع أي قطاع؟', 'required', true,
      'showWhen', jsonb_build_object('field', 'workType', 'equals', 'employee'),
      'options', jsonb_build_array(
        jsonb_build_object('value', 'government', 'label', 'حكومي'),
        jsonb_build_object('value', 'private', 'label', 'شركة / قطاع خاص'),
        jsonb_build_object('value', 'public', 'label', 'قطاع عام')
      )),
    jsonb_build_object('name', 'workplaceType', 'type', 'choice', 'label', 'بتشتغل فين؟', 'required', true,
      'hint', 'اختار نوع جهة العمل. مش محتاج تكتب اسم الشركة أو المؤسسة.',
      'showWhen', jsonb_build_object('field', 'employmentSector', 'exists', true),
      'optionsBySector', jsonb_build_object(
        'government', jsonb_build_array(
          jsonb_build_object('value', 'school', 'label', 'مدرسة أو جامعة حكومية'),
          jsonb_build_object('value', 'government_authority', 'label', 'وزارة أو هيئة حكومية'),
          jsonb_build_object('value', 'government_hospital', 'label', 'مستشفى أو وحدة صحية حكومية'),
          jsonb_build_object('value', 'local_government', 'label', 'محافظة أو حي أو وحدة محلية'),
          jsonb_build_object('value', 'other', 'label', 'جهة حكومية أخرى')
        ),
        'private', jsonb_build_array(
          jsonb_build_object('value', 'company', 'label', 'شركة أو مكتب خاص'),
          jsonb_build_object('value', 'private_school', 'label', 'مدرسة أو جامعة خاصة'),
          jsonb_build_object('value', 'private_hospital', 'label', 'مستشفى أو عيادة خاصة'),
          jsonb_build_object('value', 'factory', 'label', 'مصنع أو شركة إنتاج'),
          jsonb_build_object('value', 'private_shop', 'label', 'محل أو نشاط تجاري خاص'),
          jsonb_build_object('value', 'other', 'label', 'جهة خاصة أخرى')
        ),
        'public', jsonb_build_array(
          jsonb_build_object('value', 'public_company', 'label', 'شركة قطاع عام'),
          jsonb_build_object('value', 'public_authority', 'label', 'هيئة أو مؤسسة عامة'),
          jsonb_build_object('value', 'public_hospital', 'label', 'مستشفى قطاع عام'),
          jsonb_build_object('value', 'other', 'label', 'جهة قطاع عام أخرى')
        )
      )),
    jsonb_build_object('name', 'workplaceTypeOther', 'type', 'text', 'label', 'اكتب نوع جهة العمل', 'placeholder', 'مثال: مركز شباب حكومي أو شركة مقاولات', 'required', true,
      'showWhen', jsonb_build_object('field', 'workplaceType', 'equals', 'other')),
    jsonb_build_object('name', 'jobTitle', 'type', 'text', 'label', 'مسمّاك الوظيفي أو بتشتغل إيه بالتحديد؟', 'placeholder', 'مثال: مدير حسابات، فرد أمن، مدرس رياضيات، أو محاسب ضرائب', 'required', true, 'maxlength', 100,
      'showWhen', jsonb_build_object('field', 'workplaceType', 'exists', true)),
    jsonb_build_object('name', 'workDetail', 'type', 'text', 'label', 'اشرح طبيعة شغلك', 'placeholder', 'اكتب طبيعة شغلك بالتفصيل', 'required', true, 'maxlength', 150,
      'showWhen', jsonb_build_object('field', 'workType', 'notEquals', 'employee')),
    jsonb_build_object('name', 'workAddress', 'type', 'text', 'label', 'عنوان الشغل أو النشاط', 'placeholder', 'المحافظة والمدينة أو الحي', 'required', true),
    jsonb_build_object('name', 'creditHistory', 'type', 'choice', 'label', 'سجل السداد (الآي سكور) حسب معرفتك', 'required', true,
      'hint', 'اختار أقرب إجابة. ده سؤال مبدئي ومش بنعمل استعلام آي سكور هنا.',
      'options', jsonb_build_array(
        jsonb_build_object('value', 'regular', 'label', 'ملتزم بالسداد'),
        jsonb_build_object('value', 'sometimes_late', 'label', 'حصل تأخير أحيانًا'),
        jsonb_build_object('value', 'currently_late', 'label', 'عندي تأخير حالي'),
        jsonb_build_object('value', 'unknown', 'label', 'مش عارف أو ما تعاملتش ائتمانيًا')
      )),
    jsonb_build_object('name', 'consent', 'type', 'checkbox', 'label', 'أوافق على استخدام بياناتي لمراجعة الطلب والتواصل معي بخصوصه.', 'required', true),
    jsonb_build_object('name', 'analyticsConsent', 'type', 'checkbox', 'label', 'اختياري: أوافق على استخدام Meta لقياس الزيارات والطلبات وتحسين الإعلانات.', 'required', false)
  ),
  jsonb_build_array(
    jsonb_build_object('id', 'main', 'title', 'املأ البيانات مرة واحدة')
  )
from public.campaigns c
where c.slug = 'original'
  and not exists (
    select 1 from public.form_schemas fs
    where fs.campaign_id = c.id and fs.version = 1
  );

-- First version snapshot of the form schema.
insert into public.form_schema_versions (form_schema_id, version, fields)
select fs.id, 1, fs.fields
from public.form_schemas fs
join public.campaigns c on c.id = fs.campaign_id
where c.slug = 'original' and fs.version = 1
on conflict (form_schema_id, version) do nothing;

-- Point the campaign at its seeded page and form.
update public.campaigns c
set landing_page_id = lp.id,
    form_schema_id = fs.id,
    updated_at = now()
from public.landing_pages lp, public.form_schemas fs
where c.slug = 'original'
  and lp.campaign_id = c.id and lp.template = 'original-v1'
  and fs.campaign_id = c.id and fs.version = 1
  and (c.landing_page_id is distinct from lp.id
    or c.form_schema_id is distinct from fs.id);

-- Backfill historical leads: only stamps campaign_id on rows that have
-- none. No row is deleted, no encrypted blob is re-encrypted or modified.
update public.leads l
set campaign_id = c.id
from public.campaigns c
where c.slug = 'original'
  and l.campaign_id is null;

commit;
