import { config } from "../config";
import { expireDueOrders } from "../modules/orders/expiry";

/**
 * Background job: every `intervalMs`, expire overdue PENDING orders and release their quota.
 * Runs are never overlapped. Returns a function that stops the sweeper.
 */
export function startSweeper(intervalMs = config.SWEEPER_INTERVAL_MS): () => void {
  let running = false;
  const timer = setInterval(async () => {
    if (running) return;
    running = true;
    try {
      const count = await expireDueOrders();
      if (count > 0) console.log(`[sweeper] expired ${count} order(s)`);
    } catch (err) {
      console.error("[sweeper] run failed", err);
    } finally {
      running = false;
    }
  }, intervalMs);
  return () => clearInterval(timer);
}
