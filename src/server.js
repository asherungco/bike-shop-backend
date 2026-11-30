import app from "./app.js";
import { env } from "./config/env.js";
import { startMayaWebhookWorker } from "./controllers/paymentController.js";

app.listen(env.PORT, () => {
  startMayaWebhookWorker();
  console.log(`Bike Shop API running at http://localhost:${env.PORT}`);
  console.log(`Health check: http://localhost:${env.PORT}/api/health`);
});
