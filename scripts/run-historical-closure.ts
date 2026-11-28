import { readFileSync, writeFileSync, mkdirSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { buildHistoricalClosure, type ClosureTrack } from './historical-closure';

const [input, destination, start = '2026-07-28', end = '2026-11-27'] = process.argv.slice(2);
if (!input || !destination) throw new Error('Uso: bun scripts/run-historical-closure.ts entrada.json pasta-saida [inicio] [fim]');
const tracks = JSON.parse(readFileSync(input, 'utf8')) as ClosureTrack[];
const report = buildHistoricalClosure(tracks, start, end);
mkdirSync(destination, { recursive: true });
const basename = `fechamento-historico-estimado-${start}-${end}`;
const csvPath = join(destination, `${basename}.csv`);
const summaryPath = join(destination, `${basename}.md`);
if (existsSync(csvPath) || existsSync(summaryPath)) throw new Error('Relatório já existe; use outra pasta para preservar a versão anterior.');
const fields = [
  'musica', 'artista', 'spotify_track_id', 'inicio', 'fim', 'dias', 'status_faixa', 'baseline_id', 'baseline_at',
  'playlist', 'spotify_playlist_id', 'identidade', 'status_playlist', 'adicionado_em',
  'snapshot_anterior', 'data_anterior', 'snapshot_atual', 'data_atual',
  'plays_7d_anterior', 'plays_7d_atual', 'plays_12m_atual', 'delta_janela_7d', 'delta_janela_12m',
  'streams_exatos_periodo', 'streams_estimados_periodo', 'metodo', 'confianca', 'dias_modelo',
  'cenario_min', 'cenario_max', 'referencias_modelo', 'ressalvas',
];
const cell = (value: unknown) => {
  let text = value == null ? '' : String(value);
  // Prevent spreadsheet formula injection from Spotify playlist names.
  if (/^[=+@\-\t\r]/.test(text) && typeof value !== 'number') text = `'${text}`;
  return `"${text.replaceAll('"', '""')}"`;
};
const rows = report.tracks.flatMap(t => t.playlists.map(p => [
  t.track_name, t.artist_name, t.spotify_track_id, start, end, report.days, t.status, t.baseline_id, t.baseline_at,
  p.name, p.spotify_playlist_id, p.identity, p.status, p.added_at,
  p.old_snapshot_id, p.old_captured_at, p.current_snapshot_id, p.current_captured_at,
  p.old_plays_7d, p.current_plays_7d, p.current_plays_12m, p.delta_window_7d, p.delta_window_12m,
  p.exact_streams_in_period, p.estimated_streams_in_period, p.method, p.confidence, p.active_days_model,
  p.scenario_min, p.scenario_max, p.reference_snapshot_ids.join('|'), p.warnings.join(' | '),
]));
writeFileSync(csvPath, '\uFEFF' + [fields, ...rows].map(row => row.map(cell).join(';')).join('\n') + '\n');
const escape = (s: string) => s.replaceAll('|', '\\|').replaceAll('\n', ' ');
const fmt = (v: number | null) => v == null ? 'Sem estimativa' : v.toLocaleString('pt-BR');
const ai = report.tracks.find(t => t.spotify_track_id === '4scixfOOff83kvnCw0TCvq');
const lines = [
  '# Fechamento histórico estimado — primeira versão', '',
  `**Período:** ${start} → ${end} (${report.days} dias).`,
  `**Gerado em:** ${report.generated_at}.`,
  '**Natureza:** relatório gerencial independente. Não são streams recuperados dia a dia nem entrega comprovada.', '',
  '## Proteções', ...report.caveats.map(s => `- ${s}`),
  '- A baseline original do Catálogo foi apenas lida. A referência inicial do modelo é a coleta de 28/07 ou a mais próxima anterior, não uma nova baseline.',
  '- Relatório salvo em arquivos separados; nada foi somado aos cartões, ao histórico oficial, às metas ou ao faturamento.', '',
  '## Cobertura desta execução',
  `- ${report.tracks.length} músicas com coleta válida na data final presentes no recorte de entrada.`,
  '- Músicas ainda não coletadas nessa data não fazem parte desta versão; precisam de uma execução posterior com novo recorte.',
  '- Histórico de Campanha e Catálogo cruzado pelo identificador Spotify da música; última coleta válida por dia, sem somar duplicações.',
  `- ${rows.length} linhas de playlist observadas; ${report.tracks.reduce((n, t) => n + t.playlists_estimated, 0)} receberam estimativa.`, '',
  '## Método reproduzível',
  '1. ID Spotify identifica a playlist. Correspondência só por nome/dono ou ID ambíguo exige revisão e não recebe estimativa automática.',
  '2. Havendo referências semanais históricas e atuais, interpolar a taxa média (plays_7d / 7) entre as datas e integrar o modelo no período. Fora das referências, extrapolar a taxa mais próxima.',
  '3. Sem histórico semanal comparável, preferir rateio uniforme do total atual de 12 meses; sem esse total, extrapolar a única taxa semanal. Ambos têm confiança baixa.',
  '4. Data de adição dentro do período limita os dias do modelo quando não há presença anterior. Reentrada/conflito fica sinalizado.',
  '5. Total atual de 12 meses, quando cobre o período inteiro, limita a estimativa por playlist. Não é subtraído de plays_7d.',
  '6. Deltas das janelas de 7 dias/12 meses ficam em colunas separadas: medem mudança de ritmo/janela, nunca entrega acumulada.',
  '7. Cenários mínimo/máximo usam as taxas extremas observadas; não são limites comprovados nem intervalos estatísticos.',
  '8. Ausência na lista atual não é remoção confirmada. Playlists truncadas, sem ID, sem data ou sem leitura ficam com ressalvas.', '',
];
if (ai) lines.push('## Ai Ai Que Legal 2',
  `- Baseline oficial preservada: ${ai.baseline_at ?? 'NÃO CONFIRMADO'} (registro ${ai.baseline_id ?? 'NÃO CONFIRMADO'}).`,
  `- Subtotal **estimado** nas playlists identificadas: ${fmt(ai.estimated_playlist_streams)}.`,
  `- ${ai.playlists_estimated}/${ai.playlists_observed} playlists observadas entraram no modelo; estado: ${ai.status}.`,
  '- Esse subtotal não é o total da música, não cobre playlists não observadas e não comprova o que aconteceu nos 122 dias.', '');
lines.push('## Resumo por música', '',
  '| Música | Playlists modeladas/observadas | Subtotal estimado em playlists | Estado |',
  '|---|---:|---:|---|',
  ...report.tracks.map(t => `| ${escape(t.track_name)} | ${t.playlists_estimated}/${t.playlists_observed} | ${fmt(t.estimated_playlist_streams)} | ${t.status} |`), '',
  '## Continuidade',
  'A coleta normal não foi pausada nem alterada. Reexecutar o fechamento gera outro relatório; nunca reenviar estimativas ao bot-ingest-song-snapshot.',
  'O processo não foi ligado automaticamente ao painel. Os resultados desta versão estão registrados somente neste relatório e na planilha detalhada.', '');
writeFileSync(summaryPath, lines.join('\n'));
console.log(JSON.stringify({ tracks: report.tracks.length, playlist_rows: rows.length, estimated_rows: report.tracks.reduce((n,t) => n+t.playlists_estimated,0), ai_ai_que_legal: ai ? { estimated: ai.estimated_playlist_streams, modeled: ai.playlists_estimated, observed: ai.playlists_observed, baseline_at: ai.baseline_at } : null, csvPath, summaryPath }, null, 2));