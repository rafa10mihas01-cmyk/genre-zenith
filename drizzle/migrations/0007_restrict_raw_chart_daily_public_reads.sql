DROP POLICY "Public can read raw_chart_daily" ON public.raw_chart_daily;
REVOKE SELECT ON public.raw_chart_daily FROM anon;