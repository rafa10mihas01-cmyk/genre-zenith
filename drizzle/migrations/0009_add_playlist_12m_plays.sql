ALTER TABLE public.song_snapshot_playlists ADD COLUMN IF NOT EXISTS plays_12m bigint, ADD COLUMN IF NOT EXISTS added_at date;
COMMENT ON COLUMN public.song_snapshot_playlists.plays_12m IS 'S4A playlist tab, filter Últimos 12 meses (rolling), per playlist';
COMMENT ON COLUMN public.song_snapshot_playlists.added_at IS 'S4A "Adicionado em" date, when shown';