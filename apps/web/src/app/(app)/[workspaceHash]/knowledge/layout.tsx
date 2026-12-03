import { AreaGate } from "@/components/area-gate";

/** Closed off when a server admin took this account's access to the section away. */
export default function Layout({ children }: { children: React.ReactNode }) {
  return <AreaGate area="knowledge">{children}</AreaGate>;
}
