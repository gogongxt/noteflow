// Holder of the watcher's pandoc server (startPandocHost in
// src/render/pandoc.ts): a child of the watcher, so the server lives exactly
// as long as the watcher — their channel closes when the watcher goes, by
// SIGKILL too.
import { PandocServer } from '../render/pandoc.ts';

const server = new PandocServer();
// Registered before the start: a watcher that goes meanwhile takes the server along.
process.on('disconnect', () => {
  server.stop();
  process.exit(0);
});
server.exited.then(() => process.exit(0));
try {
  await server.start();
  if (!process.connected) process.exit(0);
  process.send!({ port: server.port, version: server.info?.version ?? '', pid: server.proc?.pid });
} catch (err) {
  if (process.connected) process.send!({ error: (err as Error).message });
  process.exit(1);
}
