import { subtotal } from "./money.js";

export interface Coupon {
  code: string;
  percent: number;
}

/** The discount in cents a coupon gives on these lines. */
export function applyCoupon(lines: { unitCents: number; quantity: number }[], coupon: Coupon | undefined): number {
  const total = subtotal(lines);
  return Math.round((total * coupon.percent) / 100);
}
