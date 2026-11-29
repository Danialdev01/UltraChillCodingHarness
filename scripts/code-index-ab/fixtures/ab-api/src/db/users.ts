export interface User {
  id: string;
  name: string;
  email: string;
}

const users = new Map<string, User>();

export async function findUser(id: string): Promise<User | undefined> {
  return users.get(id);
}

export async function saveUser(user: User): Promise<void> {
  users.set(user.id, user);
}
