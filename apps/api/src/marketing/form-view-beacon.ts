import type { IncomingHttpHeaders } from 'node:http';
import { z } from 'zod';
import type { MarketingService } from './marketing.service';

/**
 * Form view beacon (Form Analytics): one definition for both doors, the edge
 * worker's forward (`marketing.trackView`) and the browser's direct call
 * (`POST /api/form-view`). Two shapes: landing (campaignId, no dwellMs) and
 * leave (sessionId + dwellMs). Anonymous telemetry, no PII.
 */
export const formViewBeaconSchema = z.object({
  sessionId: z.string().min(1).max(128),
  campaignId: z.string().uuid().optional(),
  mediaBuyerId: z.string().uuid().optional(),
  deploymentType: z.string().max(32).optional(),
  dwellMs: z.number().int().nonnegative().max(86_400_000).optional(),
  /** Host website hostname (0356). Loose on purpose: a bad value is dropped server-side, never a rejected view. */
  pageHost: z.string().max(300).optional().catch(undefined),
});

export type FormViewBeacon = z.infer<typeof formViewBeaconSchema>;

const headerStr = (v: string | string[] | undefined): string | null =>
  Array.isArray(v) ? (v[0] ?? null) : (v ?? null);

/** Telemetry must never fail the caller: every error is swallowed. */
export async function recordFormViewBeacon(
  service: Pick<MarketingService, 'recordFormView' | 'recordFormDwell'>,
  input: FormViewBeacon,
  headers: IncomingHttpHeaders,
): Promise<void> {
  try {
    if (typeof input.dwellMs === 'number') {
      await service.recordFormDwell(input.sessionId, input.dwellMs);
    } else if (input.campaignId) {
      await service.recordFormView({
        sessionId: input.sessionId,
        campaignId: input.campaignId,
        mediaBuyerId: input.mediaBuyerId ?? null,
        deploymentType: input.deploymentType ?? null,
        referrer: headerStr(headers['referer']),
        hostDomain: input.pageHost ?? null,
        userAgent: headerStr(headers['user-agent']),
        country: headerStr(headers['cf-ipcountry']),
      });
    }
  } catch {
    // Swallowed on purpose.
  }
}
