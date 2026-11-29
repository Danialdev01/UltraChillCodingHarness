import { getJson, sendJson } from "./client";

export interface Profile {
  id: string;
  name: string;
  email: string;
}

export function fetchUser(id: string): Promise<Profile> {
  return fetch(`${"https://api.example.test"}/users/${id}`).then((r) => r.json());
}

export function renameUser(id: string, name: string): Promise<{ ok: boolean }> {
  return sendJson("PUT", `/users/${id}`, { name });
}

export function fetchMe(): Promise<Profile> {
  return getJson<Profile>("/users/me");
}
