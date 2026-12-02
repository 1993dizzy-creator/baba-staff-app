drop function public.notification_upsert_v1(text, text, jsonb) restrict;

notify pgrst, 'reload schema';
