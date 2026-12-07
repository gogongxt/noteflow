// Holds the watcher's pandoc server (startPandocHost, src/render/pandoc.ts) as
// a child of the watcher: their IPC channel closes when the watcher goes, even
// by SIGKILL, and the server stops with it.
import { PandocServer } from '../render/pandoc.ts';

const server = new PandocServer();
// Before the start: a watcher that goes meanwhile still takes the server along.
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
