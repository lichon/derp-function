// A DERP relay. A DERP client reaches it with a plain websocket GET offering the `derp`
// subprotocol; see https://pkg.go.dev/tailscale.com/derp for the protocol.
//
// `/ts2021` is not served here: it is the control-plane protocol (a POST that hijacks the TCP
// connection, then Noise IK and h2c), which a Worker cannot do.

import { boxOpen, boxSeal, type BoxKeyPair } from './box';
import { concat, toHex } from './bytes';

// --- DERP framing: a one byte type, a big-endian uint32 payload length, then the payload ---

const MAGIC = new Uint8Array([0x44, 0x45, 0x52, 0x50, 0xf0, 0x9f, 0x94, 0x91]); // "DERP🔑"
const DISCO_MAGIC = new Uint8Array([0x54, 0x53, 0xf0, 0x9f, 0x92, 0xac]); // "TS💬"

export const KEY_LEN = 32;
const NONCE_LEN = 24;
const MAX_PACKET_SIZE = 64 << 10;
// the largest frame a client may send: a send-packet header plus a full packet
const MAX_FRAME_LEN = KEY_LEN + MAX_PACKET_SIZE + 1024;

const FrameServerKey = 0x01;
const FrameClientInfo = 0x02;
const FrameServerInfo = 0x03;
const FrameSendPacket = 0x04;
const FrameRecvPacket = 0x05;
const FrameKeepAlive = 0x06;
const FrameNotePreferred = 0x07;
const FramePeerGone = 0x08;
const FrameWatchConns = 0x10;
const FrameForwardPacket = 0x0a;
const FrameClosePeer = 0x11;
const FramePing = 0x12;
const FramePong = 0x13;

const PeerGoneNotHere = 0x01;

const PROTOCOL_VERSION = 2;
// how often a client is told the connection is still there; DERP clients time out after 2x KeepAlive
const DEFAULT_KEEPALIVE_MS = 30_000;
// derpserver sends at most this many peer-gone frames per second
const PEER_GONE_BUDGET = 3;

type Frame = { type: number; payload: Uint8Array };

function encodeFrame(type: number, payload: Uint8Array = new Uint8Array(0)): Uint8Array {
	const frame = new Uint8Array(5 + payload.length);
	frame[0] = type;
	new DataView(frame.buffer).setUint32(1, payload.length);
	frame.set(payload, 5);
	return frame;
}

function looksLikeDisco(packet: Uint8Array): boolean {
	if (packet.length < DISCO_MAGIC.length + KEY_LEN + NONCE_LEN) return false;
	return DISCO_MAGIC.every((byte, i) => packet[i] === byte);
}

/** Reassembles frames from websocket messages, which are arbitrary byte chunks. */
class FrameReader {
	private buffer = new Uint8Array(0);

	push(chunk: Uint8Array): void {
		const merged = new Uint8Array(this.buffer.length + chunk.length);
		merged.set(this.buffer);
		merged.set(chunk, this.buffer.length);
		this.buffer = merged;
	}

	next(): Frame | undefined {
		if (this.buffer.length < 5) return undefined;
		const length = new DataView(this.buffer.buffer, this.buffer.byteOffset).getUint32(1);
		if (length > MAX_FRAME_LEN) throw new Error(`frame too long: ${length}`);
		if (this.buffer.length < 5 + length) return undefined;
		const frame = { type: this.buffer[0], payload: this.buffer.slice(5, 5 + length) };
		this.buffer = this.buffer.subarray(5 + length);
		return frame;
	}
}

export type RelayOptions = {
	serverKeys: BoxKeyPair;
	keepaliveMs?: number;
	isolate?: string;
	/** Every client this relay holds, keyed by the hex of its node public key. */
	peers: Map<string, RelayConnection>;
};

export class RelayConnection {
	private readonly socket: WebSocket;
	private readonly serverKeys: BoxKeyPair;
	private readonly keepaliveMs: number;
	private readonly isolate: string;
	private readonly peers: Map<string, RelayConnection>;
	private readonly reader = new FrameReader();
	private nodeKey: Uint8Array | undefined;
	private keepalive: ReturnType<typeof setInterval> | undefined;
	private peerGoneBudget = PEER_GONE_BUDGET;
	private peerGoneRefilledAt = Date.now();

	constructor(socket: WebSocket, options: RelayOptions) {
		this.socket = socket;
		this.serverKeys = options.serverKeys;
		this.keepaliveMs = options.keepaliveMs ?? DEFAULT_KEEPALIVE_MS;
		this.isolate = options.isolate ?? 'cloudflare';
		this.peers = options.peers;
	}

	start(): void {
		// Workers defaults to text or blob depending on the runtime, the DERP protocol needs raw bytes
		this.socket.binaryType = 'arraybuffer';
		this.socket.addEventListener('message', (event) => this.onMessage(event.data));
		this.socket.addEventListener('close', () => this.dispose());
		this.socket.addEventListener('error', () => this.dispose());
		// a Durable Object accepts the websocket server-side, so it may already be open here
		if (this.socket.readyState === WebSocket.OPEN) this.sendServerKey();
		else this.socket.addEventListener('open', () => this.sendServerKey());
	}

	private sendServerKey(): void {
		this.send(FrameServerKey, concat(MAGIC, this.serverKeys.publicKey));
	}

	private onMessage(data: unknown): void {
		if (!(data instanceof ArrayBuffer)) {
			this.fail('binary messages only');
			return;
		}
		this.reader.push(new Uint8Array(data));
		try {
			for (let frame = this.reader.next(); frame !== undefined; frame = this.reader.next()) this.handleFrame(frame);
		} catch (error) {
			this.fail((error as Error).message);
		}
	}

	private handleFrame(frame: Frame): void {
		if (this.nodeKey === undefined) {
			if (frame.type !== FrameClientInfo) throw new Error(`expected FrameClientInfo, got 0x${frame.type.toString(16)}`);
			this.handleClientInfo(frame.payload);
			return;
		}

		switch (frame.type) {
			case FrameSendPacket:
				return this.handleSendPacket(frame.payload);
			case FrameNotePreferred:
				return; // only used for stats
			case FramePong:
				return;
			case FramePing:
				if (frame.payload.length < 8) throw new Error('short ping');
				// the server echoes the first 8 bytes, extra room is reserved for future use
				return void this.send(FramePong, frame.payload.subarray(0, 8));
			case FrameWatchConns:
			case FrameForwardPacket:
			case FrameClosePeer:
				throw new Error('mesh frames need a mesh key');
			default:
				return; // FrameHealth and FrameRestarting are server to client only
		}
	}

	private handleClientInfo(payload: Uint8Array): void {
		if (payload.length < KEY_LEN + NONCE_LEN + 16) throw new Error('short client info');
		const clientKey = payload.slice(0, KEY_LEN);
		const sealed = payload.subarray(KEY_LEN);
		const opened = boxOpen(sealed.subarray(NONCE_LEN), sealed.subarray(0, NONCE_LEN), clientKey, this.serverKeys);
		if (opened === null) throw new Error('cannot open client info');

		const info = JSON.parse(new TextDecoder().decode(opened)) as { meshKey?: string };
		if (info.meshKey) throw new Error('mesh keys are not supported');

		this.nodeKey = clientKey;
		// a reconnect can arrive before the old socket is reaped; the newest connection wins
		this.peers.set(toHex(clientKey), this);

		const nonce = crypto.getRandomValues(new Uint8Array(NONCE_LEN));
		const serverInfo = new TextEncoder().encode(JSON.stringify({ version: PROTOCOL_VERSION, isolate: this.isolate }));
		this.send(FrameServerInfo, concat(nonce, boxSeal(serverInfo, nonce, clientKey, this.serverKeys)));

		this.keepalive = setInterval(() => this.send(FrameKeepAlive), this.keepaliveMs);
	}

	private handleSendPacket(payload: Uint8Array): void {
		if (payload.length < KEY_LEN) throw new Error('short send packet');
		const destination = payload.subarray(0, KEY_LEN);
		const packet = payload.subarray(KEY_LEN);
		if (packet.length > MAX_PACKET_SIZE) throw new Error('packet too large');

		if (this.peers.get(toHex(destination))?.deliver(concat(this.nodeKey!, packet))) return;

		this.peerGone(destination, packet);
	}

	private peerGone(destination: Uint8Array, packet: Uint8Array): void {
		// derpserver only answers call-me-maybe packets, and rate limits the answer
		if (!looksLikeDisco(packet) || !this.allowPeerGone()) return;
		this.send(FramePeerGone, concat(destination, new Uint8Array([PeerGoneNotHere])));
	}

	/** Delivers a FrameRecvPacket payload (sender key + packet) to this peer. */
	deliver(payload: Uint8Array): boolean {
		return this.send(FrameRecvPacket, payload);
	}

	private send(type: number, payload?: Uint8Array): boolean {
		if (this.socket.readyState !== WebSocket.OPEN) return false;
		this.socket.send(encodeFrame(type, payload));
		return true;
	}

	private allowPeerGone(): boolean {
		const now = Date.now();
		if (now - this.peerGoneRefilledAt >= 1000) {
			this.peerGoneBudget = PEER_GONE_BUDGET;
			this.peerGoneRefilledAt = now;
		}
		if (this.peerGoneBudget <= 0) return false;
		this.peerGoneBudget--;
		return true;
	}

	private fail(reason: string): void {
		console.warn(`derp: closing connection: ${reason}`);
		this.dispose();
		try {
			this.socket.close(1002, reason.slice(0, 100));
		} catch {
			// already closing
		}
	}

	private dispose(): void {
		if (this.keepalive !== undefined) clearInterval(this.keepalive);
		this.keepalive = undefined;
		if (this.nodeKey === undefined) return;
		const key = toHex(this.nodeKey);
		if (this.peers.get(key) === this) this.peers.delete(key);
		this.nodeKey = undefined;
	}
}
