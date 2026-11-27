CREATE OR REPLACE FUNCTION public.link_song_snapshot_to_catalog()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = public
AS $$
BEGIN
  IF NEW.catalog_track_id IS NULL AND NEW.song_id IS NOT NULL THEN
    SELECT ct.id INTO NEW.catalog_track_id
    FROM public.curator_deal_songs cds
    JOIN public.catalog_tracks ct
      ON ct.spotify_track_id = COALESCE(NEW.spotify_song_id, cds.spotify_track_id)
    WHERE cds.id = NEW.song_id
      AND ct.status = 'active'
    ORDER BY ct.added_at ASC
    LIMIT 1;
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER trg_link_song_snapshot_to_catalog
BEFORE INSERT ON public.song_snapshots
FOR EACH ROW
EXECUTE FUNCTION public.link_song_snapshot_to_catalog();