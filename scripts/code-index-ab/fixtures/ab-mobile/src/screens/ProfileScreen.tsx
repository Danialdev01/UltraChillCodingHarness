import { useEffect, useState } from "react";
import { Text, View } from "react-native";
import { fetchUser, type Profile } from "../api/users";

export function ProfileScreen({ userId }: { userId: string }) {
  const [profile, setProfile] = useState<Profile | null>(null);
  useEffect(() => {
    void fetchUser(userId).then(setProfile);
  }, [userId]);
  return (
    <View>
      <Text>{profile?.name ?? "…"}</Text>
    </View>
  );
}
