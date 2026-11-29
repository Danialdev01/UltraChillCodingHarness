import express from "express";
import { createOrder, listOrders } from "./handlers/orders.js";
import { getUser, updateUser } from "./handlers/users.js";

export const app = express();
app.use(express.json());

app.get("/users/:id", getUser);
app.put("/users/:id", updateUser);
app.get("/orders", listOrders);
app.post("/orders", createOrder);

app.listen(8080);
