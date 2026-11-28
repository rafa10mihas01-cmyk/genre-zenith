/** Read-only historical closure. Never writes observations, baselines or schedules. */
export type PlaylistReading = {
  spotify_playlist_id: string | null;
  name: string;
  owner: string | null;
  plays_7d: number | null;
  plays_12m: number | null;
  added_at: string | null;
};
export type Reading = {
  id: string;
  captured_at: string;
  processing_error: string | null;
  playlists: PlaylistReading[];
};
export type ClosureTrack = {
  spotify_track_id: string;
  track_name: string;
  artist_name: string;
  baseline_id: string | null;
  baseline_at: string | null;
  history: Reading[];
  current: Reading | null;
};
const DAY = 86_400_000;
const numberOrNull = (value: number | null) =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : null;
const dateDay = (value: string) => Date.parse(`${value.slice(0, 10)}T00:00:00Z`) / DAY;
export const calendarDate = (value: string) => new Intl.DateTimeFormat('en-CA', {
  timeZone: 'America/Sao_Paulo', year: 'numeric', month: '2-digit', day: '2-digit',
}).format(new Date(value));
const fallbackKey = (p: PlaylistReading) =>
  `${p.name.normalize('NFKC').trim().toLocaleLowerCase('pt-BR')}|${(p.owner ?? '').normalize('NFKC').trim().toLocaleLowerCase('pt-BR')}`;

export function buildHistoricalClosure(tracks: ClosureTrack[], start: string, end: string) {
  const startDay = dateDay(start), endDay = dateDay(end);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(start) || !/^\d{4}-\d{2}-\d{2}$/.test(end)
    || !Number.isFinite(startDay) || !Number.isFinite(endDay) || endDay <= startDay
    || new Date(startDay * DAY).toISOString().slice(0, 10) !== start
    || new Date(endDay * DAY).toISOString().slice(0, 10) !== end) throw new Error('Período inválido');
  const days = endDay - startDay;
  const seenTracks = new Set<string>();
  const results = tracks.map(track => {
    if (seenTracks.has(track.spotify_track_id)) throw new Error('Faixa duplicada na entrada');
    seenTracks.add(track.spotify_track_id);
    const current = track.current && !track.current.processing_error && calendarDate(track.current.captured_at) >= end
      ? track.current : null;
    const referenceDay = current ? dateDay(calendarDate(current.captured_at)) : endDay;
    const annualStart = new Date(referenceDay * DAY);
    annualStart.setUTCFullYear(annualStart.getUTCFullYear() - 1);
    const annualDays = referenceDay - annualStart.getTime() / DAY;
    const annualCoversPeriod = startDay >= annualStart.getTime() / DAY && endDay <= referenceDay;
    // Partial snapshots are excluded only from this closure, never edited/deleted.
    const history = track.history.filter(s => !s.processing_error && calendarDate(s.captured_at) <= end)
      .sort((a, b) => Date.parse(a.captured_at) - Date.parse(b.captured_at));
    const all = [...history, ...(current ? [current] : [])];
    // ID is authoritative. Name + owner fallback is permitted only if unambiguous.
    const idsByName = new Map<string, Set<string>>();
    for (const snap of all) for (const p of snap.playlists) if (p.spotify_playlist_id) {
      const key = fallbackKey(p), ids = idsByName.get(key) ?? new Set<string>();
      ids.add(p.spotify_playlist_id); idsByName.set(key, ids);
    }
    const identity = (p: PlaylistReading, snapId: string, index: number) => {
      if (p.spotify_playlist_id) return { key: `id:${p.spotify_playlist_id}`, match: 'spotify_id' };
      const ids = idsByName.get(fallbackKey(p));
      if (ids?.size === 1) return { key: `id:${Array.from(ids)[0]}`, match: 'nome_dono_estimado' };
      return { key: `incerto:${snapId}:${index}`, match: 'sem_identidade_segura' };
    };
    type Observation = { p: PlaylistReading; snapshot: Reading; match: string };
    const groups = new Map<string, Observation[]>();
    const duplicateKeys = new Set<string>();
    for (const snap of all) {
      const keys = new Set<string>();
      snap.playlists.forEach((p, index) => {
        const { key, match } = identity(p, snap.id, index);
        if (keys.has(key)) { duplicateKeys.add(key); return; }
        keys.add(key);
        const rows = groups.get(key) ?? [];
        // Same snapshot may be present in history and current: never count twice.
        if (!rows.some(row => row.snapshot.id === snap.id)) rows.push({ p, snapshot: snap, match });
        groups.set(key, rows);
      });
    }
    const playlists = Array.from(groups.entries()).map(([key, observations]) => {
      const old = observations.filter(o => calendarDate(o.snapshot.captured_at) <= start).at(-1);
      const now = observations.find(o => o.snapshot.id === current?.id);
      const first = observations[0];
      const latest = now ?? observations.at(-1);
      const warnings: string[] = [];
      const identitySafe = observations.every(o => o.match === 'spotify_id') && !duplicateKeys.has(key);
      if (!identitySafe) warnings.push('Identidade aproximada ou ambígua; conferir manualmente.');
      if (duplicateKeys.has(key)) warnings.push('Linhas repetidas na mesma coleta: cálculo bloqueado.');
      if (!current) warnings.push('Sem coleta válida na data final ou posterior: fechamento pendente.');
      if (current && referenceDay > endDay) warnings.push('Referência posterior ao fechamento; somente estimativa retroativa, não medição da data final.');
      if (current && !now) warnings.push('Ausente na lista atual não comprova saída nem streams zero.');
      if (old && calendarDate(old.snapshot.captured_at) < start) warnings.push(`Referência inicial anterior a ${start}; conferir a data registrada.`);
      const addedAt = now?.p.added_at ?? null;
      const validAdded = addedAt && /^\d{4}-\d{2}-\d{2}$/.test(addedAt)
        && Number.isFinite(dateDay(addedAt)) && new Date(dateDay(addedAt) * DAY).toISOString().slice(0, 10) === addedAt;
      const newEntry = validAdded && dateDay(addedAt) > startDay && dateDay(addedAt) <= endDay;
      const afterPeriodEntry = validAdded && dateDay(addedAt) > endDay && !old;
      if (afterPeriodEntry) warnings.push('Adição posterior ao fechamento; sem referência de presença no período, cálculo bloqueado.');
      if (newEntry && old) warnings.push('Data de adição atual conflita com presença antiga; possível reentrada.');
      const status = old ? (now ? 'antiga_presente' : 'antiga_nao_observada_agora')
        : afterPeriodEntry ? 'nova_apos_periodo' : newEntry ? 'nova_por_data_adicao' : 'primeira_observacao_sem_data_comprovada';
      const activeDays = afterPeriodEntry ? 0 : newEntry && !old ? endDay - dateDay(addedAt) : days;
      const anchors = observations.filter(o => numberOrNull(o.p.plays_7d) !== null)
        .map(o => ({ day: dateDay(calendarDate(o.snapshot.captured_at)), rate: Number(o.p.plays_7d) / 7, snapshot_id: o.snapshot.id }))
        .filter(o => o.day <= referenceDay);
      // Average weekly rates are a model, not recovered daily observations.
      let estimated: number | null = null;
      let method = 'sem_referencia';
      let low: number | null = null, high: number | null = null;
      const preferAnnual = anchors.length <= 1 && now && numberOrNull(now.p.plays_12m) !== null && annualCoversPeriod;
      if (current && identitySafe && !afterPeriodEntry && anchors.length > 0 && !preferAnnual) {
        const modelStart = endDay - activeDays;
        const at = (day: number) => {
          const right = anchors.findIndex(a => a.day >= day);
          if (right === 0) return anchors[0].rate;
          if (right < 0) return anchors[anchors.length - 1].rate;
          const a = anchors[right - 1], b = anchors[right];
          return a.rate + (b.rate - a.rate) * (day - a.day) / Math.max(1, b.day - a.day);
        };
        const points = Array.from(new Set([modelStart, ...anchors.map(a => a.day).filter(d => d > modelStart && d < endDay), endDay])).sort((a, b) => a - b);
        let integral = 0;
        for (let i = 1; i < points.length; i++) integral += (points[i] - points[i - 1]) * (at(points[i - 1]) + at(points[i])) / 2;
        estimated = Math.round(integral);
        const rates = points.map(at);
        low = Math.round(Math.min(...rates) * activeDays);
        high = Math.round(Math.max(...rates) * activeDays);
        method = anchors.length > 1 ? 'interpolacao_taxas_7d' : 'extrapolacao_taxa_7d_unica';
        warnings.push('Modelo de ritmo diário médio; não é soma de streams recuperados.');
      } else if (current && identitySafe && !afterPeriodEntry && now && numberOrNull(now.p.plays_12m) !== null) {
        if (annualCoversPeriod) {
          estimated = Math.round(Number(now.p.plays_12m) * activeDays / annualDays);
          method = 'rateio_12m_uniforme';
          warnings.push('Sem referência semanal: hipótese de distribuição uniforme no ano.');
        }
      }
      // Annual total is an upper cap only for a target wholly inside its window.
      if (now && numberOrNull(now.p.plays_12m) !== null && estimated !== null && annualCoversPeriod) {
        const cap = Number(now.p.plays_12m);
        if (estimated > cap) warnings.push('Estimativa limitada ao total observado de 12 meses.');
        estimated = Math.min(estimated, cap);
        if (low !== null) low = Math.min(low, cap);
        if (high !== null) high = Math.min(high, cap);
      }
      const old7 = old ? numberOrNull(old.p.plays_7d) : null;
      const now7 = now ? numberOrNull(now.p.plays_7d) : null;
      const old12 = old ? numberOrNull(old.p.plays_12m) : null;
      const now12 = now ? numberOrNull(now.p.plays_12m) : null;
      return {
        key, spotify_playlist_id: latest?.p.spotify_playlist_id ?? null, name: latest?.p.name ?? '',
        status, added_at: addedAt, identity: identitySafe ? 'spotify_id' : 'revisao_manual',
        old_snapshot_id: old?.snapshot.id ?? null, old_captured_at: old?.snapshot.captured_at ?? null,
        current_snapshot_id: now?.snapshot.id ?? null, current_captured_at: now?.snapshot.captured_at ?? null,
        first_observed_at: first?.snapshot.captured_at ?? null,
        old_plays_7d: old7, current_plays_7d: now7, current_plays_12m: now12,
        delta_window_7d: old7 !== null && now7 !== null ? now7 - old7 : null,
        delta_window_12m: old12 !== null && now12 !== null ? now12 - old12 : null,
        exact_streams_in_period: null,
        estimated_streams_in_period: estimated, method, confidence: 'baixa', active_days_model: activeDays,
        scenario_min: low, scenario_max: high, reference_snapshot_ids: anchors.map(a => a.snapshot_id), warnings,
      };
    });
    const calculable = playlists.filter(p => p.estimated_streams_in_period !== null);
    return {
      spotify_track_id: track.spotify_track_id, track_name: track.track_name, artist_name: track.artist_name,
      baseline_id: track.baseline_id, baseline_at: track.baseline_at,
      current_snapshot_id: current?.id ?? null,
      current_captured_at: current?.captured_at ?? null,
      reference_after_period: referenceDay > endDay,
      status: !current ? 'aguardando_coleta' : calculable.length === 0 ? 'sem_referencia' : calculable.length < playlists.length ? 'estimado_incompleto' : 'estimado',
      estimated_playlist_streams: calculable.length ? calculable.reduce((sum, p) => sum + Number(p.estimated_streams_in_period), 0) : null,
      playlists_observed: playlists.length, playlists_estimated: calculable.length,
      // Never call the playlist subtotal the total of the song.
      total_song_streams_in_period: null, playlists,
    };
  });
  return {
    type: 'fechamento_historico_estimado', version: 2, start, end, days,
    baseline_original_preserved: true, generated_at: new Date().toISOString(),
    caveats: [
      'Diferenças de janelas móveis não representam entrega acumulada no intervalo.',
      'Estimativas e faixas de cenários não são medições nem intervalos estatísticos de confiança.',
      'Listas podem ser truncadas; ausência não comprova remoção. Subtotal não é total da música.',
      'Nenhum snapshot, baseline, campanha, agenda ou fila foi alterado.',
    ], tracks: results,
  };
}