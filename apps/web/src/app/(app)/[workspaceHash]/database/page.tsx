import { ConnectionOverview } from "@/components/database/connection-overview";

/** The Database section's front door: every saved server and every database on it. */
export default function DatabasePage() {
  return <ConnectionOverview />;
}
