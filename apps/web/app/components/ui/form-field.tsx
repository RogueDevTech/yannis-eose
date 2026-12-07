/**
 * FormField — wraps any input with a label, hint, and error message.
 * Use this when you need a custom input that doesn't fit TextInput/FormSelect/Textarea
 * but still needs consistent label + error layout.
 *
 * For standard inputs prefer TextInput, FormSelect, Textarea, or AmountInput
 * which already include built-in label/hint/error support.
 */

import { Children, cloneElement, isValidElement, useId } from 'react';

interface FormFieldProps {
  /** Plain text or rich content (e.g. an inline spinner + status chip). */
  label?: React.ReactNode;
  /** Plain text or rich content (e.g. an inline link) rendered under the input. */
  hint?: React.ReactNode;
  error?: string;
  required?: boolean;
  /** The label's `for`. Optional: without it, a single child element that has no id gets a
   * generated one, so the label is always tied to its input (screen readers, label clicks). */
  htmlFor?: string;
  children: React.ReactNode;
  className?: string;
}

export function FormField({ label, hint, error, required, htmlFor, children, className = '' }: FormFieldProps) {
  const hasError = Boolean(error);
  const autoId = useId();
  let labelFor = htmlFor;
  let content = children;
  if (!labelFor && label && Children.count(children) === 1 && isValidElement(children)) {
    const childProps = children.props as { id?: string };
    labelFor = childProps.id ?? autoId;
    if (!childProps.id) content = cloneElement(children as React.ReactElement<{ id?: string }>, { id: autoId });
  }

  return (
    <div className={['flex flex-col gap-1', className].filter(Boolean).join(' ')}>
      {label && (
        <label
          htmlFor={labelFor}
          className="text-xs font-medium text-app-fg-muted"
        >
          {label}
          {required && <span className="ml-0.5 text-danger-500">*</span>}
        </label>
      )}

      {content}

      {(error || hint) && (
        <p className={['text-xs', hasError ? 'text-danger-500' : 'text-app-fg-muted'].join(' ')}>
          {error ?? hint}
        </p>
      )}
    </div>
  );
}
