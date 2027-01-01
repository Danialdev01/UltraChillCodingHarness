# Risks and unknowns

- The machine is shared, so small differences are noise. Compare old and new alternately, and quote ranges.
- Docker is unavailable: Dockerfile changes are proposed, not applied.
- Live providers, GitHub and the packaged desktop app are not exercised.
- `perf.spec.ts` waits for every skeleton in `<main>`, including the closed side panel's, so it can time out on a server where that panel has nothing to load.
- The contract recorder covers 18 read endpoints, not every route.
- One slowed-down page load on the new build was not ready after 45 s; 195 more loads were. If a page is ever reported stuck on its skeleton, start with `lib/load-workspace.ts`.
