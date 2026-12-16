const logger = { child: () => logger, info() {}, warn() {} };
const orderId = 7;

logger.info(`Saved order ${orderId}`);
logger.warn("Order {OrderId} is late", {});
logger.child("orders").info("Loaded {count} orders", { count: 3 });
console.log(`Not a logger: ${orderId}`);
