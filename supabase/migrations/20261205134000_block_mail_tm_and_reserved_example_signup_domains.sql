-- Add newly observed disposable mail.tm domains and RFC/IANA example domains.
-- The existing BEFORE INSERT/UPDATE auth.users trigger enforces this list server-side.
INSERT INTO public.zc_disposable_email_domains (domain, source)
VALUES
  ('euploading.com', 'confirmed-disposable-domain-mail-tm-2026-12-05'),
  ('mail.tm', 'disposable-email-provider-mail-tm'),
  ('example.org', 'iana-reserved-documentation-domain'),
  ('example.com', 'iana-reserved-documentation-domain'),
  ('example.net', 'iana-reserved-documentation-domain')
ON CONFLICT (domain) DO NOTHING;
