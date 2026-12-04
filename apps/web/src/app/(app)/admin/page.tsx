import { redirect } from "next/navigation";

import { ADMIN } from "@/lib/sections";

/**
 * `/admin` has no content of its own: every page of Admin is a sidebar item
 * at `/admin/{page}`, and Usage is the first.
 */
export default function AdminRoot() {
  redirect(ADMIN.entry);
}
