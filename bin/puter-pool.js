#!/usr/bin/env node
import { spawn, execSync } from 'child_process';
import path from 'path';
import fs from 'fs';
import { fileURLToPath } from 'url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);
if (args.includes('--help') || args.includes('-h')) {
  console.log(`puter pool — Free AI API pool\n\nUsage:\n  puter pool          Start backend :3000 + dashboard :5173\n  puter-pool          Alias for puter pool\n  puter pool --help   Show this help\n\nAfter start: open http://localhost:5173 → Add cartridge → Sign in with Puter`);
  process.exit(0);
}
const poolArgs = args[0] === 'pool' ? args.slice(1) : args;
if (poolArgs.length && poolArgs[0] !== undefined) {
  console.error(`Unknown command: ${poolArgs[0]}\nTry: puter pool`);
  process.exit(1);
}

function cleanup(command, options) {
  try {
    execSync(command, { stdio: 'ignore', ...options });
  } catch (err) {
    if (process.env.DEBUG) console.error(`[cleanup] ${command}:`, err);
  }
}

cleanup('lsof -ti:3000 2>/dev/null | xargs kill -9 2>/dev/null || true', { cwd: root });
cleanup('lsof -ti:5173 2>/dev/null | xargs kill -9 2>/dev/null || true', { cwd: root });
cleanup('lsof -ti:5174 2>/dev/null | xargs kill -9 2>/dev/null || true', { cwd: root });
cleanup('pkill -f "tsx watch" 2>/dev/null || true');
cleanup('pkill -f vite 2>/dev/null || true');

const concurrently = path.join(root, 'node_modules', '.bin', 'concurrently');
const hasConcurrently = fs.existsSync(concurrently);

let child;
if (hasConcurrently) {
  child = spawn(concurrently, ['npm:dev:server', 'npm:dev:client'], {
    cwd: root,
    stdio: 'inherit',
    shell: true,
    env: { ...process.env, FORCE_COLOR: '1' },
  });
} else {
  child = spawn('npm', ['run', 'dev'], { cwd: root, stdio: 'inherit', shell: true });
}
child.on('close', code => process.exit(code ?? 0));
child.on('error', err => { console.error(err); process.exit(1); });
