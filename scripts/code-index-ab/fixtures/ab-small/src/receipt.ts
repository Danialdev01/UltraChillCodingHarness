import type { CartLine } from "./cart.js";
import { formatCents } from "./money.js";

export function receiptLines(lines: CartLine[]): string[] {
  return lines.map((line) => `${line.sku} x${line.quantity}  ${formatCents(line.unitCents * line.quantity)}`);
}
