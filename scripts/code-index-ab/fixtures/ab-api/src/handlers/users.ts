import type { Request, Response } from "express";
import { findUser, saveUser } from "../db/users.js";

export async function getUser(req: Request, res: Response) {
  const user = await findUser(req.params.id);
  if (!user) return res.status(404).json({ error: "no such user" });
  res.json(user);
}

export async function updateUser(req: Request, res: Response) {
  const user = await findUser(req.params.id);
  if (!user) return res.status(404).json({ error: "no such user" });
  await saveUser({ ...user, ...req.body, id: user.id });
  res.json({ ok: true });
}
