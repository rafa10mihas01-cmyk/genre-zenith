// Public endpoint: returns SANITIZED campaign plan + live tracking data for a share token.
// READ-ONLY — não muta banco. Criação de deal é responsabilidade do approve-campaign-plan.
import { corsHeaders } from "npm:@supabase/supabase-js@2/cors";
import { createClient } from "npm:@supabase/supabase-js@2";
import { checkRateLimit, clientIp, rateLimitResponse } from "../_shared/rate-limit.ts";
import { buildEcoPlan } from "../_shared/computeEcoPlan.ts";
import { gateCampaignAccess } from "../_shared/portal-auth.ts";


const SUPABASE_URL = Deno.env.get("SUPABASE_URL")!;
const SERVICE_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;

function jr(p: unknown, status = 200) {
  return new Response(JSON.stringify(p), {
    status,
    headers: { ...corsHeaders, "Content-Type": "application/json" },
  });
}

// Whitelist do que o cliente pode ver do simulation_snapshot.
// Tudo que envolve custo interno, margem, preço de compra ou multiplicadores fica fora.
function sanitizeSnapshot(raw: any): Record<string, unknown> | null {
  if (!raw || typeof raw !== "object") return null;
  // `modo` é necessário pra buildEcoPlaylistPlan calcular startDay/ecoFloorDay
  // igual ao painel interno. Sem ele, o plano público acaba com posições
  // diferentes e os valores das linhas não batem com o que o operador vê.
  const allowed = ["clientPriceTotal", "meta", "days", "effectiveDays", "curva", "splitOrganicPct", "modo"];
  const out: Record<string, unknown> = {};
  for (const k of allowed) {
    if (raw[k] !== undefined) out[k] = raw[k];
  }
  // Dentro de `music`, expõe apenas o que o cliente precisa: spotifyTrackId
  // (cards de leitura pública) + top200Position/top200StreamsDay/baselineStreamsDay
  // (chartTier — define a posição final de cada playlist no plano).
  const m = raw.music && typeof raw.music === "object" ? raw.music : null;
  if (m) {
    const safe: Record<string, unknown> = {};
    if (typeof m.spotifyTrackId === "string" && m.spotifyTrackId.length > 0) safe.spotifyTrackId = m.spotifyTrackId;
    if (m.top200Position != null) safe.top200Position = m.top200Position;
    if (m.top200Pos != null && safe.top200Position == null) safe.top200Position = m.top200Pos;
    if (m.top200StreamsDay != null) safe.top200StreamsDay = m.top200StreamsDay;
    if (m.baselineStreamsDay != null) safe.baselineStreamsDay = m.baselineStreamsDay;
    if (Object.keys(safe).length > 0) out.music = safe;
  }
  return out;
}


Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: corsHeaders });

  // Rate limit por IP — mesmo padrão do get-client-campaign-public (120 rpm/IP).
  const ip = clientIp(req);
  const rl = await checkRateLimit(`getSharedCampaignPlan:${ip}`, 60, 120);
  if (!rl.allowed) return rateLimitResponse(corsHeaders);


  let token = "";
  let view = "";
  try {
    const body = await req.json();
    token = String(body?.token ?? "").trim();
    view = String(body?.view ?? "").trim();
  } catch (_) { /* ignore */ }

  if (!token || token.length < 16 || !/^[a-zA-Z0-9_-]+$/.test(token)) {
    return jr({ error: "invalid_token" }, 400);
  }
  const isMapView = view === "mapa";

  // Acesso público token-only: quem tem o link entra direto.
  // Token é unguessable (>=16 chars, base64url) e revogável via rotação em campaigns.public_plan_token.

  const supabase = createClient(SUPABASE_URL, SERVICE_KEY);

  // Lê só o estritamente necessário pro portal do cliente.
  const { data: campRaw, error: cErr } = await supabase
    .from("campaigns")
    .select("id, deal_id, client_id, track_name, artist, cover_url, spotify_track_url, spotify_track_id, goal_plays, status, started_at, deadline, simulation_snapshot, total_delivered, client_approved_at, client_rejected_at, client_adjustment_request, collection_mode, engagement_multiplier, token_expires_at, token_revoked_at")
    .eq("public_plan_token", token)
    .maybeSingle();

  if (cErr) return jr({ error: cErr.message }, 500);
  if (!campRaw) return jr({ error: "not_found" }, 404);

  // Hardening 4.B.1.B: TTL + revogação obrigatórios.
  if ((campRaw as { token_revoked_at?: string | null }).token_revoked_at) {
    return jr({ error: "token_revoked" }, 410);
  }
  const exp = (campRaw as { token_expires_at?: string | null }).token_expires_at;
  if (exp && new Date(exp).getTime() < Date.now()) {
    return jr({ error: "token_expired" }, 410);
  }

  // Link expira automaticamente quando a campanha é encerrada.
  const closedAt = (campRaw as { closed_at?: string | null }).closed_at ?? null;
  if (campRaw.status === "completed" || closedAt) {
    return jr({ error: "campaign_closed", message: "Campanha encerrada" }, 404);
  }

  // Gate por PIN — só no portal completo. Modo mapa (?view=mapa) é sempre público.
  let gateEmail: string | null = null;
  let jwtCampaignId: string | null = null;
  {
    const auth = req.headers.get("authorization") || req.headers.get("Authorization") || "";
    let jwtRaw = "";
    if (auth.toLowerCase().startsWith("bearer ")) jwtRaw = auth.slice(7).trim();
    if (!jwtRaw) jwtRaw = (req.headers.get("x-portal-jwt") || "").trim();
    if (jwtRaw) {
      try {
        const { verifyAccessJwt } = await import("../_shared/campaign-access-jwt.ts");
        const p = await verifyAccessJwt(jwtRaw);
        if (p) { gateEmail = p.email ?? null; jwtCampaignId = p.campaign_id ?? null; }
      } catch (_) { /* noop */ }
    }
  }
  if (!isMapView) {
    const gate = await gateCampaignAccess(req, supabase, campRaw.id);
    if (!gate.ok) {
      console.log("[AUDIT_PORTAL] get-shared-campaign-plan GATE_DENIED", JSON.stringify({
        campaign_id: campRaw.id, campaign_token: token, email: gateEmail,
        jwt_campaign_id: jwtCampaignId, error: gate.error, status: gate.status,
      }));
      return jr({ error: gate.error }, gate.status ?? 401);
    }
    if (gate.email) gateEmail = gate.email;
  }

  // 🎯 client_type define se mostramos "expansão orgânica" no portal.
  // Só gravadora (label) recebe a narrativa de potencial orgânico —
  // artista/produtor/manager veem apenas o garantido (o orgânico fica com a engine).
  let clientType: string | null = null;
  if (campRaw.client_id) {
    const { data: cli } = await supabase
      .from("clients")
      .select("client_type")
      .eq("id", campRaw.client_id)
      .maybeSingle();
    clientType = (cli?.client_type as string | null) ?? null;
  }

  // Total entregue visível ao cliente: fonte de verdade é o Growth Engine
  // (curadores + ecossistema). `campaigns.total_delivered` é legado/cache e
  // pode chegar zerado no portal, apesar das playlists já terem coleta.
  let operationalDelivered: number | null = null;
  try {
    const { data: growthRows } = await supabase
      .rpc("fn_campaign_playlist_growth", { p_campaign_ids: [campRaw.id] });

    let total = 0;
    for (const r of (growthRows ?? []) as Array<{ attributed_to?: string | null; delta?: number | null; delivery_accumulated?: number | null }>) {
      const at = r.attributed_to ?? "";
      if (at === "organic") continue;
      if (at === "ecosystem" || at.startsWith("curator:")) {
        total += Math.max(0, Number(r.delta ?? r.delivery_accumulated ?? 0));
      }
    }
    operationalDelivered = total;
  } catch (_) { /* fallback para campaigns.total_delivered */ }

  // Payload sanitizado — sem custos, sem margens, sem campos internos.
  const camp = {
    id: campRaw.id,
    deal_id: campRaw.deal_id,
    track_name: campRaw.track_name,
    artist: campRaw.artist,
    cover_url: campRaw.cover_url,
    spotify_track_url: campRaw.spotify_track_url,
    spotify_track_id: campRaw.spotify_track_id,
    goal_plays: campRaw.goal_plays,
    status: campRaw.status,
    started_at: campRaw.started_at,
    deadline: campRaw.deadline,
    total_delivered: operationalDelivered ?? Number(campRaw.total_delivered ?? 0),
    client_approved_at: campRaw.client_approved_at,
    client_rejected_at: campRaw.client_rejected_at,
    client_adjustment_request: campRaw.client_adjustment_request,
    client_type: clientType,
    simulation_snapshot: sanitizeSnapshot(campRaw.simulation_snapshot),
  };

  const { data: allocs, error: aErr } = await supabase
    .from("campaign_eco_allocations")
    .select("id, managed_playlist_id, planned_streams, start_day, status, dispatched_at, position, genre_source, genre_affinity_score, managed_playlists(name, cover_url, followers, spotify_url, genre_id, engagement_multiplier_override)")
    .eq("campaign_id", camp.id)
    .order("planned_streams", { ascending: false });

  if (aErr) return jr({ error: aErr.message }, 500);

  const { data: snaps } = await supabase
    .from("campaign_eco_snapshots")
    .select("id, managed_playlist_id, plays_24h, plays_7d, plays_28d, captured_at, source")
    .eq("campaign_id", camp.id)
    .order("captured_at", { ascending: false })
    .limit(500);

  const { data: pkgItems } = await supabase
    .from("campaign_external_package_items")
    .select("curator_deal_id, campaign_external_packages!inner(campaign_id)")
    .eq("campaign_external_packages.campaign_id", camp.id)
    .not("curator_deal_id", "is", null);

  const dealIds = (pkgItems ?? []).map((p: any) => p.curator_deal_id).filter(Boolean);
  let proofs: any[] = [];
  if (dealIds.length > 0) {
    const { data: dp } = await supabase
      .from("delivery_proofs")
      .select("id, playlist_id, playlist_name, screenshot_url, plays_total, plays_24h, position_in_playlist, source, captured_at")
      .in("deal_id", dealIds)
      .order("captured_at", { ascending: false })
      .limit(200);
    proofs = dp ?? [];
  }

  // Leitura do client_token + uploads — agrega TODOS os curator_deals da campanha
  // (arquitetura 1:N). Antes lia só de campaigns.deal_id, deixando uploads de
  // curadores secundários invisíveis.
  let clientToken: string | null = null;
  let lastSpreadsheetUploadAt: string | null = null;
  let recentUploads: any[] = [];
  // Fonte de verdade: campaigns.collection_mode (escolha do operador no
  // momento da criação). Fallback pro deal só se a campanha não tiver valor.
  let collectionMode: "bot" | "spreadsheet" =
    (campRaw as any)?.collection_mode === "spreadsheet" ? "spreadsheet" : "bot";

  const { data: campaignDealsRaw } = await supabase
    .from("curator_deals")
    .select("id, collection_mode, created_at")
    .eq("campaign_id", camp.id)
    .order("created_at", { ascending: true });
  const campaignDeals = (campaignDealsRaw ?? []) as Array<{ id: string; collection_mode: string | null; created_at: string | null }>;
  const allDealIds = campaignDeals.map((d) => d.id);

  if (allDealIds.length > 0) {
    // client_token: primeira song do primeiro deal (legacy compat — token sempre
    // foi por song, mantemos preferência cronológica determinística).
    const { data: song } = await supabase
      .from("curator_deal_songs")
      .select("id, client_token, deal_id, created_at")
      .in("deal_id", allDealIds)
      .order("created_at", { ascending: true })
      .limit(1)
      .maybeSingle();
    if (song) clientToken = (song as any).client_token ?? null;

    // Se a campanha não tinha collection_mode, infere do conjunto de deals:
    // qualquer deal em modo spreadsheet vira "spreadsheet" pra UI.
    if (!(campRaw as any)?.collection_mode) {
      const anySpreadsheet = campaignDeals.some((d) => d.collection_mode === "spreadsheet");
      if (anySpreadsheet) collectionMode = "spreadsheet";
    }

    const { data: uploads } = await supabase
      .from("label_spreadsheet_uploads")
      .select("id, created_at, rows_imported, total_streams, status, file_name, deal_id")
      .in("deal_id", allDealIds)
      .order("created_at", { ascending: false })
      .limit(10);
    recentUploads = uploads ?? [];
    lastSpreadsheetUploadAt = (uploads as any)?.[0]?.created_at ?? null;
  }

  // Forecast — curva acumulada PLANEJADA (não real). Usa a mesma lógica
  // canônica do buildEcoPlan (plano de distribuição aprovado), só agregando
  // por dia. Cliente vê só shape + dia previsto pra meta — sem playlist,
  // sem preço, sem nomes.
  let forecast: {
    curve: Array<{ day: number; cumulative: number }>;
    goalHitDay: number | null;
    totalDays: number;
    goalPlays: number;
    startedAt: string;
    top200Position: number | null;
    top200StreamsDay: number | null;
    baselineStreamsDay: number | null;
    plannedDailyAverage: number;
  } | null = null;
  try {
    const rawSnap = campRaw.simulation_snapshot as any;
    if (rawSnap?.days && Array.isArray(rawSnap?.curva) && rawSnap.curva.length > 0) {
      // Fonte canônica = snapshot.curva[i].streamsDay (curva TOTAL da campanha,
      // inclui eco + externo + rádio). NÃO usar buildEcoPlan aqui — aquele só
      // distribui o slice do ecossistema e subestima o ritmo diário em ~10×.
      const curvaSnap = rawSnap.curva as Array<{ streamsDay?: number; cumulative?: number }>;
      const days = curvaSnap.length;
      let running = 0;
      const curve: Array<{ day: number; cumulative: number }> = [];
      let goalHitDay: number | null = null;
      const goal = campRaw.goal_plays ?? 0;
      for (let i = 0; i < days; i++) {
        const sd = Number(curvaSnap[i]?.streamsDay ?? 0);
        running += Number.isFinite(sd) ? sd : 0;
        curve.push({ day: i + 1, cumulative: Math.round(running) });
        if (goalHitDay === null && goal > 0 && running >= goal) goalHitDay = i + 1;
      }
      const plannedDailyAverage = days > 0 ? Math.round(running / days) : 0;
      const music = rawSnap.music ?? {};
      const t200p = Number(music?.top200Position);
      const t200s = Number(music?.top200StreamsDay);
      const baseline = Number(music?.baselineStreamsDay);
      forecast = {
        curve,
        goalHitDay,
        totalDays: days,
        goalPlays: goal,
        startedAt: (campRaw as any).started_at ?? new Date().toISOString(),
        top200Position: Number.isFinite(t200p) && t200p > 0 ? t200p : null,
        top200StreamsDay: Number.isFinite(t200s) && t200s > 0 ? t200s : null,
        baselineStreamsDay: Number.isFinite(baseline) && baseline >= 0 ? baseline : null,
        plannedDailyAverage,
      };
    }
  } catch (_) { /* forecast é opcional — não bloqueia a resposta */ }

  // Recorte do Top 200 autorizado pelo token da campanha. O portal não lê
  // raw_chart_daily anonimamente: recebe apenas o histórico da própria música
  // e o benchmark público necessário para os gráficos já existentes.
  let chart: {
    history: Array<{ chart_date: string; streams_day: number }>;
    latest_date: string | null;
    current_position: number | null;
    benchmark: Array<{ position: number; streams_day: number }>;
  } | null = null;
  try {
    const chartTrackId = campRaw.spotify_track_id
      ?? (campRaw.simulation_snapshot as any)?.music?.spotifyTrackId;
    if (chartTrackId) {
      const [{ data: historyRows }, { data: latestRow }] = await Promise.all([
        supabase
          .from("raw_chart_daily")
          .select("chart_date, streams_day, position")
          .eq("chart_name", "top200_br")
          .eq("spotify_track_id", chartTrackId)
          .order("chart_date", { ascending: true }),
        supabase
          .from("raw_chart_daily")
          .select("chart_date")
          .eq("chart_name", "top200_br")
          .order("chart_date", { ascending: false })
          .limit(1)
          .maybeSingle(),
      ]);
      const latestDate = (latestRow as any)?.chart_date ?? null;
      const { data: benchmarkRows } = latestDate
        ? await supabase
          .from("raw_chart_daily")
          .select("position, streams_day")
          .eq("chart_name", "top200_br")
          .eq("chart_date", latestDate)
          .order("position", { ascending: true })
        : { data: [] as any[] };
      const current = (historyRows ?? []).find((r: any) => r.chart_date === latestDate);
      chart = {
        history: (historyRows ?? []).map((r: any) => ({
          chart_date: r.chart_date,
          streams_day: Number(r.streams_day ?? 0),
        })),
        latest_date: latestDate,
        current_position: current?.position == null ? null : Number(current.position),
        benchmark: (benchmarkRows ?? []).map((r: any) => ({
          position: Number(r.position),
          streams_day: Number(r.streams_day ?? 0),
        })),
      };
    }
  } catch (_) { /* chart é opcional — não bloqueia a resposta */ }

  // Genres used: agrega gêneros vindos por afinidade (top 3 por score).
  // Se nenhuma alloc tem genre_source='affinity', devolve [] (cliente esconde o chip).
  let genresUsed: Array<{ name: string; score: number }> = [];
  try {
    const affAllocs = (allocs ?? []).filter((a: any) => a.genre_source === "affinity");
    if (affAllocs.length > 0) {
      const byGenre = new Map<string, { score: number; weight: number }>();
      for (const a of affAllocs) {
        const gid = (a as any).managed_playlists?.genre_id;
        const score = Number((a as any).genre_affinity_score ?? 0);
        if (!gid || !(score > 0)) continue;
        const cur = byGenre.get(gid);
        if (cur) {
          cur.score = Math.max(cur.score, score);
          cur.weight += Number((a as any).planned_streams ?? 1);
        } else {
          byGenre.set(gid, { score, weight: Number((a as any).planned_streams ?? 1) });
        }
      }
      const ids = [...byGenre.keys()];
      if (ids.length > 0) {
        const { data: gRows } = await supabase.from("genres").select("id, nome").in("id", ids);
        const nameById = new Map((gRows ?? []).map((g: any) => [g.id, g.nome as string]));
        genresUsed = ids
          .map(id => ({ name: nameById.get(id) ?? "Vizinho", score: byGenre.get(id)!.score }))
          .sort((a, b) => b.score - a.score)
          .slice(0, 3);
      }
    }
  } catch (_) { /* genres_used é opcional */ }

  // Resumo de plays orgânicos/algorítmicos vindos de superfícies não
  // cadastradas no deal (Rádio, Mixes, Daily Mix, Discover Weekly...).
  // Pega o último snapshot por playlist e soma — proxy de tração algorítmica.
  const organicSummary: { total_plays: number; by_kind: Record<string, number> } = {
    total_plays: 0,
    by_kind: {},
  };
  try {
    if (dealId) {
      const { data: organicRows } = await supabase
        .from("organic_plays_snapshots")
        .select("spotify_playlist_id, playlist_name, kind, plays_7d, plays_28d, plays_24h, captured_at")
        .eq("deal_id", dealId)
        .order("captured_at", { ascending: false })
        .limit(1000);
      const seen = new Set<string>();
      for (const r of (organicRows ?? []) as any[]) {
        const key = r.spotify_playlist_id ?? `name:${(r.playlist_name ?? "").toLowerCase()}`;
        if (!key || seen.has(key)) continue;
        seen.add(key);
        const v = Number(r.plays_7d ?? r.plays_28d ?? r.plays_24h ?? 0);
        if (!Number.isFinite(v) || v <= 0) continue;
        const k = String(r.kind ?? "algorithmic");
        organicSummary.by_kind[k] = (organicSummary.by_kind[k] ?? 0) + v;
        organicSummary.total_plays += v;
      }
    }
  } catch (_) { /* organic_summary é opcional */ }

  console.log("[AUDIT_PORTAL] get-shared-campaign-plan OK", JSON.stringify({
    campaign_id: campRaw.id,
    campaign_token: token,
    email: gateEmail,
    is_admin: gateEmail ? gateEmail.endsWith("@nexengine") || gateEmail.includes("admin") : false,
    jwt_campaign_id: jwtCampaignId,
    allocations_count: (allocs ?? []).length,
    playlists_count: (allocs ?? []).length,
    proofs_count: proofs.length,
    organic_count: Object.keys(organicSummary.by_kind ?? {}).length,
    organic_total_plays: organicSummary.total_plays,
    snapshot_count: (snaps ?? []).length,
    collection_mode: collectionMode,
    has_forecast: Boolean(forecast),
  }));

  return jr({
    campaign: camp,
    allocations: allocs ?? [],
    snapshots: snaps ?? [],
    proofs,
    client_token: clientToken,
    last_spreadsheet_upload_at: lastSpreadsheetUploadAt,
    recent_uploads: recentUploads,
    collection_mode: collectionMode,
    forecast,
    chart,
    genres_used: genresUsed,
    organic_summary: organicSummary,
    // compat: até o portal antigo migrar
    has_spotify_access: collectionMode !== "spreadsheet",
  });
});

