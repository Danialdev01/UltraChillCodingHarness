import { describe, expect, it } from "vitest";
import { isDevServerCommand } from "./dev-server.js";

describe("isDevServerCommand", () => {
  it.each([
    "pnpm dev",
    "pnpm dev:nested",
    "cd /srv/app && pnpm dev:nested > /tmp/dev.log 2>&1",
    "PORT=3000 npm run dev &",
    "nohup npx next dev -p 4000 &> dev.log & sleep 5; tail -n 20 dev.log",
    "pnpm --filter web dev",
    "npm --prefix apps/web run dev",
    "yarn workspace web start",
    "npx vite --port 5173",
    "./node_modules/.bin/vite",
    "php artisan serve --host=0.0.0.0 --port=8000",
    "php -S localhost:8000",
    "python3 -m http.server 8080",
    "python manage.py runserver",
    "uv run uvicorn main:app --reload",
    "bash -lc 'cd web && pnpm dev'",
    "pnpm exec turbo run dev",
  ])("knows a server: %s", (command) => expect(isDevServerCommand(command)).toBe(true));

  it.each([
    "pnpm test",
    "pnpm exec vitest run dev.test.ts",
    "npx vite build",
    "next build",
    "pnpm build && pnpm start",
    "pnpm dev & pnpm test:e2e",
    "docker build .",
    "grep -r 'pnpm dev' .",
    "node scripts/migrate.js",
    "",
  ])("leaves anything else the longer wait: %s", (command) => expect(isDevServerCommand(command)).toBe(false));
});
