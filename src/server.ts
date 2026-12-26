import { buildApp } from './app.ts';
import { config } from './config.ts';
import { migrate, pool } from './db.ts';
import { startWorker } from './dispatch.ts';
import { hashPassword } from './auth.ts';

await migrate();
if (config.adminEmail && config.adminPassword) {
  await pool.query(
    `INSERT INTO users (role, name, email, password_hash) VALUES ('admin','admin',$1,$2) ON CONFLICT (email) DO NOTHING`,
    [config.adminEmail.toLowerCase(), await hashPassword(config.adminPassword)]);
}
await startWorker();
const app = await buildApp();
await app.listen({ port: config.port, host: '0.0.0.0' });
console.log(`listening on ${config.port}`);
