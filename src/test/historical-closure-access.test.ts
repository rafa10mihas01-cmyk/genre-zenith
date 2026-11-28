import { describe, it, expect } from 'vitest';

// Integration checks against this project's new table/function, never user data.
const url = import.meta.env.VITE_SUPABASE_URL;
const publishableKey = import.meta.env.VITE_SUPABASE_PUBLISHABLE_KEY;
const headers = { apikey: publishableKey, Authorization: `Bearer ${publishableKey}`, 'Content-Type': 'application/json' };

describe('acesso ao fechamento estimado', () => {
  it('não permite leitura anônima dos registros históricos', async () => {
    const response = await fetch(`${url}/rest/v1/historical_closures?select=id&limit=1`, { headers });
    expect([401, 403]).toContain(response.status);
  }, 20000);

  it('não permite gravação anônima de estimativas', async () => {
    const response = await fetch(`${url}/rest/v1/historical_closures`, {
      method: 'POST', headers,
      // Deliberately violates the period constraint so it cannot insert even if access regresses.
      body: JSON.stringify({ spotify_track_id: 'access-probe-invalid', start_date: '2026-07-28', end_date: '2026-11-27', days: 1, status: 'aguardando_coleta', source_fingerprint: 'invalid' }),
    });
    expect([401, 403]).toContain(response.status);
  }, 20000);

  it('não deixa um visitante iniciar o processamento interno', async () => {
    const response = await fetch(`${url}/functions/v1/historical-closure`, { method: 'POST', headers, body: '{}' });
    expect([401, 403]).toContain(response.status);
  }, 20000);
});