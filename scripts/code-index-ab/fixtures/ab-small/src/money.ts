/** Cents to a display string, e.g. 1999 -> "$19.99". */
export function formatCents(cents: number, currency = "$"): string {
  const whole = Math.floor(cents / 100);
  const rest = String(cents % 100).padStart(2, "0");
  return `${currency}${whole}.${rest}`;
}

/** Sum of line totals in cents. */
export function subtotal(lines: { unitCents: number; quantity: number }[]): number {
  return lines.reduce((sum, line) => sum + line.unitCents * line.quantity, 0);
}
