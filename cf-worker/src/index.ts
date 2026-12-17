import { DurableObject } from 'cloudflare:workers';
import derpMap from '../derpmap.json';
import { generateKeyPair, type BoxKeyPair } from './box';
import { fromHex, toHex } from './bytes';
import { RelayConnection } from './derp';

export interface Env {
	RELAY: DurableObjectNamespace<DerpRelay>;
	/** 64 hex characters. Without it the Durable Object generates a key once and stores it. */
	DERP_PRIVATE_KEY?: string;
	DERP_KEEPALIVE_MS?: string;
	DERP_ISOLATE_ID?: string;
	/** Secret DERP URLs: `s=<name> v=<url>` entries (newline, comma or space separated) or a JSON object. */
	DERP_SECRETS?: string;
}

type DerpNode = {
	Name: string;
	RegionID: number;
	HostName: string;
	DERPPort?: number;
	STUNPort?: number;
	STUNOnly?: boolean;
	Endpoint?: string;
};

type DerpMap = {
	OmitDefaultRegions: boolean;
	Regions: Record<string, { RegionID: number; RegionCode: string; RegionName: string; Nodes: DerpNode[] }>;
};

const baseMap = derpMap as DerpMap;
const RESERVED_ENV = new Set(['RELAY', 'DERP_PRIVATE_KEY', 'DERP_KEEPALIVE_MS', 'DERP_ISOLATE_ID', 'DERP_SECRETS']);

const DERP_PROTOCOL = 'derp';

function isUpgrade(request: Request): boolean {
	return (request.headers.get('Upgrade') ?? '').toLowerCase() === 'websocket';
}

function plainText(): Response {
	return new Response('derp server - connect with a DERP client over a websocket\n', {
		headers: { 'Content-Type': 'text/plain; charset=utf-8' },
	});
}

function isProbePath(pathname: string): boolean {
	return pathname.endsWith('/derp/probe') || pathname.endsWith('/derp/latency-check');
}

function probeResponse(request: Request): Response {
	if (request.method !== 'GET' && request.method !== 'HEAD') {
		return new Response('bogus probe method\n', {
			status: 405,
			headers: { 'Content-Type': 'text/plain; charset=utf-8', 'X-Content-Type-Options': 'nosniff' },
		});
	}
	return new Response(null, { status: 200, headers: { 'Access-Control-Allow-Origin': '*' } });
}

function positiveEnv(value: string | undefined): number | undefined {
	const parsed = Number(value ?? '');
	return Number.isFinite(parsed) && parsed > 0 ? parsed : undefined;
}

const DERP_MAP_CORS = {
	'Access-Control-Allow-Origin': '*',
	'Access-Control-Allow-Headers': 'Tailcat-Mode, Content-Type',
	'Access-Control-Allow-Methods': 'GET, HEAD, OPTIONS',
};

type SecretEndpoint = { hostName: string; port: number; endpoint: string };

/** Accepts a raw URL or `v=<url>`, e.g. `v=https://sbp.com/functions/v1/derp`. */
function parseSecretUrl(value: string): SecretEndpoint | undefined {
	const trimmed = value.trim();
	const match = /(?:^|\s)v=(\S+)/.exec(trimmed);
	const raw = match === null ? trimmed : match[1];
	let url: URL;
	try {
		url = new URL(raw);
	} catch {
		return undefined;
	}
	if (!['https:', 'http:', 'wss:', 'ws:'].includes(url.protocol) || url.hostname.length === 0) return undefined;
	const secure = url.protocol === 'https:' || url.protocol === 'wss:';
	return {
		hostName: url.hostname,
		port: url.port === '' ? (secure ? 443 : 80) : Number(url.port),
		endpoint: url.pathname === '' ? '/' : url.pathname,
	};
}

/** Parses multi secret/value config: `s=a v=... s=b v=...`, `a=https://...`, or a JSON object `{"a":"..."}`. */
function parseSecretConfig(config: string): Map<string, string> {
	const entries = new Map<string, string>();
	const trimmed = config.trim();
	if (trimmed.startsWith('{')) {
		try {
			const parsed = JSON.parse(trimmed) as Record<string, unknown>;
			for (const [name, value] of Object.entries(parsed)) if (typeof value === 'string') entries.set(name, value);
			return entries;
		} catch {
			return entries;
		}
	}
	const remaining = trimmed.replace(/(?:^|[\s;,]+)s=([^\s;,]+)\s+v=([^\s;,]+)/g, (_match, name: string, value: string) => {
		entries.set(name, value);
		return ' ';
	});
	for (const match of remaining.matchAll(/(?:^|[\s;,]+)([A-Za-z0-9_-]+)=([^\s;,]+)/g)) {
		const [, name, value] = match;
		if (name === 's' || name === 'v') continue;
		if (parseSecretUrl(value) !== undefined) entries.set(name, value);
	}
	return entries;
}

function resolveSecret(env: Env, name: string): SecretEndpoint | undefined {
	const secrets = env as unknown as Record<string, unknown>;
	if (typeof env.DERP_SECRETS === 'string') {
		const value = parseSecretConfig(env.DERP_SECRETS).get(name);
		if (value !== undefined) {
			const endpoint = parseSecretUrl(value);
			if (endpoint !== undefined) return endpoint;
		}
	}
	const candidates = [`DERP_SECRET_${name.toUpperCase()}`, name, name.toUpperCase()];
	for (const key of candidates) {
		if (RESERVED_ENV.has(key)) continue;
		const value = secrets[key];
		if (typeof value === 'string') {
			const endpoint = parseSecretUrl(value);
			if (endpoint !== undefined) return endpoint;
		}
	}
	return undefined;
}

function resolveHost(map: DerpMap, hostName: string): DerpMap {
	const resolved = structuredClone(map);
	for (const region of Object.values(resolved.Regions)) {
		for (const node of region.Nodes) {
			if (node.HostName === '<host>') node.HostName = hostName;
		}
	}
	return resolved;
}

function derpMapResponse(url: URL, env: Env): Response {
	const secretName = url.searchParams.get('s');
	const map = resolveHost(baseMap, url.hostname);
	if (secretName === null) {
		return Response.json(map, {
			headers: { ...DERP_MAP_CORS, 'Cache-Control': 'public, max-age=300', Vary: 'Host' },
		});
	}
	if (!/^[A-Za-z0-9_-]+$/.test(secretName)) return new Response('invalid secret name\n', { status: 400 });
	const secret = resolveSecret(env, secretName);
	if (secret === undefined) return new Response('unknown secret\n', { status: 404 });

	for (const region of Object.values(map.Regions)) {
		for (const node of region.Nodes) {
			if (node.STUNOnly) continue;
			node.HostName = secret.hostName;
			node.DERPPort = secret.port;
			node.Endpoint = secret.endpoint;
		}
	}
	return Response.json(map, { headers: { ...DERP_MAP_CORS, 'Cache-Control': 'private, no-store' } });
}

export default {
	async fetch(request: Request, env: Env): Promise<Response> {
		const url = new URL(request.url);
		if (url.pathname === '/derpmap.json') {
			if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: DERP_MAP_CORS });
			return derpMapResponse(url, env);
		}
		if (isProbePath(url.pathname)) return probeResponse(request);
		if (!isUpgrade(request)) return plainText();
		// Every connection goes to one Durable Object, so the peer table is shared by all peers.
		return env.RELAY.get(env.RELAY.idFromName('derp')).fetch(request);
	},
} satisfies ExportedHandler<Env>;

export class DerpRelay extends DurableObject<Env> {
	private readonly peers = new Map<string, RelayConnection>();
	private serverKeysPromise: Promise<BoxKeyPair> | undefined;

	async fetch(request: Request): Promise<Response> {
		if (!isUpgrade(request)) return plainText();

		const serverKeys = await this.serverKeys();

		// DERP clients offer the `derp` subprotocol and expect it echoed back
		const offered = (request.headers.get('Sec-WebSocket-Protocol') ?? '')
			.split(',')
			.map((value) => value.trim().toLowerCase())
			.filter((value) => value.length > 0);
		const protocol = offered.includes(DERP_PROTOCOL) ? DERP_PROTOCOL : undefined;

		const pair = new WebSocketPair();
		const client = pair[0];
		const server = pair[1];
		server.accept();

		new RelayConnection(server, {
			serverKeys,
			keepaliveMs: positiveEnv(this.env.DERP_KEEPALIVE_MS),
			isolate: this.env.DERP_ISOLATE_ID ?? 'cloudflare',
			peers: this.peers,
		}).start();

		return new Response(null, {
			status: 101,
			webSocket: client,
			headers: protocol === undefined ? undefined : { 'Sec-WebSocket-Protocol': protocol },
		});
	}

	private serverKeys(): Promise<BoxKeyPair> {
		return (this.serverKeysPromise ??= this.loadServerKeys());
	}

	private async loadServerKeys(): Promise<BoxKeyPair> {
		const configured = this.env.DERP_PRIVATE_KEY?.trim();
		if (configured) {
			if (!/^[0-9a-f]{64}$/i.test(configured)) throw new Error('DERP_PRIVATE_KEY must be 64 hex characters');
			return generateKeyPair(fromHex(configured));
		}

		// keep one key across restarts, or reconnecting clients would see a new server key
		const stored = await this.ctx.storage.get<string>('server_private_key');
		if (stored !== undefined) return generateKeyPair(fromHex(stored));
		const pair = generateKeyPair();
		await this.ctx.storage.put('server_private_key', toHex(pair.privateKey));
		return pair;
	}
}
