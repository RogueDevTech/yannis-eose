import { useCallback, useState, useEffect } from 'react';
import { useFetcher } from '@remix-run/react';
import { Button } from '~/components/ui/button';
import { Modal } from '~/components/ui/modal';
import { PageNotification } from '~/components/ui/page-notification';
import { useFetcherToast } from '~/components/ui/toast';
import { FormSelect } from '~/components/ui/form-select';
import { SearchableSelect } from '~/components/ui/searchable-select';
import { TextInput } from '~/components/ui/text-input';
import { CustomerPhoneInput } from '~/components/ui/customer-phone-input';
import { NairaPrice } from '~/components/ui/naira-price';
import { useCloseOnFetcherSuccess } from '~/hooks/useCloseOnFetcherSuccess';
import { useFetcherActionSurface } from '~/hooks/use-fetcher-action-surface';
import { formatMoney } from '~/lib/format-amount';
import { useOrderCurrencyPricing } from './use-order-currency-pricing';

export interface ProductOption {
  id: string;
  name: string;
  offers?: Array<{ label: string; price: string; qty: number; pricesByCurrency?: Record<string, string> }>;
}

/** Cart data to pre-fill when recovering from an abandoned cart. */
export interface CartPrefill {
  cartId: string;
  customerName?: string;
  customerPhone?: string;
  customerAddress?: string;
  deliveryAddress?: string;
  deliveryState?: string;
  deliveryNotes?: string;
  customerGender?: string;
  preferredDeliveryDate?: string;
  customerEmail?: string;
  paymentMethod?: string;
  productId?: string;
  offerLabel?: string;
  quantity?: number;
  /** Cart country (currency). Prefills the order's country. */
  currencyCode?: string;
}

interface CreateOfflineOrderModalProps {
  open: boolean;
  onClose: () => void;
  onSuccess?: (orderId: string) => void;
  products: ProductOption[];
  initialCustomerName?: string;
  cartPrefill?: CartPrefill | null;
  branchId?: string;
  canEditPrices?: boolean;
}

export function CreateOfflineOrderModal({
  open,
  onClose,
  onSuccess,
  products,
  initialCustomerName,
  cartPrefill,
  branchId,
  canEditPrices = false,
}: CreateOfflineOrderModalProps) {
  const fetcher = useFetcher();
  const fetcherSurface = useFetcherActionSurface(fetcher);
  const [customerName, setCustomerName] = useState('');
  const [customerPhone, setCustomerPhone] = useState('');
  const [customerAddress, setCustomerAddress] = useState('');
  const [deliveryAddress, setDeliveryAddress] = useState('');
  const [deliveryNotes, setDeliveryNotes] = useState('');
  const [deliveryState, setDeliveryState] = useState('');
  const [customerGender, setCustomerGender] = useState<'male' | 'female' | ''>('');
  const [preferredDeliveryDate, setPreferredDeliveryDate] = useState('');
  const [paymentMethodChoice, setPaymentMethod] = useState<'PAY_ON_DELIVERY' | 'PAY_ONLINE'>('PAY_ON_DELIVERY');
  const [customerEmail, setCustomerEmail] = useState('');
  const [offlineOrderCategory, setOfflineOrderCategory] = useState<'website_order' | 'referrals' | ''>('');
  const [dismissedError, setDismissedError] = useState(false);
  /** Client-side guard message, so a blocked submit always explains itself. */
  const [validationError, setValidationError] = useState('');

  // Extra custom fields
  const [extraFields, setExtraFields] = useState<Array<{ label: string; value: string }>>([]);

  // Product + offer selection (single product per order, like the customer flow)
  const [productId, setProductId] = useState('');
  const [selectedOfferLabel, setSelectedOfferLabel] = useState('');

  const selectedProduct = products.find((p) => p.id === productId);
  const offers = selectedProduct?.offers ?? [];
  const selectedOffer = offers.find((o) => o.label === selectedOfferLabel);
  const {
    showCurrency,
    countryMissing,
    countryOptions,
    currencyCode,
    setCurrencyCode,
    resetCountry,
    currentCurrencyInfo,
    isBaseCurrency,
    offerPriceInCurrency,
    pricedOffers,
    selectedOfferPrice,
    regionOptions,
  } = useOrderCurrencyPricing(
    offers,
    selectedOfferLabel,
    () => setSelectedOfferLabel(''),
    // A state from the previous country must not be saved on this one.
    () => setDeliveryState(''),
  );
  // Pay online is naira only (owner 2026-12-08): any other country is always
  // Pay on delivery, even if Pay online was picked before switching country.
  const payOnlineAllowed = (currencyCode || 'NGN').toUpperCase() === 'NGN';
  const paymentMethod = payOnlineAllowed ? paymentMethodChoice : 'PAY_ON_DELIVERY';

  useFetcherToast(fetcher.data, { successMessage: 'Offline order created', skipErrorToast: open });

  const actionError = fetcherSurface.rawError;
  useEffect(() => {
    if (actionError) setDismissedError(false);
  }, [actionError]);

  useEffect(() => {
    if (open && cartPrefill) {
      // Country first: changing it clears the delivery state, set again below.
      if (cartPrefill.currencyCode && countryOptions.some((c) => c.value === cartPrefill.currencyCode)) {
        setCurrencyCode(cartPrefill.currencyCode);
      }
      if (cartPrefill.customerName) setCustomerName(cartPrefill.customerName);
      if (cartPrefill.customerPhone) setCustomerPhone(cartPrefill.customerPhone);
      if (cartPrefill.customerAddress) setCustomerAddress(cartPrefill.customerAddress);
      if (cartPrefill.deliveryAddress) setDeliveryAddress(cartPrefill.deliveryAddress);
      if (cartPrefill.deliveryState) setDeliveryState(cartPrefill.deliveryState);
      if (cartPrefill.deliveryNotes) setDeliveryNotes(cartPrefill.deliveryNotes);
      if (cartPrefill.customerGender) setCustomerGender(cartPrefill.customerGender as 'male' | 'female');
      if (cartPrefill.preferredDeliveryDate) setPreferredDeliveryDate(cartPrefill.preferredDeliveryDate);
      if (cartPrefill.customerEmail) setCustomerEmail(cartPrefill.customerEmail);
      if (cartPrefill.paymentMethod === 'PAY_ONLINE') setPaymentMethod('PAY_ONLINE');
      if (cartPrefill.productId) {
        setProductId(cartPrefill.productId);
        const product = products.find((p) => p.id === cartPrefill.productId);
        const offer = cartPrefill.offerLabel
          ? product?.offers?.find((o) => o.label === cartPrefill.offerLabel)
          : product?.offers?.[0];
        if (offer) setSelectedOfferLabel(offer.label);
      }
    } else if (open && initialCustomerName?.trim()) {
      setCustomerName(initialCustomerName.trim());
    }
  }, [open, initialCustomerName, cartPrefill]);

  const handleCreateOrderSuccess = useCallback(
    (data: { success: true } & Record<string, unknown>) => {
      onClose();
      resetForm();
      const orderId = (data as { orderId?: string }).orderId;
      if (orderId) onSuccess?.(orderId);
    },
    [onSuccess, onClose],
  );
  useCloseOnFetcherSuccess(fetcher, handleCreateOrderSuccess);

  function resetForm() {
    setValidationError('');
    setCustomerName('');
    setCustomerPhone('');
    setCustomerAddress('');
    setDeliveryAddress('');
    setDeliveryNotes('');
    setDeliveryState('');
    setCustomerGender('');
    setPreferredDeliveryDate('');
    setPaymentMethod('PAY_ON_DELIVERY');
    setCustomerEmail('');
    setProductId('');
    setSelectedOfferLabel('');
    setOfflineOrderCategory('');
    setExtraFields([]);
    resetCountry();
  }

  function onProductChange(id: string) {
    setProductId(id);
    // Auto-select first offer
    const product = products.find((p) => p.id === id);
    const firstOffer = product?.offers?.find((o) => offerPriceInCurrency(o) != null);
    setSelectedOfferLabel(firstOffer?.label ?? '');
  }

  const totalAmount = selectedOfferPrice ?? 0;

  function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    // Never return silently — the Product field is a SearchableSelect whose
    // `required` is only a visual asterisk (no native validation), so a bare
    // `return` here looks identical to a broken button.
    if (countryMissing) {
      setValidationError("Select the order's country before creating the order.");
      return;
    }
    if (!productId || !selectedOffer) {
      setValidationError('Select a product and an offer before creating the order.');
      return;
    }
    if (selectedOfferPrice == null) {
      setValidationError(`This offer has no ${currencyCode} price. Ask marketing to add one.`);
      return;
    }
    if (!offlineOrderCategory) {
      setValidationError('Select a category before creating the order.');
      return;
    }
    setValidationError('');

    const validItems = [{
      productId,
      quantity: selectedOffer.qty,
      unitPrice: selectedOfferPrice,
      offerLabel: selectedOffer.label,
    }];

    const formData = new FormData();
    formData.set('intent', 'createOffline');
    formData.set('customerName', customerName.trim());
    formData.set('customerPhone', customerPhone.trim());
    formData.set('paymentMethod', paymentMethod);
    formData.set('items', JSON.stringify(validItems));
    formData.set('totalAmount', String(totalAmount.toFixed(2)));
    if (currencyCode) formData.set('currencyCode', currencyCode);
    if (cartPrefill?.cartId) formData.set('cartId', cartPrefill.cartId);
    if (customerAddress.trim()) formData.set('customerAddress', customerAddress.trim());
    // Always sent (both required): omitting a blank would surface as a
    // confusing "invalid input" rather than "delivery address is required".
    formData.set('deliveryAddress', deliveryAddress.trim());
    if (deliveryNotes.trim()) formData.set('deliveryNotes', deliveryNotes.trim());
    formData.set('deliveryState', deliveryState.trim());
    if (customerGender) formData.set('customerGender', customerGender);
    if (preferredDeliveryDate.trim()) formData.set('preferredDeliveryDate', preferredDeliveryDate.trim());
    if (paymentMethod === 'PAY_ONLINE' && customerEmail.trim()) formData.set('customerEmail', customerEmail.trim());
    if (offlineOrderCategory) formData.set('offlineOrderCategory', offlineOrderCategory);
    // Extra custom fields → orders.custom_fields JSONB
    const filledFields = extraFields.filter((f) => f.label.trim() && f.value.trim());
    if (filledFields.length > 0) {
      const customFields: Record<string, { label: string; value: string }> = {};
      for (const f of filledFields) {
        const id = f.label.trim().toLowerCase().replace(/\s+/g, '_');
        customFields[id] = { label: f.label.trim(), value: f.value.trim() };
      }
      formData.set('customFields', JSON.stringify(customFields));
    }
    if (branchId?.trim()) formData.set('branchId', branchId.trim());
    fetcher.submit(formData, { method: 'post' });
  }

  if (!open) return null;

  const isSubmitting = fetcher.state !== 'idle';

  return (
    <Modal
      open
      onClose={onClose}
      maxWidth="max-w-lg"
      role="dialog"
      aria-labelledby="create-offline-order-title"
      contentClassName="p-0 flex flex-col overflow-hidden min-h-0 border border-app-border"
    >
        <div className="flex items-center justify-between border-b border-app-border pb-3 shrink-0 px-4 pt-4 sm:px-5 sm:pt-5">
          <h2 id="create-offline-order-title" className="text-lg font-semibold text-app-fg">
            {cartPrefill ? 'Recover from cart' : 'Create offline order'}
          </h2>
          <button
            type="button"
            onClick={onClose}
            className="text-app-fg-muted hover:text-app-fg"
            aria-label="Close"
          >
            <span className="text-xl leading-none">&times;</span>
          </button>
        </div>

        <form onSubmit={handleSubmit} className="flex flex-col flex-1 min-h-0">
          <div className="flex-1 min-h-0 overflow-y-auto space-y-4 px-4 sm:px-5 py-4">
            {actionError && !dismissedError && (
              <PageNotification
                variant="error"
                message={fetcherSurface.friendlyError}
                durationMs={5000}
                onDismiss={() => setDismissedError(true)}
              />
            )}
            {validationError && (
              <PageNotification
                variant="error"
                message={validationError}
                durationMs={5000}
                onDismiss={() => setValidationError('')}
              />
            )}

            {/* Country = order currency. Drives the phone dial code, delivery
                states and offer prices. Required when the user works in several
                countries and the top bar is on "All countries". */}
            {showCurrency && (
              <FormSelect
                id="offline-order-country"
                label="Country"
                value={currencyCode}
                onChange={(e) => setCurrencyCode(e.target.value)}
                required
                options={[{ value: '', label: 'Select country' }, ...countryOptions]}
                hint={countryMissing ? undefined : `Amounts in ${currentCurrencyInfo?.symbol ?? ''} ${currencyCode}`.trim()}
              />
            )}

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <TextInput
                type="text"
                label="Customer name"
                required
                minLength={2}
                value={customerName}
                onChange={(e) => setCustomerName(e.target.value)}
                placeholder="Full name"
              />
              <CustomerPhoneInput
                value={customerPhone}
                onChange={setCustomerPhone}
                currencyCode={currencyCode}
              />
            </div>

            <TextInput
              type="text"
              label="Customer address"
              value={customerAddress}
              onChange={(e) => setCustomerAddress(e.target.value)}
              placeholder="Address"
            />
            {/* Required, matching the public form. This path previously let an
                order through with no address, which reached logistics
                undeliverable. Cart-recovered orders prefill this above, but a
                cart abandoned before the address step leaves it blank. */}
            <TextInput
              type="text"
              label="Delivery address"
              value={deliveryAddress}
              onChange={(e) => setDeliveryAddress(e.target.value)}
              placeholder="House number, street, area / nearest landmark"
              required
            />
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <FormSelect
                label="Delivery state"
                value={deliveryState}
                onChange={(e) => setDeliveryState(e.target.value)}
                required
                disabled={countryMissing}
                options={[
                  { value: '', label: countryMissing ? 'Select country first' : 'Select state' },
                  ...regionOptions.map((s) => ({ value: s, label: s })),
                  ...(deliveryState && !regionOptions.includes(deliveryState)
                    ? [{ value: deliveryState, label: deliveryState }]
                    : []),
                ]}
              />
              <TextInput
                type="date"
                label="Preferred delivery date"
                value={preferredDeliveryDate}
                min={new Date().toISOString().split('T')[0]}
                onChange={(e) => setPreferredDeliveryDate(e.target.value)}
              />
            </div>
            <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
              <FormSelect
                id="offline-order-category"
                label="Category"
                value={offlineOrderCategory}
                onChange={(e) => setOfflineOrderCategory(e.target.value as 'website_order' | 'referrals' | '')}
                options={[
                  { value: '', label: 'Select category' },
                  { value: 'website_order', label: 'Website order' },
                  { value: 'referrals', label: 'Referrals' },
                ]}
                required
              />
              <FormSelect
                id="offline-order-gender"
                label="Gender"
                value={customerGender}
                onChange={(e) => setCustomerGender(e.target.value as 'male' | 'female' | '')}
                placeholder="Optional"
                options={[
                  { value: 'male', label: 'Male' },
                  { value: 'female', label: 'Female' },
                ]}
              />
              <FormSelect
                id="offline-order-payment"
                label="Payment method"
                value={paymentMethod}
                onChange={(e) => setPaymentMethod(e.target.value as 'PAY_ON_DELIVERY' | 'PAY_ONLINE')}
                options={[
                  { value: 'PAY_ON_DELIVERY', label: 'Pay on delivery' },
                  // Pay online is naira only (owner 2026-12-08).
                  ...(payOnlineAllowed ? [{ value: 'PAY_ONLINE', label: 'Pay online' }] : []),
                ]}
              />
            </div>
            {paymentMethod === 'PAY_ONLINE' && (
              <TextInput
                type="email"
                label="Customer email"
                required={paymentMethod === 'PAY_ONLINE'}
                value={customerEmail}
                onChange={(e) => setCustomerEmail(e.target.value)}
                placeholder="email@example.com"
              />
            )}

            {/* ── Product + Offer Selection ───────────────── */}
            <div className="space-y-3">
              <SearchableSelect
                id="offline-order-product"
                label="Product"
                required
                value={productId}
                onChange={onProductChange}
                placeholder="Select product"
                options={products.map((p) => ({ value: p.id, label: p.name }))}
                searchPlaceholder="Search products..."
                wrapperClassName="w-full"
              />

              {productId && countryMissing && (
                <p className="text-sm text-app-fg-muted">Select the country to see offer prices.</p>
              )}

              {productId && !countryMissing && offers.length > 0 && pricedOffers.length === 0 && (
                <p className="text-sm text-amber-600 dark:text-amber-400">
                  {selectedProduct?.name} has no {currencyCode} price yet. Ask marketing to add one.
                </p>
              )}

              {productId && !countryMissing && offers.length > 0 && (
                <div>
                  <label className="block text-sm font-medium text-app-fg-muted mb-2">
                    Select offer *
                  </label>
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                    {offers.map((offer) => {
                      const isSelected = selectedOfferLabel === offer.label;
                      const price = offerPriceInCurrency(offer);
                      return (
                        <button
                          key={offer.label}
                          type="button"
                          disabled={price == null}
                          onClick={() => setSelectedOfferLabel(offer.label)}
                          className={`rounded-lg border-2 p-3 text-left transition-colors disabled:opacity-50 disabled:cursor-not-allowed ${
                            isSelected
                              ? 'border-brand-500 bg-brand-50/10 dark:bg-brand-900/20'
                              : 'border-app-border bg-app-elevated hover:border-app-fg-muted'
                          }`}
                        >
                          <p className="text-sm font-semibold text-app-fg">{offer.label}</p>
                          <div className="flex items-center justify-between gap-2 mt-1">
                            <span className="text-xs text-app-fg-muted">Qty: {offer.qty}</span>
                            <span className="text-sm font-bold text-app-fg tabular-nums">
                              {price == null ? (
                                <span className="text-xs font-medium text-app-fg-muted">No {currencyCode} price</span>
                              ) : isBaseCurrency ? (
                                <NairaPrice amount={price} />
                              ) : (
                                formatMoney(price, currentCurrencyInfo)
                              )}
                            </span>
                          </div>
                        </button>
                      );
                    })}
                  </div>
                </div>
              )}

              {/* Selected offer summary */}
              {selectedOffer && (
                <div className="rounded-lg border border-app-border bg-app-hover px-3 py-2 flex items-center justify-between">
                  <div className="text-sm text-app-fg">
                    <span className="font-medium">{selectedProduct?.name}</span>
                    <span className="text-app-fg-muted"> · {selectedOffer.label} · Qty {selectedOffer.qty}</span>
                  </div>
                  <span className="text-sm font-bold text-app-fg tabular-nums">
                    {isBaseCurrency ? <NairaPrice amount={totalAmount} /> : formatMoney(totalAmount, currentCurrencyInfo)}
                  </span>
                </div>
              )}
            </div>

            <TextInput
              type="text"
              label="Delivery notes"
              value={deliveryNotes}
              onChange={(e) => setDeliveryNotes(e.target.value)}
              placeholder="Notes"
            />

            {/* ── Extra Fields ─────────────────────────────── */}
            <div>
              <div className="flex items-center justify-between mb-2">
                <label className="block text-sm font-medium text-app-fg-muted">
                  Extra fields
                </label>
                <Button
                  type="button"
                  variant="secondary"
                  size="sm"
                  onClick={() => setExtraFields((prev) => [...prev, { label: '', value: '' }])}
                >
                  + Add field
                </Button>
              </div>
              {extraFields.length > 0 && (
                <div className="space-y-2">
                  {extraFields.map((field, idx) => (
                    <div key={idx} className="flex items-end gap-2 rounded-lg bg-app-hover p-2.5">
                      <div className="flex-1 min-w-0">
                        <TextInput
                          label={idx === 0 ? 'Label' : undefined}
                          value={field.label}
                          onChange={(e) =>
                            setExtraFields((prev) =>
                              prev.map((f, i) => (i === idx ? { ...f, label: e.target.value } : f)),
                            )
                          }
                          placeholder="e.g. Health condition"
                          controlSize="sm"
                        />
                      </div>
                      <div className="flex-1 min-w-0">
                        <TextInput
                          label={idx === 0 ? 'Value' : undefined}
                          value={field.value}
                          onChange={(e) =>
                            setExtraFields((prev) =>
                              prev.map((f, i) => (i === idx ? { ...f, value: e.target.value } : f)),
                            )
                          }
                          placeholder="e.g. Diabetes"
                          controlSize="sm"
                        />
                      </div>
                      <button
                        type="button"
                        onClick={() => setExtraFields((prev) => prev.filter((_, i) => i !== idx))}
                        className="shrink-0 text-app-fg-muted hover:text-danger-600 p-1"
                        aria-label="Remove field"
                      >
                        <svg className="w-4 h-4" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
                          <path strokeLinecap="round" strokeLinejoin="round" d="M6 18L18 6M6 6l12 12" />
                        </svg>
                      </button>
                    </div>
                  ))}
                </div>
              )}
            </div>
          </div>

          <div className="flex items-center justify-end gap-3 pt-4 border-t border-app-border shrink-0 px-4 sm:px-5 pb-[max(1rem,env(safe-area-inset-bottom))]">
            <Button type="button" variant="secondary" onClick={onClose} disabled={isSubmitting}>
              Cancel
            </Button>
            <Button
              type="submit"
              loading={isSubmitting}
              disabled={isSubmitting || !selectedOffer || !deliveryAddress.trim() || !deliveryState.trim()}
            >
              Create offline order
            </Button>
          </div>
        </form>
    </Modal>
  );
}
