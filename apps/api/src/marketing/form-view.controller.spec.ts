import 'reflect-metadata';
import type { AddressInfo, Server } from 'node:net';
import { Module, type INestApplication } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { FormViewController } from './form-view.controller';
import { MarketingService } from './marketing.service';

const campaignId = '0193a4f2-7c1e-7b55-9d0e-3f1a2b4c5d6e';

describe('POST /api/form-view', () => {
  const service = { recordFormView: vi.fn().mockResolvedValue(undefined), recordFormDwell: vi.fn().mockResolvedValue(undefined) };
  let app: INestApplication;
  let url: string;

  beforeAll(async () => {
    class TestModule {}
    Module({ controllers: [FormViewController], providers: [{ provide: MarketingService, useValue: service }] })(TestModule);
    // Same options as main.ts, so the real body parsers run.
    app = await NestFactory.create(TestModule, { rawBody: true, logger: false });
    // The test build emits no constructor types, so inject by hand.
    Object.assign(app.get(FormViewController), { marketing: service });
    await app.listen(0);
    url = `http://127.0.0.1:${((app.getHttpServer() as Server).address() as AddressInfo).port}/api/form-view`;
  });
  afterAll(() => app.close());
  beforeEach(() => vi.clearAllMocks());

  const post = (body: string, type = 'text/plain;charset=UTF-8') =>
    fetch(url, { method: 'POST', body, headers: { 'Content-Type': type, 'CF-IPCountry': 'NG', 'User-Agent': 'test-ua' } });

  it('records a view sent the way sendBeacon sends it', async () => {
    const res = await post(JSON.stringify({ sessionId: 's1', campaignId, deploymentType: 'iframe', pageHost: 'shop.example' }));
    expect(res.status).toBe(204);
    expect(service.recordFormView).toHaveBeenCalledWith(
      expect.objectContaining({ sessionId: 's1', campaignId, hostDomain: 'shop.example', country: 'NG', userAgent: 'test-ua' }),
    );
  });

  it('records the leave time, and also accepts application/json', async () => {
    expect((await post(JSON.stringify({ sessionId: 's1', dwellMs: 4200 }), 'application/json')).status).toBe(204);
    expect(service.recordFormDwell).toHaveBeenCalledWith('s1', 4200);
    expect(service.recordFormView).not.toHaveBeenCalled();
  });

  it('answers 204 and records nothing for junk, oversized or incomplete beacons', async () => {
    for (const b of ['', 'not json', '{}', JSON.stringify({ sessionId: 's1', campaignId, pageHost: 'x'.repeat(9000) })]) {
      expect((await post(b)).status).toBe(204);
    }
    expect(service.recordFormView).not.toHaveBeenCalled();
  });

  it('answers 204 when saving fails', async () => {
    service.recordFormView.mockRejectedValueOnce(new Error('db down'));
    expect((await post(JSON.stringify({ sessionId: 's1', campaignId }))).status).toBe(204);
  });
});
