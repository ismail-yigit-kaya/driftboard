import { join } from "node:path";
import { createApp } from "./app.ts";

const port = Number(process.env.PORT ?? 4600);
const app = createApp({ dataDir: process.env.DATA_DIR ?? "data", distDir: join(import.meta.dirname, "../dist") });
app.server.listen(port, process.env.HOST, () => console.log(`Driftboard is running on http://localhost:${port}`));
for (const signal of ["SIGINT", "SIGTERM"] as const) process.once(signal, () => void app.close().then(() => process.exit(0)));
