// A stand-in for a harness process that starts crosstalk's MCP server. Run it
// with a copy of node named after the harness ("opencode", "claude").
// Usage: <exe> fake-host.mjs <crosstalk cli> [wrapped]
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const [cli, wrapped] = process.argv.slice(2);
// "wrapped": one more plain node process in between, like a launcher script.
const node = process.env.PLAIN_NODE;
const child = spawn(node, wrapped ? [fileURLToPath(import.meta.url), cli] : [cli, 'mcp'], { stdio: 'inherit', windowsHide: true });
child.on('exit', () => process.exit(0));
