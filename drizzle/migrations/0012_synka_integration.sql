ALTER TABLE public.managed_playlists ADD COLUMN IF NOT EXISTS synka_built_at timestamptz;
CREATE TABLE public.synka_build_requests (
  request_id text PRIMARY KEY,
  playlist_id uuid NOT NULL,
  status text NOT NULL DEFAULT 'running',
  result jsonb,
  created_at timestamptz NOT NULL DEFAULT now(),
  finished_at timestamptz
);
GRANT ALL ON public.synka_build_requests TO service_role;
ALTER TABLE public.synka_build_requests ENABLE ROW LEVEL SECURITY;