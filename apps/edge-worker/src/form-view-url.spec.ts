import { describe, expect, it, vi } from 'vitest';
import worker, { type Env } from './index';

/** Runs the tracking part of a rendered form and returns every beacon it sent. */
async function beacons(path: string, apiUrl: string | undefined, accept = true) {
  vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('API down')));
  const kv = { get: () => Promise.resolve(null), put: () => Promise.resolve() } as unknown as KVNamespace;
  const env = { API_URL: apiUrl, CAMPAIGN_CACHE: kv, RATE_LIMIT_CACHE: kv } as unknown as Env;
  const res = await worker.fetch(new Request(`https://form.test${path}`), env, {} as ExecutionContext);
  const html = await res.text();
  vi.unstubAllGlobals();

  const start = html.indexOf('try {', html.indexOf('Form Analytics beacon'));
  const end = html.indexOf('/* tracking must never break the form */ }', start);
  const code = html.slice(start, end) + '}';
  const sent: { url: string; body: Record<string, unknown> }[] = [];
  const listeners: Record<string, () => void> = {};
  const win = {
    localStorage: { getItem: () => 'visitor-1', setItem: () => undefined },
    crypto: {},
    addEventListener: (t: string, fn: () => void) => { listeners[t] = fn; },
  };
  // Our own rendered script, run against fakes.
  // eslint-disable-next-line @typescript-eslint/no-implied-eval, @typescript-eslint/no-unsafe-call
  new Function('window', 'localStorage', 'navigator', 'document', 'location', code)(
    win,
    win.localStorage,
    { sendBeacon: (url: string, body: string) => { sent.push({ url, body: JSON.parse(body) as Record<string, unknown> }); return accept; } },
    { referrer: 'https://shop.example/page', addEventListener: () => undefined },
    {},
  );
  listeners['pagehide']?.();
  listeners['pagehide']?.();
  return { status: res.status, sent };
}

describe('form view beacons', () => {
  const id = '0193a4f2-7c1e-7b55-9d0e-3f1a2b4c5d6e';

  it('sends the view and one leave straight to the API, not through the worker', async () => {
    const { sent } = await beacons(`/iframe/${id}`, 'https://api.test/');
    expect(sent.map((s) => s.url)).toEqual(['https://api.test/api/form-view', 'https://api.test/api/form-view']);
    expect(sent[0]!.body).toMatchObject({ sessionId: 'visitor-1', campaignId: id, pageHost: 'shop.example' });
    expect(sent[1]!.body).toMatchObject({ sessionId: 'visitor-1', dwellMs: expect.any(Number) as number });
  });

  it('falls back to the worker when the browser refuses the direct beacon', async () => {
    const { sent } = await beacons(`/form/${id}`, 'https://api.test', false);
    expect(sent.map((s) => s.url).slice(0, 2)).toEqual(['https://api.test/api/form-view', '/track-view']);
  });

  it('still renders the form when API_URL is missing', async () => {
    const { status, sent } = await beacons(`/iframe/${id}`, undefined);
    expect(status).toBe(200);
    expect(sent[0]!.url).toBe('/track-view');
  });
});
