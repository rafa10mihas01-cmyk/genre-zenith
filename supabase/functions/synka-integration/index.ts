// synka-integration — entrada única para a SYNKA (sem login de equipe).
// Auth: header x-synka-key === SYNKA_INTEGRATION_KEY.
// POST { action: "next", skip_ids?: uuid[] }
// POST { action: "build", request_id, playlist_id | spotify_playlist_id, track_ids: string[] }
// POST { action: "insert_target" | "remove_target", request_id, spotify_playlist_id, track_id, positions: number[] }
import { corsHeaders } from "npm:@supabase/supabase-js@2/cors";
import { createClient } from "npm:@supabase/supabase-js@2";
import { z } from "npm:zod@3";
import { getAppToken, getUserToken } from "../_shared/spotify-client.ts";
import {
  addPlaylistTracks, listPlaylistTrackRefs, listPlaylistTracksRich, removePlaylistTracks,
} from "../_shared/spotify-playlist.ts";
import {
  acquirePlaylistLock, finishPlaylistOperation, formatPlaylistError, releasePlaylistLock,
} from "../_shared/playlist-lock.ts";
import { computeIdentityHash } from "../_shared/track-matching.ts";
import { getProtectedTracksForPlaylist } from "../_shared/protected-tracks.ts";

const sb = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!);
const jr = (p: unknown, status = 200) =>
  new Response(JSON.stringify(p), { status, headers: { ...corsHeaders, "Content-Type": "application/json" } });

function safeEq(a: string, b: string) {
  if (a.length !== b.length) return false;
  let r = 0;
  for (let i = 0; i < a.length; i++) r |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return r === 0;
}

const TRACK_ID = z.string().regex(/^[A-Za-z0-9]{22}$/);
const Body = z.union([
  z.object({ action: z.literal("next"), skip_ids: z.array(z.string().uuid()).max(1000).optional() }),
  z.object({
    action: z.literal("build"),
    request_id: z.string().min(1).max(200),
    playlist_id: z.string().uuid().optional(),
    spotify_playlist_id: z.string().regex(/^[A-Za-z0-9]{22}$/).optional(),
    track_ids: z.array(TRACK_ID).min(1).max(10000),
  }).refine((b) => b.playlist_id || b.spotify_playlist_id, { message: "playlist_id or spotify_playlist_id required", path: ["playlist_id"] }),
  ...(["insert_target", "remove_target"] as const).map((a) => z.object({
    action: z.literal(a),
    request_id: z.string().min(1).max(200),
    spotify_playlist_id: z.string().regex(/^[A-Za-z0-9]{22}$/),
    track_id: TRACK_ID,
    positions: z.array(z.number().int().min(1)).min(1).max(50)
      .refine((p) => new Set(p).size === p.length, "positions must be unique"),
  })),
] as any);

async function tokenFor(pl: any) {
  return pl.owner_spotify_user_id ? (await getUserToken(pl.owner_spotify_user_id)).token : await getAppToken();
}

// Lê do Spotify e grava a lista guardada (managed_playlist_tracks).
async function readAndStore(pl: any, token: string) {
  const rich = await listPlaylistTracksRich(pl.spotify_playlist_id, token, {
    max: 10000,
    fields: "items(added_at,track(id,name,duration_ms,external_ids,artists(name),album(images)),item(id,name,duration_ms,external_ids,artists(name),album(images))),next",
  });
  const rows = rich.filter((t) => t.spotify_track_id).map((t) => ({
    playlist_id: pl.id, spotify_track_id: t.spotify_track_id, track_name: t.name || null,
    artist_name: t.artists || null, album_cover: t.album_cover, position: t.position - 1,
    added_at: t.added_at, duration_ms: t.duration_ms, isrc: t.isrc,
  }));
  // A tabela aceita uma linha por faixa; repetições ficam só na resposta.
  const seen = new Set<string>();
  const stored = rows.filter((r) => !seen.has(r.spotify_track_id) && seen.add(r.spotify_track_id));
  const { error: delErr } = await sb.from("managed_playlist_tracks").delete().eq("playlist_id", pl.id);
  if (delErr) throw new Error(`delete: ${delErr.message}`);
  for (let i = 0; i < stored.length; i += 500) {
    const { error } = await sb.from("managed_playlist_tracks").insert(stored.slice(i, i + 500));
    if (error) throw new Error(`insert: ${error.message}`);
  }
  const hash = await computeIdentityHash(rows.map((r) => ({ isrc: r.isrc, spotify_track_id: r.spotify_track_id as string })));
  await sb.from("managed_playlists").update({
    tracks_count: rows.length, tracks_hash: hash, last_metrics_at: new Date().toISOString(),
  }).eq("id", pl.id);
  return rows.map((r) => ({
    position: r.position + 1, spotify_track_id: r.spotify_track_id, title: r.track_name, artists: r.artist_name,
  }));
}

async function campaignAllocatedIds(): Promise<Set<string>> {
  const { data } = await sb.from("campaign_eco_allocations").select("managed_playlist_id");
  return new Set((data ?? []).map((r: any) => r.managed_playlist_id).filter(Boolean));
}

const PL_COLS = "id,name,followers,spotify_playlist_id,spotify_url,owner_spotify_user_id,playlist_type,archived_at,genre_id,execution_mode";

async function handleNext(skip: string[]) {
  const { data: g } = await sb.from("genres").select("id").eq("nome", "funk").maybeSingle();
  if (!g) return jr({ ok: false, error: "genre_funk_not_found" }, 500);
  const excluded = await campaignAllocatedIds();
  for (const id of skip) excluded.add(id);
  const { data, error } = await sb.from("managed_playlists").select(PL_COLS)
    .eq("genre_id", g.id).eq("playlist_type", "CATALOG").is("archived_at", null)
    .is("synka_built_at", null).eq("execution_mode", "API_READY").not("spotify_playlist_id", "is", null)
    .order("followers", { ascending: false, nullsFirst: false }).limit(1000);
  if (error) return jr({ ok: false, error: error.message }, 500);
  const pl = (data ?? []).find((p: any) => !excluded.has(p.id));
  if (!pl) return jr({ ok: true, playlist: null });

  const lock = await acquirePlaylistLock(sb, pl.id, "AUTO_SYNC", null);
  if (!lock.ok) return jr({ ok: false, error: "playlist_locked", playlist_id: pl.id }, 423);
  try {
    const stored = await readAndStore(pl, await tokenFor(pl));
    const prot = new Set((await getProtectedTracksForPlaylist(sb, { managed_playlist_id: pl.id })).map((t) => t.spotify_track_id));
    const tracks = stored.map((t) => ({ ...t, is_campaign: prot.has(t.spotify_track_id as string) }));
    await finishPlaylistOperation(sb, lock, { status: "success", tracks_after: tracks.length });
    return jr({
      ok: true,
      playlist: {
        id: pl.id, spotify_playlist_id: pl.spotify_playlist_id,
        spotify_url: pl.spotify_url ?? `https://open.spotify.com/playlist/${pl.spotify_playlist_id}`,
        name: pl.name, saves: pl.followers, tracks,
      },
    });
  } catch (e) {
    await finishPlaylistOperation(sb, lock, { status: "failed", error: formatPlaylistError(e) });
    return jr({ ok: false, error: formatPlaylistError(e), playlist_id: pl.id }, 502);
  } finally {
    await releasePlaylistLock(sb, lock);
  }
}

async function notify(payload: unknown) {
  const url = Deno.env.get("SYNKA_CALLBACK_URL");
  if (!url) return { sent: false, error: "SYNKA_CALLBACK_URL not set" };
  try {
    const r = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-synka-key": Deno.env.get("SYNKA_INTEGRATION_KEY")! },
      body: JSON.stringify(payload),
    });
    return { sent: r.ok, status: r.status };
  } catch (e) {
    return { sent: false, error: (e as Error).message };
  }
}

async function findPlaylist(b: { playlist_id?: string; spotify_playlist_id?: string }) {
  const q = sb.from("managed_playlists").select(PL_COLS);
  const { data } = b.playlist_id
    ? await q.eq("id", b.playlist_id).maybeSingle()
    : await q.eq("spotify_playlist_id", b.spotify_playlist_id!).is("archived_at", null).limit(1).maybeSingle();
  return data as any;
}

// Posições (1-based) de cada faixa de campanha na lista atual do Spotify.
function positionsOf(ids: (string | null)[], id: string) {
  return ids.flatMap((x, i) => (x === id ? [i + 1] : []));
}

async function handleBuild(b: { request_id: string; playlist_id?: string; spotify_playlist_id?: string; track_ids: string[] }) {
  const pl0 = await findPlaylist(b);
  if (!pl0) return jr({ ok: false, request_id: b.request_id, error: "playlist_not_found" }, 404);
  b = { ...b, playlist_id: pl0.id };
  // Idempotência: o mesmo request_id nunca grava duas vezes.
  const { error: insErr } = await sb.from("synka_build_requests")
    .insert({ request_id: b.request_id, playlist_id: b.playlist_id });
  if (insErr) {
    const { data: prev } = await sb.from("synka_build_requests").select("*").eq("request_id", b.request_id).maybeSingle();
    if (prev) return jr({ ok: prev.status === "success", duplicate: true, status: prev.status, result: prev.result }, 200);
    return jr({ ok: false, error: insErr.message }, 500);
  }
  const finish = async (status: string, result: unknown, http: number) => {
    await sb.from("synka_build_requests").update({ status, result, finished_at: new Date().toISOString() })
      .eq("request_id", b.request_id);
    return jr(result, http);
  };

  const pl = pl0;
  if (pl.playlist_type === "CAMPAIGN") return finish("rejected", { ok: false, error: "campaign_playlist" }, 409);
  if (pl.archived_at || !pl.spotify_playlist_id) return finish("rejected", { ok: false, error: "playlist_not_eligible" }, 409);
  const spotifyUrl = pl.spotify_url ?? `https://open.spotify.com/playlist/${pl.spotify_playlist_id}`;

  const lock = await acquirePlaylistLock(sb, pl.id, "MAINTENANCE", null);
  if (!lock.ok) {
    // Libera o request_id para a SYNKA tentar de novo depois.
    await sb.from("synka_build_requests").delete().eq("request_id", b.request_id);
    return jr({ ok: false, error: "playlist_locked", retry: true }, 423);
  }
  let result: any;
  let http = 200;
  try {
    const token = await tokenFor(pl);
    const prot = await getProtectedTracksForPlaylist(sb, { managed_playlist_id: pl.id });
    const refs = await listPlaylistTrackRefs(pl.spotify_playlist_id, token);
    // Faixas de campanha precisam ficar exatamente nas mesmas posições.
    const curIds = refs.map((r) => r.id);
    const moved = [...new Set(prot.map((t) => t.spotify_track_id))].filter((id) =>
      positionsOf(curIds, id).join(",") !== positionsOf(b.track_ids, id).join(","));
    if (moved.length) throw Object.assign(new Error(`campaign_tracks_moved: ${moved.join(",")}`), { reject: true });
    const before = refs.length;
    const uniq = [...new Set(refs.map((r) => r.uri))];
    if (uniq.length) await removePlaylistTracks(pl.spotify_playlist_id, uniq, token);
    // Insere na ordem exata (repetições intencionais mantidas).
    await addPlaylistTracks(pl.spotify_playlist_id, b.track_ids.map((id) => `spotify:track:${id}`), token);
    const finalTracks = await readAndStore(pl, token);
    const matches = finalTracks.length === b.track_ids.length &&
      finalTracks.every((t, i) => t.spotify_track_id === b.track_ids[i]);
    const now = new Date().toISOString();
    await sb.from("managed_playlists").update({ synka_built_at: now }).eq("id", pl.id);
    await finishPlaylistOperation(sb, lock, {
      status: "success", tracks_before: before, tracks_after: finalTracks.length, divergence_count: matches ? 0 : 1,
    });
    result = {
      ok: true, request_id: b.request_id, playlist_id: pl.id, spotify_url: spotifyUrl,
      matches_requested: matches, synka_built_at: now, final_tracks: finalTracks,
    };
  } catch (e) {
    const err = formatPlaylistError(e);
    await finishPlaylistOperation(sb, lock, { status: "failed", error: err });
    let finalTracks: unknown = null;
    try { finalTracks = await readAndStore(pl, await tokenFor(pl)); } catch { /* best effort */ }
    result = { ok: false, request_id: b.request_id, playlist_id: pl.id, spotify_url: spotifyUrl, error: err, final_tracks: finalTracks };
    http = 502;
  } finally {
    await releasePlaylistLock(sb, lock);
  }
  result.callback = await notify({ event: "build_finished", ...result });
  return finish(result.ok ? "success" : "failed", result, http);
}

type TargetReq = { action: "insert_target" | "remove_target"; request_id: string; spotify_playlist_id: string; track_id: string; positions: number[] };

async function handleTarget(b: TargetReq) {
  const pl = await findPlaylist(b);
  if (!pl) return jr({ ok: false, request_id: b.request_id, error: "playlist_not_found" }, 404);
  const { error: insErr } = await sb.from("synka_build_requests").insert({ request_id: b.request_id, playlist_id: pl.id });
  if (insErr) {
    const { data: prev } = await sb.from("synka_build_requests").select("*").eq("request_id", b.request_id).maybeSingle();
    if (prev) return jr({ ...(prev.result ?? {}), ok: prev.status === "success", duplicate: true, request_id: b.request_id }, 200);
    return jr({ ok: false, error: insErr.message }, 500);
  }
  const finish = async (status: string, result: unknown, http: number) => {
    await sb.from("synka_build_requests").update({ status, result, finished_at: new Date().toISOString() }).eq("request_id", b.request_id);
    return jr(result, http);
  };
  const reject = (error: string, http = 409) => finish("rejected", { ok: false, request_id: b.request_id, error }, http);
  if (pl.playlist_type === "CAMPAIGN" && b.action !== "insert_target") return reject("campaign_playlist");
  if (pl.archived_at) return reject("playlist_not_eligible");

  const lock = await acquirePlaylistLock(sb, pl.id, "MAINTENANCE", null);
  if (!lock.ok) {
    await sb.from("synka_build_requests").delete().eq("request_id", b.request_id);
    return jr({ ok: false, request_id: b.request_id, error: "playlist_locked", retry: true }, 423);
  }
  let result: any; let http = 200;
  const uri = `spotify:track:${b.track_id}`;
  const pos = [...b.positions].sort((x, y) => x - y);
  try {
    const token = await tokenFor(pl);
    const refs = await listPlaylistTrackRefs(pl.spotify_playlist_id, token);
    const ids = refs.map((r) => r.id);
    const before = refs.length;
    if (b.action === "insert_target") {
      if (pos[pos.length - 1] > before + pos.length) throw Object.assign(new Error("position_out_of_range"), { reject: true });
      // Inserção crescente: cada posição pedida vale para a lista final.
      for (const p of pos) await addPlaylistTracks(pl.spotify_playlist_id, [uri], token, { position: p - 1 });
    } else {
      const prot = await getProtectedTracksForPlaylist(sb, { managed_playlist_id: pl.id });
      if (prot.some((t) => t.spotify_track_id === b.track_id)) throw Object.assign(new Error("campaign_track"), { reject: true });
      const occ = positionsOf(ids, b.track_id);
      const bad = pos.filter((p) => !occ.includes(p));
      if (bad.length) throw Object.assign(new Error(`position_mismatch: ${bad.join(",")}`), { reject: true });
      // Spotify remove todas as ocorrências; as que ficam voltam para a posição final.
      const keep = occ.filter((p) => !pos.includes(p)).map((p) => p - pos.filter((x) => x < p).length);
      await removePlaylistTracks(pl.spotify_playlist_id, [uri], token);
      for (const p of keep) await addPlaylistTracks(pl.spotify_playlist_id, [uri], token, { position: p - 1 });
    }
    const finalTracks = await readAndStore(pl, token);
    const finalIds = finalTracks.map((t) => t.spotify_track_id);
    const expected = b.action === "insert_target"
      ? pos.every((p) => finalIds[p - 1] === b.track_id) && finalTracks.length === before + pos.length
      : finalTracks.length === before - pos.length;
    await finishPlaylistOperation(sb, lock, { status: "success", tracks_before: before, tracks_after: finalTracks.length, divergence_count: expected ? 0 : 1 });
    result = { ok: true, request_id: b.request_id, action: b.action, playlist_id: pl.id, spotify_playlist_id: pl.spotify_playlist_id, matches_requested: expected, final_tracks: finalTracks };
  } catch (e) {
    const err = formatPlaylistError(e);
    await finishPlaylistOperation(sb, lock, { status: "failed", error: err });
    let finalTracks: unknown = null;
    try { finalTracks = await readAndStore(pl, await tokenFor(pl)); } catch { /* best effort */ }
    result = { ok: false, request_id: b.request_id, action: b.action, playlist_id: pl.id, spotify_playlist_id: pl.spotify_playlist_id, error: err, final_tracks: finalTracks };
    http = (e as any)?.reject ? 409 : 502;
  } finally {
    await releasePlaylistLock(sb, lock);
  }
  result.callback = await notify({ event: `${b.action}_finished`, ...result });
  return finish(result.ok ? "success" : "failed", result, http);
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: corsHeaders });
  const expected = Deno.env.get("SYNKA_INTEGRATION_KEY") ?? "";
  const got = req.headers.get("x-synka-key") ?? "";
  if (!expected || !safeEq(got, expected)) return jr({ ok: false, error: "unauthorized" }, 401);
  if (req.method !== "POST") return jr({ ok: false, error: "method_not_allowed" }, 405);
  let raw: unknown;
  try { raw = await req.json(); } catch { return jr({ ok: false, error: "invalid_json" }, 400); }
  const p = Body.safeParse(raw);
  if (!p.success) return jr({ ok: false, error: p.error.flatten().fieldErrors }, 400);
  const d: any = p.data;
  if (d.action === "next") return handleNext(d.skip_ids ?? []);
  if (d.action === "build") return handleBuild(d);
  return handleTarget(d);
});
