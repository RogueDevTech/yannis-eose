import type { LoaderFunctionArgs, MetaFunction } from '@remix-run/node';
import { useSearchParams } from '@remix-run/react';

export const meta: MetaFunction = () => [
  { title: 'Thank you' },
];

export async function loader({ request }: LoaderFunctionArgs) {
  return {};
}

export default function PaymentThankYou() {
  const [searchParams] = useSearchParams();
  // The customer-facing order number (e.g. YNS-12332). Only letters, digits and
  // dashes are shown, so the URL cannot inject odd text.
  const orderRef = (searchParams.get('order') ?? '').replace(/[^A-Za-z0-9-]/g, '').slice(0, 30) || null;
  // status=received: the order was taken but no online payment started
  // (the customer pays on delivery). status=checking: Paystack could not be
  // reached to confirm yet; the webhook settles it. Default: confirmed paid.
  const status = searchParams.get('status');
  const paid = status !== 'received' && status !== 'checking';

  return (
    <div className="min-h-screen flex items-center justify-center bg-app-canvas p-4">
      <div className="max-w-md w-full text-center">
        <div className="rounded-full bg-success-100 dark:bg-success-900/30 w-16 h-16 flex items-center justify-center mx-auto mb-6">
          <svg className="w-8 h-8 text-success-600 dark:text-success-400" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
            <path strokeLinecap="round" strokeLinejoin="round" d="M5 13l4 4L19 7" />
          </svg>
        </div>
        <h1 className="text-2xl font-bold text-app-fg mb-2">{paid ? 'Payment successful' : 'Order received'}</h1>
        <p className="text-app-fg-muted mb-6">
          {paid
            ? 'Thank you for your order. We have received your payment and will process your order shortly.'
            : status === 'checking'
              ? 'Thank you for your order. We are confirming your payment. Please do not pay again. Our team will call you to confirm.'
              : 'Thank you for your order. You will pay when it is delivered. Our team will call you to confirm.'}
          {orderRef && (
            <span className="block mt-2 text-sm text-app-fg-muted">
              Your order number: <span className="font-semibold text-app-fg">{orderRef}</span>
            </span>
          )}
        </p>
      </div>
    </div>
  );
}
