-- Read-only input for the estimated closure. Dates are São Paulo calendar dates.
-- Run through the authenticated Cloud read-query path, not a public endpoint.
WITH bounds AS (
  SELECT '2026-07-28'::date AS start_date, '2026-11-27'::date AS end_date
), current_snaps AS (
  SELECT DISTINCT ON (s.spotify_song_id) s.id, s.spotify_song_id, s.captured_at, s.processing_error
  FROM public.song_snapshots s CROSS JOIN bounds b
  WHERE s.captured_at >= (b.end_date::timestamp AT TIME ZONE 'America/Sao_Paulo')
    AND s.captured_at < ((b.end_date + 1)::timestamp AT TIME ZONE 'America/Sao_Paulo')
    AND s.processing_error IS NULL AND s.spotify_song_id IS NOT NULL
  ORDER BY s.spotify_song_id, s.captured_at DESC, s.id DESC
), targets AS (
  SELECT c.spotify_song_id AS spotify_track_id,
    COALESCE(ct.track_name, cds.song_name, c.spotify_song_id) AS track_name,
    COALESCE(ct.artist_name, 'NÃO CONFIRMADO') AS artist_name,
    ct.id AS catalog_track_id, c.id AS current_id
  FROM current_snaps c
  LEFT JOIN LATERAL (
    SELECT id, track_name, artist_name FROM public.catalog_tracks
    WHERE spotify_track_id = c.spotify_song_id ORDER BY created_at, id LIMIT 1
  ) ct ON true
  LEFT JOIN LATERAL (
    SELECT song_name FROM public.curator_deal_songs
    WHERE spotify_track_id = c.spotify_song_id ORDER BY id LIMIT 1
  ) cds ON true
), old AS (
  SELECT DISTINCT ON (s.spotify_song_id) s.id, s.spotify_song_id, s.captured_at, s.processing_error
  FROM public.song_snapshots s JOIN targets t ON t.spotify_track_id = s.spotify_song_id CROSS JOIN bounds b
  WHERE s.captured_at < ((b.start_date + 1)::timestamp AT TIME ZONE 'America/Sao_Paulo')
    AND s.processing_error IS NULL
  ORDER BY s.spotify_song_id, s.captured_at DESC, s.id DESC
), intermediate AS (
  SELECT DISTINCT ON (s.spotify_song_id, (s.captured_at AT TIME ZONE 'America/Sao_Paulo')::date)
    s.id, s.spotify_song_id, s.captured_at, s.processing_error
  FROM public.song_snapshots s JOIN targets t ON t.spotify_track_id = s.spotify_song_id CROSS JOIN bounds b
  WHERE s.captured_at >= ((b.start_date + 1)::timestamp AT TIME ZONE 'America/Sao_Paulo')
    AND s.captured_at < (b.end_date::timestamp AT TIME ZONE 'America/Sao_Paulo')
    AND s.processing_error IS NULL
  ORDER BY s.spotify_song_id, (s.captured_at AT TIME ZONE 'America/Sao_Paulo')::date, s.captured_at DESC, s.id DESC
), chosen AS (
  SELECT * FROM current_snaps UNION SELECT * FROM old UNION SELECT * FROM intermediate
), readings AS (
  SELECT s.id, s.spotify_song_id,
    jsonb_build_object('id', s.id, 'captured_at', s.captured_at, 'processing_error', s.processing_error,
      'playlists', COALESCE((
        SELECT jsonb_agg(jsonb_build_object(
          'spotify_playlist_id', p.spotify_playlist_id, 'name', p.name, 'owner', p.owner,
          'plays_7d', p.plays_7d, 'plays_12m', p.plays_12m, 'added_at', p.added_at
        ) ORDER BY p.position, p.id)
        FROM public.song_snapshot_playlists p WHERE p.snapshot_id = s.id
      ), '[]'::jsonb)) AS reading
  FROM chosen s
), payload AS (
  SELECT t.spotify_track_id, t.track_name, t.artist_name,
    (SELECT s.id FROM public.song_snapshots s
      WHERE s.catalog_track_id = t.catalog_track_id ORDER BY captured_at, id LIMIT 1) AS baseline_id,
    telemetry.baseline_at,
    COALESCE((SELECT jsonb_agg(r.reading ORDER BY r.reading->>'captured_at')
      FROM readings r WHERE r.spotify_song_id = t.spotify_track_id AND r.id <> t.current_id), '[]'::jsonb) AS history,
    (SELECT r.reading FROM readings r WHERE r.id = t.current_id) AS current
  FROM targets t
  LEFT JOIN public.v_catalog_track_telemetry telemetry ON telemetry.catalog_track_id = t.catalog_track_id
)
SELECT COALESCE(jsonb_agg(to_jsonb(payload) ORDER BY track_name), '[]'::jsonb) AS closure_input FROM payload;