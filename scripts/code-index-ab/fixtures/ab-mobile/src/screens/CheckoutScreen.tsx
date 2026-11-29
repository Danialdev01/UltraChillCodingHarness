import { Button } from "react-native";
import { placeOrder } from "../api/orders";

export function CheckoutScreen({ userId, totalCents }: { userId: string; totalCents: number }) {
  return <Button title="Pay" onPress={() => void placeOrder(userId, totalCents)} />;
}
