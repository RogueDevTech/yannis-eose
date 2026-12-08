import { Injectable, Logger } from '@nestjs/common';
import * as crypto from 'crypto';

const PAYSTACK_BASE = 'https://api.paystack.co';
/**
 * Starting a payment runs inside the customer's submit, and the edge worker
 * waits 20 s for the API: Paystack must answer well inside that, or the order
 * is kept as Pay on delivery.
 */
const INIT_TIMEOUT_MS = 8000;
const OTHER_TIMEOUT_MS = 15000;

/**
 * Pay online is naira only (owner 2026-12-08): the Paystack account settles in
 * NGN and the order total is charged in kobo. Orders in any other currency are
 * never sent to Paystack; they become Pay on delivery.
 */
export const PAYSTACK_CURRENCY = 'NGN';

export interface InitializeTransactionParams {
  email: string;
  amountInKobo: number;
  reference?: string;
  callbackUrl: string;
  metadata?: Record<string, string>;
}

export interface InitializeTransactionResult {
  authorizationUrl: string;
  reference: string;
  accessCode: string;
}

export interface VerifyTransactionResult {
  status: 'success' | 'failed';
  amount: number; // in kobo
  currency: string;
  reference: string;
}

/**
 * Paystack could not answer (network, timeout, 5xx, 429): the payment may well
 * be real. Callers must retry later, never treat it as "not paid".
 */
export class PaystackUnavailableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'PaystackUnavailableError';
  }
}

export interface RefundResult {
  ok: boolean;
  /** Paystack's own message, shown to finance when a refund is refused. */
  message: string;
}

@Injectable()
export class PaystackService {
  private readonly logger = new Logger(PaystackService.name);
  private readonly secretKey: string | undefined;

  constructor() {
    this.secretKey = process.env.PAYSTACK_SECRET_KEY;
  }

  isConfigured(): boolean {
    return Boolean(this.secretKey && this.secretKey.length > 0);
  }

  /**
   * Initialize a Paystack transaction. Returns the URL to redirect the customer to.
   * Null when Paystack refuses; the reason is logged (never the customer's details).
   */
  async initializeTransaction(params: InitializeTransactionParams): Promise<InitializeTransactionResult | null> {
    if (!this.isConfigured()) {
      return null;
    }
    const body = {
      email: params.email,
      amount: params.amountInKobo,
      currency: PAYSTACK_CURRENCY,
      reference: params.reference,
      callback_url: params.callbackUrl,
      metadata: params.metadata ?? {},
    };
    try {
      const res = await fetch(`${PAYSTACK_BASE}/transaction/initialize`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${this.secretKey}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(INIT_TIMEOUT_MS),
      });
      const data = (await res.json().catch(() => ({}))) as {
        status?: boolean;
        data?: { authorization_url?: string; reference?: string; access_code?: string };
        message?: string;
      };
      if (!res.ok || !data.status || !data.data?.authorization_url) {
        this.logger.warn(
          `Paystack initialize refused: http ${res.status}, "${data.message ?? 'no message'}" (reference ${params.reference ?? 'none'}, amount ${params.amountInKobo} kobo)`,
        );
        return null;
      }
      return {
        authorizationUrl: data.data.authorization_url,
        reference: data.data.reference ?? params.reference ?? '',
        accessCode: data.data.access_code ?? '',
      };
    } catch (err) {
      this.logger.warn(`Paystack initialize unreachable: ${err instanceof Error ? err.message : String(err)}`);
      return null;
    }
  }

  /**
   * Verify a transaction by reference. Use after redirect or in webhook.
   * null = Paystack's definite answer that there is no such payment.
   * Throws PaystackUnavailableError when Paystack could not answer, so the
   * webhook is retried and a real payment is never dropped.
   */
  async verifyTransaction(reference: string): Promise<VerifyTransactionResult | null> {
    if (!this.isConfigured()) {
      return null;
    }
    let res: Response;
    try {
      res = await fetch(`${PAYSTACK_BASE}/transaction/verify/${encodeURIComponent(reference)}`, {
        method: 'GET',
        headers: {
          Authorization: `Bearer ${this.secretKey}`,
        },
        signal: AbortSignal.timeout(OTHER_TIMEOUT_MS),
      });
    } catch (err) {
      const why = err instanceof Error ? err.message : String(err);
      this.logger.warn(`Paystack verify unreachable: ${why} (reference ${reference})`);
      throw new PaystackUnavailableError(`Paystack verify unreachable: ${why}`);
    }
    if (res.status >= 500 || res.status === 429) {
      this.logger.warn(`Paystack verify unavailable: http ${res.status} (reference ${reference})`);
      throw new PaystackUnavailableError(`Paystack verify unavailable: http ${res.status}`);
    }
    const data = (await res.json().catch(() => ({}))) as {
      status?: boolean;
      message?: string;
      data?: { status?: string; amount?: number; currency?: string; reference?: string };
    };
    if (!res.ok || !data.status || !data.data) {
      this.logger.warn(`Paystack verify refused: http ${res.status}, "${data.message ?? 'no message'}" (reference ${reference})`);
      return null;
    }
    const status = data.data.status === 'success' ? 'success' : 'failed';
    return {
      status,
      amount: data.data.amount ?? 0,
      currency: (data.data.currency ?? PAYSTACK_CURRENCY).toUpperCase(),
      reference: data.data.reference ?? reference,
    };
  }

  /**
   * Refund a successful transaction in full. Paystack processes the refund
   * asynchronously; ok=true means it was accepted.
   */
  async refundTransaction(reference: string): Promise<RefundResult> {
    if (!this.isConfigured()) {
      return { ok: false, message: 'Online payment is not configured.' };
    }
    try {
      const res = await fetch(`${PAYSTACK_BASE}/refund`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${this.secretKey}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ transaction: reference }),
        signal: AbortSignal.timeout(OTHER_TIMEOUT_MS),
      });
      const data = (await res.json().catch(() => ({}))) as { status?: boolean; message?: string };
      if (!res.ok || !data.status) {
        this.logger.warn(`Paystack refund refused: http ${res.status}, "${data.message ?? 'no message'}" (reference ${reference})`);
        return { ok: false, message: data.message ?? `Paystack refused the refund (http ${res.status}).` };
      }
      return { ok: true, message: data.message ?? 'Refund accepted' };
    } catch (err) {
      this.logger.warn(`Paystack refund unreachable: ${err instanceof Error ? err.message : String(err)}`);
      return { ok: false, message: 'Paystack could not be reached. Try again shortly.' };
    }
  }

  /**
   * Verify webhook signature (x-paystack-signature): HMAC-SHA512 of the EXACT
   * bytes Paystack sent. Re-serialising the parsed JSON can change the bytes
   * (escaping, number format) and reject a genuine webhook, so pass the raw body.
   */
  verifyWebhookSignature(rawBody: Buffer | string, signature: string): boolean {
    if (!this.secretKey || !signature || !/^[0-9a-f]{128}$/i.test(signature)) return false;
    const hash = crypto.createHmac('sha512', this.secretKey).update(rawBody).digest('hex');
    // Use timingSafeEqual to prevent timing attacks on HMAC comparison
    if (hash.length !== signature.length) return false;
    return crypto.timingSafeEqual(Buffer.from(hash, 'hex'), Buffer.from(signature, 'hex'));
  }
}
