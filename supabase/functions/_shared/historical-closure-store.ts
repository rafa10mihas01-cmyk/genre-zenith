import type { SupabaseClient } from 'npm:@supabase/supabase-js@2';
import { buildHistoricalClosure, calendarDate, type ClosureTrack, type PlaylistReading, type Reading } from './historical-closure.ts';

export const HISTORICAL_PERIOD = { start: '2026-07-28', end: '2026-11-27' };
export type CatalogClosureTrack = { id: string; spotify_track_id: string; track_name: string; artist_name: string };
type SnapshotHeader = Omit<Reading, 'playlists'>;
const headers = 'id,captured_at,processing_error';

async function loadTrack(sb: SupabaseClient, track: CatalogClosureTrack): Promise<ClosureTrack> {
  const match = `spotify_song_id.eq.${track.spotify_track_id},catalog_track_id.eq.${track.id}`;
  const base = () => sb.from('song_snapshots').select(headers).or(match).is('processing_error', null);
  const intermediate: SnapshotHeader[] = [];
  const loadIntermediate = async () => {
    for (let offset = 0; ; offset += 1000) {
      const { data, error } = await base().gte('captured_at', '2026-07-29T03:00:00Z')
        .lt('captured_at', '2026-11-27T03:00:00Z').order('captured_at').order('id').range(offset, offset + 999);
      if (error) throw error;
      intermediate.push(...(data ?? []));
      if ((data?.length ?? 0) < 1000) break;
    }
  };
  const [oldRes, currentRes, baselineRes, firstRes] = await Promise.all([
    base().lt('captured_at', '2026-07-29T03:00:00Z').order('captured_at', { ascending: false }).order('id', { ascending: false }).limit(1).maybeSingle(),
    base().gte('captured_at', '2026-11-27T03:00:00Z').lte('captured_at', new Date().toISOString()).order('captured_at', { ascending: false }).order('id', { ascending: false }).limit(1).maybeSingle(),
    sb.from('v_catalog_track_telemetry').select('baseline_at').eq('catalog_track_id', track.id).maybeSingle(),
    sb.from('song_snapshots').select('id').eq('catalog_track_id', track.id).order('captured_at').order('id').limit(1).maybeSingle(),
    loadIntermediate(),
  ]);
  for (const response of [oldRes, currentRes, baselineRes, firstRes]) if (response.error) throw response.error;
  const daily = new Map<string, SnapshotHeader>();
  for (const snap of intermediate) daily.set(calendarDate(snap.captured_at), snap);
  const historyHeaders: SnapshotHeader[] = [...(oldRes.data ? [oldRes.data] : []), ...daily.values()];
  const selected = new Map<string, SnapshotHeader>();
  for (const snap of [...historyHeaders, ...(currentRes.data ? [currentRes.data] : [])]) selected.set(snap.id, snap);
  const bySnapshot = new Map<string, PlaylistReading[]>();
  const ids = Array.from(selected.keys());
  if (ids.length) for (let offset = 0; ; offset += 1000) {
    const { data, error } = await sb.from('song_snapshot_playlists')
      .select('snapshot_id,spotify_playlist_id,name,owner,plays_7d,plays_12m,added_at')
      .in('snapshot_id', ids).order('snapshot_id').order('position').order('id').range(offset, offset + 999);
    if (error) throw error;
    for (const row of data ?? []) {
      const group = bySnapshot.get(row.snapshot_id) ?? [];
      group.push(row); bySnapshot.set(row.snapshot_id, group);
    }
    if ((data?.length ?? 0) < 1000) break;
  }
  const withRows = (s: SnapshotHeader): Reading => ({ ...s, playlists: bySnapshot.get(s.id) ?? [] });
  return {
    spotify_track_id: track.spotify_track_id, track_name: track.track_name, artist_name: track.artist_name,
    baseline_id: firstRes.data?.id ?? null, baseline_at: baselineRes.data?.baseline_at ?? null,
    history: historyHeaders.map(withRows), current: currentRes.data ? withRows(currentRes.data) : null,
  };
}

export async function refreshHistoricalClosure(sb: SupabaseClient, track: CatalogClosureTrack, userId?: string) {
  const input = await loadTrack(sb, track);
  const report = buildHistoricalClosure([input], HISTORICAL_PERIOD.start, HISTORICAL_PERIOD.end);
  const item = report.tracks[0];
  if (!item) throw new Error('closure_missing_track');
  const bytes = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(JSON.stringify({ version: report.version, input })));
  const fingerprint = Array.from(new Uint8Array(bytes), b => b.toString(16).padStart(2, '0')).join('');
  const document = { ...item, type: report.type, version: report.version, start: report.start, end: report.end, days: report.days, caveats: report.caveats };
  const values = {
    spotify_track_id: track.spotify_track_id, catalog_track_id: track.id,
    start_date: report.start, end_date: report.end, days: report.days,
    record_type: report.type, status: item.status, method_version: report.version,
    estimated_playlist_streams: item.estimated_playlist_streams,
    playlists_observed: item.playlists_observed, playlists_estimated: item.playlists_estimated,
    source_fingerprint: fingerprint, report: document, updated_at: new Date().toISOString(),
    ...(userId ? { generated_by: userId } : {}),
  };
  // Compare-and-swap keeps a batch refresh from overwriting a newer ingest result.
  for (let attempt = 0; attempt < 3; attempt++) {
    const { data: existing, error: readError } = await sb.from('historical_closures')
      .select('id,source_fingerprint,report').eq('spotify_track_id', track.spotify_track_id)
      .eq('start_date', report.start).eq('end_date', report.end).maybeSingle();
    if (readError) throw readError;
    if (existing) {
      const oldReference = existing.report?.current_captured_at;
      const previousTime = typeof oldReference === 'string' ? Date.parse(oldReference) : -Infinity;
      const currentTime = item.current_captured_at ? Date.parse(item.current_captured_at) : -Infinity;
      if (existing.source_fingerprint === fingerprint || previousTime > currentTime) return { changed: false, status: existing.report?.status ?? item.status };
      const { data, error } = await sb.from('historical_closures').update(values)
        .eq('id', existing.id).eq('source_fingerprint', existing.source_fingerprint).select('id');
      if (error) throw error;
      if (data?.length) return { changed: true, status: item.status };
    } else {
      const { error } = await sb.from('historical_closures').insert(values);
      if (!error) return { changed: true, status: item.status };
      if (error.code !== '23505') throw error;
    }
  }
  throw new Error('closure_concurrent_refresh_retry');
}

export async function refreshExistingHistoricalClosures(sb: SupabaseClient, spotifyTrackId: string | null) {
  if (!spotifyTrackId) return;
  const { data, error } = await sb.from('historical_closures').select('catalog_track_id')
    .eq('spotify_track_id', spotifyTrackId).eq('start_date', HISTORICAL_PERIOD.start).eq('end_date', HISTORICAL_PERIOD.end).maybeSingle();
  if (error) throw error;
  if (!data?.catalog_track_id) return;
  const { data: track, error: trackError } = await sb.from('catalog_tracks')
    .select('id,spotify_track_id,track_name,artist_name').eq('id', data.catalog_track_id).maybeSingle();
  if (trackError) throw trackError;
  if (track) await refreshHistoricalClosure(sb, track);
}