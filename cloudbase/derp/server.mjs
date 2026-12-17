// Serves the Supabase Deno DERP function on CloudBase's Node.js HTTP WebSocket runtime by
// providing the handful of Deno APIs it uses on top of node:net, node:tls and ws.

import { createServer } from 'node:http';
import { connect as netConnect, isIP } from 'node:net';
import { connect as tlsConnect } from 'node:tls';
import { WebSocketServer } from 'ws';

function wrapSocket(socket) {
	let buffered = Buffer.alloc(0);
	let pending;
	let ended = false;
	let failure;

	const onData = (chunk) => {
		if (pending === undefined) {
			buffered = buffered.length === 0 ? chunk : Buffer.concat([buffered, chunk]);
			return;
		}
		const { target, resolve } = pending;
		pending = undefined;
		const take = Math.min(target.length, chunk.length);
		target.set(chunk.subarray(0, take));
		if (take < chunk.length) buffered = Buffer.concat([buffered, chunk.subarray(take)]);
		resolve(take);
	};
	const onEnd = () => {
		ended = true;
		if (pending !== undefined) {
			const { resolve } = pending;
			pending = undefined;
			resolve(null);
		}
	};
	const onError = (error) => {
		failure = error;
		if (pending !== undefined) {
			const { reject } = pending;
			pending = undefined;
			reject(error);
		}
	};

	socket.on('data', onData);
	socket.on('end', onEnd);
	socket.on('close', onEnd);
	socket.on('error', onError);

	return {
		read(target) {
			if (buffered.length > 0) {
				const take = Math.min(target.length, buffered.length);
				target.set(buffered.subarray(0, take));
				buffered = buffered.subarray(take);
				return Promise.resolve(take);
			}
			if (failure !== undefined) return Promise.reject(failure);
			if (ended) return Promise.resolve(null);
			return new Promise((resolve, reject) => {
				pending = { target, resolve, reject };
			});
		},
		write(bytes) {
			return new Promise((resolve, reject) => {
				socket.write(bytes, (error) => (error ? reject(error) : resolve(bytes.length)));
			});
		},
		close() {
			socket.destroy();
		},
		detach() {
			socket.removeListener('data', onData);
			socket.removeListener('end', onEnd);
			socket.removeListener('close', onEnd);
			socket.removeListener('error', onError);
			return socket;
		},
	};
}

function denoConnect({ hostname, port }) {
	return new Promise((resolve, reject) => {
		const socket = netConnect({ host: hostname, port });
		const onError = (error) => {
			socket.destroy();
			reject(error);
		};
		socket.once('error', onError);
		socket.once('connect', () => {
			socket.removeListener('error', onError);
			socket.setNoDelay(true);
			resolve(wrapSocket(socket));
		});
	});
}

function denoStartTls(conn, { hostname }) {
	const raw = conn.detach();
	return new Promise((resolve, reject) => {
		const options = { socket: raw };
		if (!isIP(hostname)) options.servername = hostname;
		const secure = tlsConnect(options);
		const onError = (error) => {
			secure.removeListener('secureConnect', onConnect);
			reject(error);
		};
		const onConnect = () => {
			secure.removeListener('error', onError);
			secure.setNoDelay(true);
			resolve(wrapSocket(secure));
		};
		secure.once('error', onError);
		secure.once('secureConnect', onConnect);
	});
}

const WS_OPEN = 1;
const WS_CLOSED = 3;

class DenoSocket {
	readyState = 0;
	binaryType = 'arraybuffer';
	#listeners = new Map();
	#ws;

	addEventListener(type, listener) {
		if (typeof listener !== 'function') return;
		let listeners = this.#listeners.get(type);
		if (listeners === undefined) this.#listeners.set(type, (listeners = new Set()));
		listeners.add(listener);
	}

	removeEventListener(type, listener) {
		this.#listeners.get(type)?.delete(listener);
	}

	#emit(type, event) {
		for (const listener of [...(this.#listeners.get(type) ?? [])]) {
			try {
				listener(event);
			} catch (error) {
				console.error('derp: websocket listener failed', error);
			}
		}
	}

	attach(ws) {
		this.#ws = ws;
		ws.on('message', (data, isBinary) => {
			if (!isBinary) {
				this.#emit('message', { data: typeof data === 'string' ? data : data.toString('utf8') });
				return;
			}
			const buffer = Array.isArray(data) ? Buffer.concat(data) : data;
			const dataView = buffer.buffer.slice(buffer.byteOffset, buffer.byteOffset + buffer.byteLength);
			this.#emit('message', { data: dataView });
		});
		ws.on('close', (code, reason) => {
			this.readyState = WS_CLOSED;
			this.#emit('close', { code, reason: reason?.toString() ?? '' });
		});
		ws.on('error', (error) => this.#emit('error', { error }));
		this.readyState = ws.readyState;
		if (ws.readyState === WS_OPEN) this.#emit('open', {});
	}

	send(data) {
		if (this.#ws === undefined || this.#ws.readyState !== WS_OPEN) return;
		this.#ws.send(data);
	}

	close(code, reason) {
		try {
			this.#ws?.close(code, reason);
		} catch {
			// already closing
		}
	}
}

function makeRequest(req) {
	const headers = new Headers();
	for (const [name, value] of Object.entries(req.headers)) {
		if (value === undefined) continue;
		if (Array.isArray(value)) for (const item of value) headers.append(name, item);
		else headers.set(name, value);
	}
	return {
		url: `http://${req.headers.host ?? 'localhost'}${req.url ?? '/'}`,
		method: req.method ?? 'GET',
		headers,
	};
}

const upgrades = new WeakMap();
const wss = new WebSocketServer({
	noServer: true,
	handleProtocols: (protocols) => (protocols.has('derp') ? 'derp' : false),
});

function upgradeWebSocket(request) {
	const context = upgrades.get(request);
	if (context === undefined) throw new Error('upgradeWebSocket called outside an upgrade request');
	return {
		socket: context.client,
		response: { status: 101, headers: new Headers(), body: null },
	};
}

globalThis.Deno = {
	env: { get: (name) => process.env[name] },
	connect: denoConnect,
	startTls: denoStartTls,
	upgradeWebSocket,
};

const handler = (await import('./index.ts')).default;

const server = createServer(async (req, res) => {
	try {
		const response = await handler.fetch(makeRequest(req));
		const headers = {};
		for (const [name, value] of response.headers) headers[name] = value;
		res.writeHead(response.status, headers);
		if (req.method === 'HEAD' || response.body === null) return res.end();
		res.end(Buffer.from(await response.arrayBuffer()));
	} catch (error) {
		console.error('derp: request failed', error);
		res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' });
		res.end('internal error\n');
	}
});

server.on('upgrade', (req, socket, head) => {
	const request = makeRequest(req);
	const client = new DenoSocket();
	upgrades.set(request, { client });

	try {
		const response = handler.fetch(request);
		if (response.status !== 101) {
			upgrades.delete(request);
			socket.destroy();
			return;
		}
	} catch (error) {
		upgrades.delete(request);
		socket.destroy();
		console.error('derp: upgrade failed', error);
		return;
	}

	setImmediate(() => {
		upgrades.delete(request);
		try {
			wss.handleUpgrade(req, socket, head, (ws) => client.attach(ws));
		} catch (error) {
			console.error('derp: websocket handshake failed', error);
			socket.destroy();
		}
	});
});

const port = Number(process.env.PORT ?? 9000);
server.listen(port, '0.0.0.0', () => console.log(`derp: listening on ${port}`));
