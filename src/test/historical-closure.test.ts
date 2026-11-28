import { describe, expect, it } from 'vitest';
import { buildHistoricalClosure, type ClosureTrack, type PlaylistReading } from '../../scripts/historical-closure';

const p = (plays: number | null, extra: Partial<PlaylistReading> = {}): PlaylistReading => ({ spotify_playlist_id: 'playlist-a', name: 'A', owner: null, plays_7d: plays, plays_12m: null, added_at: null, ...extra });
const track = (old = p(700), current = p(1400)): ClosureTrack => ({
  spotify_track_id: 'track-a', track_name: 'Música', artist_name: 'Artista', baseline_id: 'baseline-11jul', baseline_at: '2026-07-11T12:00:00Z',
  history: [{ id: 'old', captured_at: '2026-07-28T12:00:00Z', processing_error: null, playlists: [old] }],
  current: { id: 'new', captured_at: '2026-11-27T12:00:00Z', processing_error: null, playlists: [current] },
});
const close = (t: ClosureTrack) => buildHistoricalClosure([t], '2026-07-28', '2026-11-27');

describe('fechamento histórico estimado', () => {
  it('usa 122 dias de 28/07 a 27/11, não 128', () => { expect(close(track()).days).toBe(122); });
  it('preserva a baseline original de 11/07/2026 e a entrada', () => {
    const t = track(), original = JSON.stringify(t), result = close(t);
    expect(JSON.stringify(t)).toBe(original);
    expect(result.tracks[0].baseline_at).toBe('2026-07-11T12:00:00Z');
    expect(result.tracks[0].baseline_id).toBe('baseline-11jul');
  });
  it('separa estimativa por taxas do delta de janela e nunca fabrica precisão', () => {
    const row = close(track()).tracks[0].playlists[0];
    expect(row.estimated_streams_in_period).toBe(18300);
    expect(row.delta_window_7d).toBe(700);
    expect(row.exact_streams_in_period).toBeNull();
    expect(row.method).toBe('interpolacao_taxas_7d');
  });
  it('não soma novamente a mesma coleta de Campanha e Catálogo', () => {
    const t = track(); if (t.current) t.history.push(t.current);
    expect(close(t).tracks[0].playlists[0].estimated_streams_in_period).toBe(18300);
    expect(() => buildHistoricalClosure([t, t], '2026-07-28', '2026-11-27')).toThrow('Faixa duplicada');
  });
  it('não transforma ausência atual em zero ou remoção confirmada', () => {
    const t = track(); if (t.current) t.current.playlists = [];
    const row = close(t).tracks[0].playlists[0];
    expect(row.status).toBe('antiga_nao_observada_agora');
    expect(row.current_plays_7d).toBeNull();
  });
  it('não usa snapshots parciais nem fecha faixa sem coleta na data final', () => {
    const t = track(); if (t.current) t.current.processing_error = 'partial_207';
    expect(close(t).tracks[0].status).toBe('aguardando_coleta');
    expect(close(t).tracks[0].estimated_playlist_streams).toBeNull();
  });
  it('limita playlist adicionada em 20/11 aos sete dias do modelo', () => {
    const t = track(); t.history = [];
    if (t.current) t.current.playlists = [p(700, { added_at: '2026-11-20' })];
    const row = close(t).tracks[0].playlists[0];
    expect(row.active_days_model).toBe(7);
    expect(row.estimated_streams_in_period).toBe(700);
    expect(row.status).toBe('nova_por_data_adicao');
  });
  it('mantém nome ambíguo para revisão, sem casar IDs diferentes', () => {
    const t = track(); t.history[0].playlists.push(p(700, { spotify_playlist_id: 'playlist-b' }));
    if (t.current) t.current.playlists = [p(1400, { spotify_playlist_id: null })];
    const row = close(t).tracks[0].playlists.find(row => row.identity === 'revisao_manual');
    expect(row?.estimated_streams_in_period).toBeNull();
  });
  it('não confunde o subtotal de playlists com o total da música', () => {
    expect(close(track()).tracks[0].total_song_streams_in_period).toBeNull();
  });
  it('não estima acima dos 12 meses observados quando o alvo está dentro da janela', () => {
    const row = close(track(p(700), p(1400, { plays_12m: 10000 }))).tracks[0].playlists[0];
    expect(row.estimated_streams_in_period).toBe(10000);
  });
  it('prefere a referência anual à semanal única nos casos sem histórico', () => {
    const t = track(); t.history = [];
    if (t.current) t.current.playlists = [p(700, { plays_12m: 36500 })];
    const row = close(t).tracks[0].playlists[0];
    expect(row.method).toBe('rateio_12m_uniforme');
    expect(row.estimated_streams_in_period).toBe(12200);
  });
  it('recusa linhas duplicadas da mesma playlist na mesma coleta', () => {
    const t = track(); if (t.current) t.current.playlists.push(p(700));
    expect(close(t).tracks[0].playlists[0].estimated_streams_in_period).toBeNull();
  });
  it('recusa datas inválidas e não usa coleta atual de outro dia', () => {
    expect(() => buildHistoricalClosure([track()], '2026-02-30', '2026-11-27')).toThrow('Período inválido');
    const t = track(); if (t.current) t.current.captured_at = '2026-11-26T12:00:00Z';
    expect(close(t).tracks[0].status).toBe('aguardando_coleta');
  });
  it('usa referência posterior só como estimativa sem ampliar os 122 dias', () => {
    const t = track(); if (t.current) t.current.captured_at = '2026-11-29T12:00:00Z';
    const result = close(t);
    expect(result.days).toBe(122);
    expect(result.tracks[0].reference_after_period).toBe(true);
    expect(result.tracks[0].playlists[0].exact_streams_in_period).toBeNull();
    expect(result.tracks[0].playlists[0].current_captured_at).toBe('2026-11-29T12:00:00Z');
  });
  it('não aplica teto anual se a janela posterior já não cobre julho de 2026', () => {
    const t = track(p(700), p(1400, { plays_12m: 1 }));
    if (t.current) t.current.captured_at = '2027-11-29T12:00:00Z';
    const row = close(t).tracks[0].playlists[0];
    expect(row.estimated_streams_in_period).toBeGreaterThan(1);
  });
  it('registra música sem referências como pendente, sem estimativa zero', () => {
    const t = track(); t.history = []; t.current = null;
    const result = close(t).tracks[0];
    expect(result.status).toBe('aguardando_coleta');
    expect(result.estimated_playlist_streams).toBeNull();
  });
  it('não atribui aos 122 dias uma playlist adicionada só depois de 27/11', () => {
    const t = track(); t.history = [];
    if (t.current) { t.current.captured_at = '2026-11-29T12:00:00Z'; t.current.playlists = [p(700, { added_at: '2026-11-28', plays_12m: 1000 })]; }
    const row = close(t).tracks[0].playlists[0];
    expect(row.status).toBe('nova_apos_periodo');
    expect(row.estimated_streams_in_period).toBeNull();
  });
});