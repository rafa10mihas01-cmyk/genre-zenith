import { createClient } from 'npm:@supabase/supabase-js@2';
import { requireTeamAccess } from '../_shared/auth.ts';
import { HISTORICAL_PERIOD, refreshHistoricalClosure } from '../_shared/historical-closure-store.ts';

const cors = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization,x-client-info,apikey,content-type,x-supabase-client-platform,x-supabase-client-platform-version,x-supabase-client-runtime,x-supabase-client-runtime-version',
  'Access-Control-Allow-Methods': 'POST,OPTIONS',
};
const json = (data: unknown, status = 200) => new Response(JSON.stringify(data), { status, headers: { ...cors, 'Content-Type': 'application/json' } });

Deno.serve(async req => {
  if (req.method === 'OPTIONS') return new Response(null, { headers: cors });
  if (req.method !== 'POST') return json({ error: 'method_not_allowed' }, 405);
  const access = await requireTeamAccess(req);
  if (!access.ok) return access.resp;
  let body: { catalog_track_id?: string; offset?: number; limit?: number };
  try { body = await req.json(); } catch { return json({ error: 'invalid_json' }, 400); }
  if (!body || typeof body !== 'object' || Array.isArray(body)) return json({ error: 'invalid_body' }, 400);
  if (body.catalog_track_id && (typeof body.catalog_track_id !== 'string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(body.catalog_track_id))) return json({ error: 'invalid_track' }, 400);
  const offset = body.offset ?? 0, limit = body.limit ?? 25;
  if (!Number.isInteger(offset) || offset < 0 || !Number.isInteger(limit) || limit < 1 || limit > 25) return json({ error: 'invalid_pagination' }, 400);
  const url = Deno.env.get('SUPABASE_URL'), key = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY');
  if (!url || !key) return json({ error: 'configuration_missing' }, 500);
  const sb = createClient(url, key, { auth: { persistSession: false, autoRefreshToken: false } });
  try {
    let query = sb.from('catalog_tracks').select('id,spotify_track_id,track_name,artist_name', { count: 'exact' }).order('id');
    query = body.catalog_track_id ? query.eq('id', body.catalog_track_id) : query.eq('status', 'active').range(offset, offset + limit - 1);
    const { data: tracks, error, count } = await query;
    if (error) throw error;
    const results: Array<{ id: string; changed: boolean; status: string }> = [];
    const failures: Array<{ id: string; error: string }> = [];
    // Small batches, no Spotify calls, no queue mutations, no new worker.
    for (let i = 0; i < (tracks?.length ?? 0); i += 4) await Promise.all((tracks ?? []).slice(i, i + 4).map(async track => {
      try { results.push({ id: track.id, ...await refreshHistoricalClosure(sb, track, access.userId) }); }
      catch (e) { console.error('historical_closure_track_failed', track.id, (e as Error).message); failures.push({ id: track.id, error: 'closure_refresh_failed' }); }
    }));
    const nextOffset = offset + (tracks?.length ?? 0);
    return json({ ...HISTORICAL_PERIOD, days: 122, total: count ?? 0, processed: results.length, results, failures,
      next_offset: !body.catalog_track_id && nextOffset < (count ?? 0) ? nextOffset : null });
  } catch (e) { console.error('historical_closure_failed', (e as Error).message); return json({ error: 'closure_failed' }, 500); }
});