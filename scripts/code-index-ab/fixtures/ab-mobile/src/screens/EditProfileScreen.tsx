import { useState } from "react";
import { Button, TextInput, View } from "react-native";
import { fetchUser, renameUser } from "../api/users";

export function EditProfileScreen({ userId }: { userId: string }) {
  const [name, setName] = useState("");
  return (
    <View>
      <TextInput value={name} onChangeText={setName} onFocus={() => void fetchUser(userId).then((p) => setName(p.name))} />
      <Button title="Save" onPress={() => void renameUser(userId, name)} />
    </View>
  );
}
