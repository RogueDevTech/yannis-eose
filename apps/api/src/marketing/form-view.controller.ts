import { Controller, HttpCode, Post, Req, Res } from '@nestjs/common';
import type { Request, Response } from 'express';
import { Public } from '../common/decorators/public.decorator';
import { formViewBeaconSchema, recordFormViewBeacon } from './form-view-beacon';
import { MarketingService } from './marketing.service';

const MAX_BODY_BYTES = 4096;

/**
 * Form view + leave beacons straight from the order form (2026-12-21), so they
 * no longer use up Cloudflare Worker requests. Always 204: the form never reads
 * the answer, and a bad beacon is dropped.
 *
 * sendBeacon sends the JSON as text/plain (no CORS preflight), which Nest's JSON
 * parser leaves alone, so the body is read here.
 */
@Controller('api/form-view')
export class FormViewController {
  constructor(private readonly marketing: MarketingService) {}

  @Public()
  @Post()
  @HttpCode(204)
  async record(@Req() req: Request, @Res() res: Response) {
    res.setHeader('Access-Control-Allow-Origin', '*');
    // helmet() sends same-origin, which browsers log as an error on the form.
    res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
    try {
      const parsed = formViewBeaconSchema.safeParse(JSON.parse(await readText(req)));
      if (parsed.success) await recordFormViewBeacon(this.marketing, parsed.data, req.headers);
    } catch {
      // Unreadable beacon: dropped.
    }
    return res.status(204).end();
  }
}

async function readText(req: Request): Promise<string> {
  // Already parsed (application/json): hand it back as text.
  if (req.readableEnded) return JSON.stringify(req.body ?? null);
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    const buf = chunk as Buffer;
    size += buf.length;
    if (size > MAX_BODY_BYTES) throw new Error('beacon too large');
    chunks.push(buf);
  }
  return Buffer.concat(chunks).toString('utf8');
}
