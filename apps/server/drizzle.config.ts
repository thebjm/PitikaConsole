import { defineConfig } from "drizzle-kit";

// `pnpm db:generate` turns changes in src/db/schema.ts into a new SQL migration in ./drizzle.
// Migrations are committed and applied automatically when the server starts.
export default defineConfig({
  dialect: "sqlite",
  schema: "./src/db/schema.ts",
  out: "./drizzle",
  strict: true,
  verbose: true,
});
