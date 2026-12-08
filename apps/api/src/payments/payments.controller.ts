import { Controller, Get, Post, Query, Req, Res } from '@nestjs/common';
import { Public } from '../common/decorators/public.decorator';
import { PaystackService } from './paystack.service';
import { OrdersService } from '../orders/orders.service';
import type { Request, Response } from 'express';

@Controller()
export class PaymentsController {
  constructor(
    private readonly paystackService: PaystackService,
    private readonly ordersService: OrdersService,
  ) {}

  /**
   * Payment callback: Paystack redirects here with ?reference=xxx.
   * Verifies the transaction and redirects to thank-you or error page.
   */
  @Public()
  @Get('payments/complete')
  async complete(
    @Query('reference') reference: string | undefined,
    @Query('trxref') trxref: string | undefined,
    @Res() res: Response,
  ) {
    const thankYouBase = process.env.PAYSTACK_CALLBACK_BASE_URL || process.env.APP_URL || 'http://localhost:4003';
    const thankYouUrl = `${thankYouBase.replace(/\/$/, '')}/payment/thank-you`;
    const errorUrl = `${thankYouBase.replace(/\/$/, '')}/payment/error`;

    const ref = (reference ?? trxref)?.trim();
    if (!ref) {
      res.redirect(302, errorUrl + '?reason=missing_reference');
      return;
    }

    // If Paystack or our side could not answer, the payment may be real: the
    // customer is told it is being confirmed (the webhook settles it), never
    // that it failed, and never sees a raw 500 page.
    let result: { orderId: string; success: boolean } | null;
    try {
      result = await this.ordersService.completePaymentByReference(ref);
    } catch {
      res.redirect(302, thankYouUrl + '?status=checking');
      return;
    }
    if (result?.success) {
      // The customer sees their order number (e.g. YNS-12332), never the internal id.
      const orderRef = await this.ordersService.customerOrderRef(result.orderId).catch(() => null);
      res.redirect(302, thankYouUrl + (orderRef ? '?order=' + encodeURIComponent(orderRef) : ''));
      return;
    }

    // Orders are created before payment (reference order-<id>): the order is
    // kept and the customer is told they can pay on delivery.
    res.redirect(302, errorUrl + (ref.startsWith('order-') ? '?reason=payment_not_completed' : '?reason=verification_failed'));
  }

  /**
   * Paystack webhook: charge.success (and optionally charge.failed).
   * Verify signature then verify transaction and mark order PAID.
   */
  @Public()
  @Post('webhooks/paystack')
  async webhook(@Req() req: Request, @Res() res: Response) {
    const body = req.body as Record<string, unknown> | undefined;
    // The signature covers the exact bytes Paystack sent (main.ts rawBody: true).
    const raw = (req as Request & { rawBody?: Buffer }).rawBody;
    const signature = req.headers['x-paystack-signature'] as string | undefined;

    if (!raw || !signature || !this.paystackService.verifyWebhookSignature(raw, signature)) {
      res.status(401).json({ received: true });
      return;
    }

    const data = body as { event?: string; data?: { reference?: string } };
    if (data.event === 'charge.success' && data.data?.reference) {
      // Paystack retries a webhook that does not get a 200: answer 500 only
      // when our side failed (DB/Redis), so the payment is retried and never
      // lost. A final "no" (unknown reference, wrong amount) is answered 200.
      try {
        await this.ordersService.completePaymentByReference(data.data.reference);
      } catch {
        res.status(500).json({ received: false });
        return;
      }
    }

    res.status(200).json({ received: true });
  }
}
