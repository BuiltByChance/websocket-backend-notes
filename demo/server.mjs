import { startOrders } from './orders.mjs';

const app = await startOrders({
  port: Number(process.env.PORT ?? 8765),
  publicOrigin: process.env.PUBLIC_ORIGIN,
});
console.log('浏览器入口', app.origin);
console.log('本机监听', app.localOrigin);
let stopping = false;
async function stop() {
  if (stopping) return;
  stopping = true;
  await app.stop();
  console.log('连接统计', app.metrics);
}
process.once('SIGINT', stop);
process.once('SIGTERM', stop);
