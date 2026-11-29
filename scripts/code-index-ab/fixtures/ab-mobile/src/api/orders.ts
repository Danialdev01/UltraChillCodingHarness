import { getJson, sendJson } from "./client";

export interface Order {
  id: string;
  totalCents: number;
}

export function fetchOrders(userId: string): Promise<Order[]> {
  return getJson<Order[]>(`/orders?userId=${encodeURIComponent(userId)}`);
}

export function placeOrder(userId: string, totalCents: number): Promise<Order> {
  return sendJson<Order>("POST", "/orders", { userId, totalCents });
}
