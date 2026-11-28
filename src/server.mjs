import path from 'node:path';
import { createServer } from './http.mjs';
import { Application } from './app.mjs';

const dataDir = path.resolve(process.env.DRILL_DATA_DIR || path.join(process.cwd(), '.local', 'drill'));
const port = Number(process.env.DRILL_PORT || 4400);
const host = process.env.DRILL_HOST || '127.0.0.1';
const authToken = process.env.DRILL_KEY || 'local-synthetic-drill';

const app = await new Application(dataDir).load();
const server = createServer(app, { authToken });

server.listen(port, host, () => {
  process.stdout.write(JSON.stringify({
    message: '接处警协同后端已启动', port: server.address().port, host,
    dataDir, stateSeq: app.state.seq,
  }) + '\n');
});

const shutdown = () => server.close(() => process.exit(0));
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
