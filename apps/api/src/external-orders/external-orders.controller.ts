import { Body, Controller, Get, Headers, HttpCode, Logger, Post, Res } from '@nestjs/common';
import type { Response } from 'express';
import { Public } from '../common/decorators/public.decorator';
import { ExternalOrdersService } from './external-orders.service';
import { EXTERNAL_TRACK_SCRIPT } from './track-script';
import { externalOrderRowSchema, missingRequired } from './external-order-row.schema';

/**
 * External order form intake (owner 2026-12-08). Called by the Google Sheet
 * script with an `X-Api-Key` header. Guide for the engineer:
 * CRM_Order_API_Integration_Guide.pdf.
 */
@Controller('api/external')
export class ExternalOrdersController {
  private readonly logger = new Logger(ExternalOrdersController.name);

  constructor(private readonly service: ExternalOrdersService) {}

  /** Tracking script for the external form (no key: it only fills hidden form fields). */
  @Public()
  @Get('track.js')
  trackScript(@Res() res: Response) {
    res.setHeader('Content-Type', 'application/javascript; charset=utf-8');
    res.setHeader('Cache-Control', 'public, max-age=3600');
    res.setHeader('Access-Control-Allow-Origin', '*');
    // helmet() sends Cross-Origin-Resource-Policy: same-origin, which stops
    // another site's page from loading this script.
    res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
    return res.status(200).send(EXTERNAL_TRACK_SCRIPT);
  }

  /**
   * Beacon from track.js on submit (no key: it only records signals, never
   * creates or changes an order). Always 204 so the form is never affected.
   */
  @Public()
  @Post('track')
  @HttpCode(204)
  async track(@Body() body: unknown, @Res() res: Response) {
    res.setHeader('Access-Control-Allow-Origin', '*');
    if (body && typeof body === 'object') {
      await this.service.recordSignal(body as Record<string, unknown>).catch((err) => {
        this.logger.warn(`external track signal not saved: ${err instanceof Error ? err.message : err}`);
      });
    }
    return res.status(204).end();
  }

  @Public()
  @Get('products')
  async products(@Headers('x-api-key') apiKey: string | undefined, @Res() res: Response) {
    const key = await this.service.authenticate(apiKey);
    if (!key) return res.status(401).json({ status: 'unauthorized', message: 'Missing or wrong X-Api-Key.' });
    return res.status(200).json(await this.service.listProducts(key.defaultBranchId));
  }

  @Public()
  @Post('orders')
  @HttpCode(200)
  async orders(@Headers('x-api-key') apiKey: string | undefined, @Body() body: unknown, @Res() res: Response) {
    const key = await this.service.authenticate(apiKey);
    if (!key) return res.status(401).json({ status: 'unauthorized', message: 'Missing or wrong X-Api-Key.' });

    const parsed = externalOrderRowSchema.safeParse(body ?? {});
    if (!parsed.success) return res.status(400).json({ status: 'invalid', message: 'Body must be a JSON object.' });
    const missing = missingRequired(parsed.data);
    if (missing.length) return res.status(400).json({ status: 'invalid', message: `Missing or invalid: ${missing.join(', ')}` });

    try {
      const out = await this.service.intake(key, parsed.data);
      return res.status(out.http).json(out.body);
    } catch (err) {
      this.logger.error(`external order intake failed for row ${parsed.data.rowid}: ${err instanceof Error ? err.message : err}`);
      return res.status(500).json({ status: 'error', message: 'Could not save this row. It is safe to resend.' });
    }
  }
}
