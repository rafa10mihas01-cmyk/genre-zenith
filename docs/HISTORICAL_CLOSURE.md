# Processo de fechamento histórico estimado

## Escopo

Fechar gerencialmente 28/07/2026 → 27/11/2026 (122 dias), sem transformar estimativas em observações reais. Cálculo único em `supabase/functions/_shared/historical-closure.ts`, reexportado por `scripts/historical-closure.ts` e validado por `src/test/historical-closure.test.ts`.

Os relatórios de encerramento de Deals/Campanhas já existentes representam encerramento operacional, não reconstrução de um intervalo sem observações. Não existe registro equivalente de estimativas históricas nas tabelas/relatórios consultados do Nexa; `historical_closures` armazena exclusivamente esse novo conceito, fora de snapshots e delivery. Reutilizar `song_snapshots` e `song_snapshot_playlists` como leituras. Não criar bucket, cron, worker ou cálculo duplicado de delivery. A RPC oficial de delivery de campanhas permanece intocada.

## Registro separado no Nexa

- `historical-closure` exige o guard existente `requireTeamAccess` e atualiza lotes de até 25 músicas do Catálogo ativo ou uma música selecionada.
- Um registro por Spotify ID/período, com relatório, método, fontes, pendências e fingerprint; reprocessar as mesmas fontes não duplica valores.
- Somente equipe autenticada lê os registros; gravação somente interna. O navegador não pode inserir estimativas próprias.
- O detalhe da música exibe um bloco separado, sem somar o subtotal estimado aos KPIs medidos.
- O ingest normal, após sucesso completo, atualiza apenas fechamentos que já existem. Falha dessa atualização não transforma a ingestão medida em falha; não altera suas filas nem snapshots.
- Referência coletada depois de 27/11 só serve como referência retroativa estimada, com data real e ressalva. Não amplia o período nem finge observação em 27/11. Teto anual somente se a janela observada realmente cobre o intervalo.
- Atualização otimista por fingerprint não substitui uma referência mais nova por uma antiga em corrida entre ingestão e lote.

## Entrada

`ClosureTrack[]` em JSON: uma faixa por Spotify ID, nome/artista, baseline oficial do Catálogo (`v_catalog_track_telemetry.baseline_at` e ID do primeiro snapshot ligado ao Catálogo), histórico válido por data e snapshot atual na data final. Não usar o primeiro snapshot de Deal como baseline oficial do Catálogo.

Consulta reproduzível: `scripts/historical-closure-input.sql`. O valor JSON de `closure_input` é a entrada do runner; salvar somente esse valor, sem o envelope da resposta da ferramenta. A consulta não exporta o banco inteiro, apenas as referências necessárias ao fechamento das músicas com coleta válida na data final.

- Consultar todos os snapshots históricos pelo Spotify ID, mesmo sem vínculo com `catalog_track_id`.
- Selecionar a última leitura válida em 28/07 ou anterior; registrar sua data real, sem fingir que foi capturada em 28/07.
- Entre as datas, usar a última coleta válida por dia. Evitar somar janelas sobrepostas ou cópias de coletas em Deals distintos.
- Na data final ou depois, usar a última coleta válida da música e guardar sua data real; nunca juntar playlists de snapshots diferentes para fabricar uma única fotografia atual.
- Excluir `processing_error` apenas do cálculo, sem editar ou apagar o snapshot original.
- Campos opcionais `plays_12m`/`added_at` ausentes continuam nulos, nunca zero.
- Incluir músicas sem coleta atual com `current: null` quando houver inventário completo; ficam pendentes, sem estimativa. A primeira execução real usa somente músicas já coletadas em 27/11 e declara essa cobertura.

## Saída e execução

```bash
bun scripts/run-historical-closure.ts entrada.json /tmp/fechamento-v1 2026-07-28 2026-11-27
bunx vitest run src/test/historical-closure.test.ts
```

O runner grava uma planilha CSV por música/playlist e um resumo Markdown. Recusa sobrescrever relatórios; use outra pasta para nova versão. Nenhuma credencial é recebida pelo programa. A entrada é obtida por consulta autenticada somente de leitura no Nexa; não disponibilizar uma API pública ou dar credenciais administrativas à VPS para isso.

Cada linha guarda referências, datas, identidade, adição, status, métricas observadas, deltas de janela, estimativa, método, confiança baixa, cenários e ressalvas. O subtotal da faixa é subtotal de playlists modeladas, não total da música. Sem referência/identidade segura, o resultado é nulo.

## Método

Com histórico semanal, interpolar taxas médias semanais e integrar no período. Sem histórico, preferir rateio uniforme anual quando disponível; senão extrapolar a taxa semanal única. Presença antiga e data de adição atual conflitantes sinalizam possível reentrada. Nunca considerar ausência atual como saída ou streams zero. Quando o intervalo inteiro está dentro da janela anual observada, o total de 12 meses limita a estimativa.

As faixas de cenário não são intervalos estatísticos; a natureza de todas as linhas modeladas é estimada. Um delta de janela móvel pode ser negativo e não representa incremento acumulado.

## Aceitação

- 122 dias conforme datas confirmadas.
- Baseline de 11/07/2026 da Ai Ai Que Legal 2 permanece com mesmo ID, data e valor.
- INSERT/UPDATE somente em `historical_closures`; nenhuma alteração de fila, baseline, coleta medida ou pausa de serviço.
- Comparações de 7 dias e 12 meses separadas de entrega no intervalo.
- Repetições de snapshots não duplicam subtotais; nomes ambíguos não são casados automaticamente.
- Resultados fora das tabelas canônicas e dos KPIs operacionais; acompanhamento futuro intacto.
- Validar o gerador com dados reais e conferir as referências da Ai Ai Que Legal 2 antes da entrega.