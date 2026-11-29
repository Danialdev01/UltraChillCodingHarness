import type { Request, Response } from "express";

const orders: { id: string; userId: string; totalCents: number }[] = [];

export async function listOrders(req: Request, res: Response) {
  res.json(orders.filter((order) => order.userId === req.query.userId));
}

export async function createOrder(req: Request, res: Response) {
  const order = { id: String(orders.length + 1), userId: req.body.userId, totalCents: req.body.totalCents };
  orders.push(order);
  res.status(201).json(order);
}
