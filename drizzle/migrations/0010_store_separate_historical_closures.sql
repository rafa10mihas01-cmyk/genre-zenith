CREATE TABLE public.historical_closures (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  spotify_track_id text NOT NULL,
  catalog_track_id uuid REFERENCES public.catalog_tracks(id) ON DELETE SET NULL,
  start_date date NOT NULL,
  end_date date NOT NULL,
  days integer NOT NULL,
  record_type text NOT NULL DEFAULT 'fechamento_historico_estimado' CHECK (record_type = 'fechamento_historico_estimado'),
  status text NOT NULL CHECK (status IN ('aguardando_coleta','sem_referencia','estimado','estimado_incompleto')),
  method_version integer NOT NULL DEFAULT 2,
  estimated_playlist_streams bigint CHECK (estimated_playlist_streams IS NULL OR estimated_playlist_streams >= 0),
  playlists_observed integer NOT NULL DEFAULT 0,
  playlists_estimated integer NOT NULL DEFAULT 0,
  report jsonb NOT NULL DEFAULT '{}'::jsonb,
  source_fingerprint text NOT NULL,
  generated_by uuid,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT historical_closures_period CHECK (end_date > start_date AND days = end_date - start_date),
  CONSTRAINT historical_closures_counts CHECK (playlists_estimated >= 0 AND playlists_observed >= playlists_estimated),
  UNIQUE (spotify_track_id, start_date, end_date)
);
GRANT SELECT ON public.historical_closures TO authenticated;
GRANT ALL ON public.historical_closures TO service_role;
ALTER TABLE public.historical_closures ENABLE ROW LEVEL SECURITY;
CREATE POLICY "Team can read estimated historical closures" ON public.historical_closures FOR SELECT TO authenticated USING (public.has_team_access());
CREATE INDEX historical_closures_catalog_period_idx ON public.historical_closures (catalog_track_id, start_date, end_date);
COMMENT ON TABLE public.historical_closures IS 'Estimated historical management reports only. Never observations, never canonical delivery or baseline. Sources and caveats are retained in report.';