// End-to-end check for the Cloudflare Worker DERP relay: starts `wrangler dev`, performs two
// real DERP handshakes and relays a packet between them. Run: node scripts/e2e/cf-worker-derp.mjs

import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { boxOpen, boxSeal, generateKeyPair } from '../../cf-worker/src/box.ts';

const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const workerDir = join(root, 'cf-worker');
const port = 8799;
const baseUrl = `http://127.0.0.1:${port}`;
const wsUrl = `ws://127.0.0.1:${port}/`;

const require = createRequire(import.meta.url);
const wranglerBin = join(dirname(require.resolve('wrangler/package.json', { paths: [workerDir] })), 'bin', 'wrangler.js');

const MAGIC = Uint8Array.from([0x44, 0x45, 0x52, 0x50, 0xf0, 0x9f, 0x94, 0x91]);

function encodeFrame(type, payload = new Uint8Array(0)) {
	const frame = new Uint8Array(5 + payload.length);
	frame[0] = type;
	new DataView(frame.buffer).setUint32(1, payload.length);
	frame.set(payload, 5);
	return frame;
}

function concat(...parts) {
	const out = new Uint8Array(parts.reduce((length, part) => length + part.length, 0));
	let offset = 0;
	for (const part of parts) {
		out.set(part, offset);
		offset += part.length;
	}
	return out;
}

const toHex = (bytes) => Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('');

class Client {
	constructor(ws) {
		this.ws = ws;
		this.frames = [];
		this.waiters = [];
		ws.binaryType = 'arraybuffer';
		ws.addEventListener('message', (event) => {
			const data = new Uint8Array(event.data);
			const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
			const frame = { type: data[0], payload: data.slice(5, 5 + view.getUint32(1)) };
			const waiter = this.waiters.shift();
			if (waiter) waiter(frame);
			else this.frames.push(frame);
		});
	}

	nextFrame() {
		const frame = this.frames.shift();
		if (frame) return Promise.resolve(frame);
		return new Promise((resolve) => this.waiters.push(resolve));
	}

	get closed() {
		return new Promise((resolve) => this.ws.addEventListener('close', (event) => resolve(event.code), { once: true }));
	}
}

async function connect(path = '/') {
	const ws = new WebSocket(`${wsUrl.slice(0, -1)}${path}`, 'derp');
	await new Promise((resolve, reject) => {
		ws.addEventListener('open', resolve, { once: true });
		ws.addEventListener('error', () => reject(new Error('websocket failed to open')), { once: true });
	});
	return new Client(ws);
}

async function handshake(client) {
	const keyFrame = await client.nextFrame();
	if (keyFrame.type !== 0x01) throw new Error(`expected FrameServerKey, got 0x${keyFrame.type.toString(16)}`);
	const magic = keyFrame.payload.subarray(0, MAGIC.length);
	if (!magic.every((byte, i) => byte === MAGIC[i])) throw new Error('FrameServerKey magic mismatch');
	const serverKey = keyFrame.payload.slice(MAGIC.length);
	if (serverKey.length !== 32) throw new Error(`server key is ${serverKey.length} bytes`);

	const keys = generateKeyPair();
	const nonce = crypto.getRandomValues(new Uint8Array(24));
	const info = new TextEncoder().encode(JSON.stringify({ version: 2 }));
	client.ws.send(encodeFrame(0x02, concat(keys.publicKey, nonce, boxSeal(info, nonce, serverKey, keys))));

	const infoFrame = await client.nextFrame();
	if (infoFrame.type !== 0x03) throw new Error(`expected FrameServerInfo, got 0x${infoFrame.type.toString(16)}`);
	const sealedNonce = infoFrame.payload.subarray(0, 24);
	const opened = boxOpen(infoFrame.payload.subarray(24), sealedNonce, serverKey, keys);
	if (opened === null) throw new Error('cannot open FrameServerInfo');
	const serverInfo = JSON.parse(new TextDecoder().decode(opened));
	if (serverInfo.version !== 2) throw new Error(`unexpected protocol version ${serverInfo.version}`);
	return { keys, serverKey };
}

function check(condition, message) {
	if (!condition) throw new Error(message);
	console.log(`ok - ${message}`);
}

async function waitForServer() {
	const deadline = Date.now() + 8_000;
	while (Date.now() < deadline) {
		try {
			const response = await fetch(baseUrl);
			if (response.ok) return response;
		} catch {
			// not listening yet
		}
		await new Promise((resolve) => setTimeout(resolve, 100));
	}
	throw new Error('wrangler dev did not start in time');
}

function stopServer(child) {
	if (child.exitCode !== null) return;
	if (process.platform === 'win32') {
		spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore' });
	} else {
		child.kill('SIGTERM');
	}
}

const server = spawn(
	process.execPath,
	[
		wranglerBin,
		'dev',
		'--ip',
		'127.0.0.1',
		'--port',
		String(port),
		'--var',
		'DERP_SECRETS:s=sbp v=https://sbp.com/functions/v1/derp, foo=https://foo.example.com/edge/derp',
	],
	{
		cwd: workerDir,
		env: { ...process.env, CI: 'true', WRANGLER_SEND_METRICS: 'false', NO_COLOR: '1' },
		stdio: ['ignore', 'pipe', 'pipe'],
	},
);
let serverLog = '';
server.stdout.on('data', (chunk) => (serverLog += chunk));
server.stderr.on('data', (chunk) => (serverLog += chunk));

try {
	const response = await waitForServer();
	const body = await response.text();
	check(body.startsWith('derp server'), 'plain GET explains the websocket endpoint');

	const mapResponse = await fetch(`${baseUrl}/derpmap.json`);
	const map = await mapResponse.json();
	const nodes = Object.values(map.Regions).flatMap((region) => region.Nodes);
	check(mapResponse.headers.get('content-type')?.includes('application/json'), 'derpmap.json is served as JSON');
	const cfRegion = map.Regions['900'];
	check(
		cfRegion.Nodes.some((node) => node.HostName === '<host>' && node.Endpoint === '/api/test/derp') &&
			cfRegion.Nodes.some((node) => node.HostName === 'stun.cloudflare.com' && node.STUNOnly === true),
		'derpmap lists the worker DERP node with endpoint and Cloudflare STUN in region 900',
	);
	check(
		Object.values(map.Regions).every((region) => region.Nodes.some((node) => !node.STUNOnly)),
		'no region is STUN-only',
	);
	const biliRegion = map.Regions['901'];
	check(
		biliRegion.Nodes.some((node) => node.HostName === '<host>' && node.Endpoint === '/api/test/derp') &&
			biliRegion.Nodes.some((node) => node.HostName === 'stun.chat.bilibili.com' && node.STUNOnly === true),
		'derpmap lists the worker DERP node and Bilibili STUN in region 901',
	);

	const secretRes = await fetch(`${baseUrl}/derpmap.json?s=sbp`);
	const secretMap = await secretRes.json();
	const secretNode = secretMap.Regions['900'].Nodes.find((node) => !node.STUNOnly);
	check(
		secretRes.headers.get('cache-control')?.includes('no-store') &&
			secretNode.HostName === 'sbp.com' &&
			secretNode.DERPPort === 443 &&
			secretNode.Endpoint === '/functions/v1/derp' &&
			secretMap.Regions['900'].Nodes.some((node) => node.HostName === 'stun.cloudflare.com'),
		's=sbp resolves the secret url to host and endpoint',
	);
	const fooMap = await (await fetch(`${baseUrl}/derpmap.json?s=foo`)).json();
	const fooNode = fooMap.Regions['901'].Nodes.find((node) => !node.STUNOnly);
	check(fooNode.HostName === 'foo.example.com' && fooNode.Endpoint === '/edge/derp', 'name=url secret entry resolves too');
	const unknownRes = await fetch(`${baseUrl}/derpmap.json?s=missing`);
	check(unknownRes.status === 404, 'unknown secret returns 404');

	const first = await connect('/derp');
	check(first.ws.protocol === 'derp', 'derp subprotocol is echoed back');
	const firstHandshake = await handshake(first);
	check(firstHandshake.serverKey.length === 32, 'client completes the sealed DERP handshake');

	const second = await connect('/api/test/derp');
	const secondHandshake = await handshake(second);
	check(toHex(secondHandshake.serverKey) === toHex(firstHandshake.serverKey), 'server key is stable across connections');

	const packet = new TextEncoder().encode('hello derp');
	first.ws.send(encodeFrame(0x04, concat(secondHandshake.keys.publicKey, packet)));
	const relayed = await second.nextFrame();
	check(
		relayed.type === 0x05 &&
			toHex(relayed.payload.subarray(0, 32)) === toHex(firstHandshake.keys.publicKey) &&
			new TextDecoder().decode(relayed.payload.subarray(32)) === 'hello derp',
		'packet is relayed to the other peer',
	);

	const closed = first.closed;
	first.ws.send(encodeFrame(0x0a));
	check((await closed) === 1002, 'protocol violation closes the connection with 1002');

	console.log('PASS cf-worker derp endpoint');
} catch (error) {
	console.error(`FAIL ${error.message}`);
	console.error(serverLog.slice(-2000));
	process.exitCode = 1;
} finally {
	stopServer(server);
}
