import { applyCoupon, type Coupon } from "./discount.js";
import { formatCents, subtotal } from "./money.js";

export interface CartLine {
  sku: string;
  unitCents: number;
  quantity: number;
}

export function cartTotal(lines: CartLine[], coupon?: Coupon): number {
  return subtotal(lines) - applyCoupon(lines, coupon);
}

export function cartSummary(lines: CartLine[], coupon?: Coupon): string {
  return `${lines.length} items, ${formatCents(cartTotal(lines, coupon))}`;
}
