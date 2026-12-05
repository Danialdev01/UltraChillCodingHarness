import { redirect } from "next/navigation";

/** Ongoing is now the Planned board: kept for old links and bookmarks. */
export default function Page() {
  redirect("/task/planned");
}
