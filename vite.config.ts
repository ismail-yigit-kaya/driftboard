import { defineConfig } from "vite";

export default defineConfig({
  base: "./",
  build: { target: "es2024" },
  server: { proxy: { "/sync": { target: "ws://localhost:4600", ws: true } } },
});
