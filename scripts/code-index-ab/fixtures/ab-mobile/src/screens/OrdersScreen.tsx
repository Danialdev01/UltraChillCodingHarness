import { useEffect, useState } from "react";
import { FlatList, Text } from "react-native";
import { fetchOrders, type Order } from "../api/orders";

export function OrdersScreen({ userId }: { userId: string }) {
  const [orders, setOrders] = useState<Order[]>([]);
  useEffect(() => {
    void fetchOrders(userId).then(setOrders);
  }, [userId]);
  return <FlatList data={orders} renderItem={({ item }) => <Text>{item.id}</Text>} />;
}
