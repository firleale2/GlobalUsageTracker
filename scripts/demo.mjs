// Runs the tracker on made-up data, so you can try it (or take screenshots) without real logs.
import fs from 'node:fs';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { demo } from './demo-data.mjs';

const server = fileURLToPath(new URL('../server.mjs', import.meta.url));
const child = spawn(process.execPath, ['--no-warnings', server, ...process.argv.slice(2)], { stdio: 'inherit', env: { PORT: '4799', ...process.env, ...demo.env } });
for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, () => child.kill());
child.on('exit', (code) => { fs.rmSync(demo.dir, { recursive: true, force: true }); process.exit(code ?? 0); });
