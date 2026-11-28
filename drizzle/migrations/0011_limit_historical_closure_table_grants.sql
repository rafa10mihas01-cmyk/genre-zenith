REVOKE ALL ON public.historical_closures FROM anon, authenticated, PUBLIC;
GRANT SELECT ON public.historical_closures TO authenticated;
GRANT ALL ON public.historical_closures TO service_role;