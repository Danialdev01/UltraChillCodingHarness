import { SharedGridSkeleton } from "@/components/shared-with-me-page";

/** Shown the instant the URL changes, until the page's data has streamed in. */
export default function Loading() {
  return <SharedGridSkeleton />;
}
