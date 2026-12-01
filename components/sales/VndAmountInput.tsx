"use client";

import type { InputHTMLAttributes } from "react";
import { formatNumber, normalizePriceInput } from "@/lib/inventory/money";
import { receiptPriceCaret } from "@/lib/inventory/receipt-price-input";

type Props = Omit<InputHTMLAttributes<HTMLInputElement>, "value" | "onChange" | "type"> & {
  value: number | string;
  onValueChange: (digits: string) => void;
};

export default function VndAmountInput({ value, onValueChange, ...props }: Props) {
  const digits = Number.isNaN(value) ? "" : normalizePriceInput(value).replace(/^0+(?=\d)/, "");
  const displayed = Number.isSafeInteger(Number(digits))
    ? formatNumber(digits) : digits.replace(/\B(?=(\d{3})+(?!\d))/g, ",");

  function change(input: HTMLInputElement, raw: string, offset: number) {
    // Reject invalid paste rather than turning -1 or 1.5 into another amount.
    if (!/^[\d,\s]*$/.test(raw)) return;
    const ungrouped = normalizePriceInput(raw);
    const next = ungrouped.replace(/^0+(?=\d)/, "");
    const formatted = next.replace(/\B(?=(\d{3})+(?!\d))/g, ",");
    const removedZeros = ungrouped.length - next.length;
    const prefix = normalizePriceInput(raw.slice(0, offset));
    const caret = receiptPriceCaret(next, Math.max(0, prefix.length - removedZeros), formatted);
    // Apply the mask and caret in the same input event. Deferring the caret can
    // override a later select-all/paste or the user's next selection.
    input.value = formatted;
    input.setSelectionRange(caret, caret);
    onValueChange(next);
  }

  return <input {...props} type="text" inputMode="numeric" value={displayed}
    onChange={event => change(event.currentTarget, event.currentTarget.value, event.currentTarget.selectionStart ?? 0)}
    onKeyDown={event => {
      const input = event.currentTarget;
      const at = input.selectionStart ?? 0;
      if (at !== input.selectionEnd) return;
      if (event.key === "Backspace" && displayed[at - 1] === ",") {
        event.preventDefault();
        change(input, displayed.slice(0, at - 2) + displayed.slice(at), at - 2);
      } else if (event.key === "Delete" && displayed[at] === ",") {
        event.preventDefault();
        change(input, displayed.slice(0, at) + displayed.slice(at + 2), at);
      }
    }} />;
}
