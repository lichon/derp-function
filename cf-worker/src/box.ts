// --- NaCl box (X25519 + XSalsa20-Poly1305), which is what the DERP handshake frames are sealed with ---
//
// Workers have no XSalsa20-Poly1305 in WebCrypto, so both halves live here. Only the handshake uses
// this, never a packet. The arithmetic is BigInt and therefore not constant time; the server key is
// generated per relay and the handshake happens once per connection, so that is a deliberate trade.

const P = (1n << 255n) - 19n;
const A24 = 121665n;
const SIGMA = new Uint8Array([0x65, 0x78, 0x70, 0x61, 0x6e, 0x64, 0x20, 0x33, 0x32, 0x2d, 0x62, 0x79, 0x74, 0x65, 0x20, 0x6b]);
const ZERO16 = new Uint8Array(16);
const BASE_POINT = new Uint8Array(32);
BASE_POINT[0] = 9;

export type BoxKeyPair = { publicKey: Uint8Array; privateKey: Uint8Array };

function decode(bytes: Uint8Array): bigint {
	let value = 0n;
	for (let i = bytes.length - 1; i >= 0; i--) value = (value << 8n) | BigInt(bytes[i]);
	return value;
}

function encode(value: bigint, length: number): Uint8Array {
	const out = new Uint8Array(length);
	for (let i = 0; i < length; i++) {
		out[i] = Number(value & 0xffn);
		value >>= 8n;
	}
	return out;
}

function modPow(base: bigint, exponent: bigint): bigint {
	let result = 1n;
	base %= P;
	while (exponent > 0n) {
		if (exponent & 1n) result = (result * base) % P;
		base = (base * base) % P;
		exponent >>= 1n;
	}
	return result;
}

/** X25519 scalar multiplication (RFC 7748). */
function scalarmult(scalar: Uint8Array, point: Uint8Array): Uint8Array {
	const k = scalar.slice(0, 32);
	k[0] &= 248;
	k[31] &= 127;
	k[31] |= 64;
	const n = decode(k);
	const x1 = decode(point) & ((1n << 255n) - 1n);

	let x2 = 1n;
	let z2 = 0n;
	let x3 = x1;
	let z3 = 1n;
	let swap = 0n;
	for (let t = 254; t >= 0; t--) {
		const bit = (n >> BigInt(t)) & 1n;
		swap ^= bit;
		if (swap === 1n) {
			[x2, x3] = [x3, x2];
			[z2, z3] = [z3, z2];
		}
		swap = bit;

		const a = (x2 + z2) % P;
		const b = (x2 - z2 + P) % P;
		const aa = (a * a) % P;
		const bb = (b * b) % P;
		const e = (aa - bb + P) % P;
		const c = (x3 + z3) % P;
		const d = (x3 - z3 + P) % P;
		const da = (d * a) % P;
		const cb = (c * b) % P;

		const sum = (da + cb) % P;
		x3 = (sum * sum) % P;
		const diff = (da - cb + P) % P;
		z3 = (((x1 * diff) % P) * diff) % P;
		x2 = (aa * bb) % P;
		z2 = (e * ((aa + A24 * e) % P)) % P;
	}
	if (swap === 1n) {
		[x2, x3] = [x3, x2];
		[z2, z3] = [z3, z2];
	}
	return encode((x2 * modPow(z2, P - 2n)) % P, 32);
}

function rotl(value: number, bits: number): number {
	return ((value << bits) | (value >>> (32 - bits))) >>> 0;
}

function quarterRound(x: Uint32Array, a: number, b: number, c: number, d: number): void {
	x[b] ^= rotl((x[a] + x[d]) >>> 0, 7);
	x[c] ^= rotl((x[b] + x[a]) >>> 0, 9);
	x[d] ^= rotl((x[c] + x[b]) >>> 0, 13);
	x[a] ^= rotl((x[d] + x[c]) >>> 0, 18);
}

function salsaState(key: Uint8Array, input: Uint8Array): Uint32Array {
	const x = new Uint32Array(16);
	const view = new DataView(input.buffer, input.byteOffset, input.byteLength);
	const keyView = new DataView(key.buffer, key.byteOffset, key.byteLength);
	const sigma = new DataView(SIGMA.buffer);
	x[0] = sigma.getUint32(0, true);
	x[5] = sigma.getUint32(4, true);
	x[10] = sigma.getUint32(8, true);
	x[15] = sigma.getUint32(12, true);
	for (let i = 0; i < 4; i++) {
		x[1 + i] = keyView.getUint32(4 * i, true);
		x[6 + i] = view.getUint32(4 * i, true);
		x[11 + i] = keyView.getUint32(16 + 4 * i, true);
	}
	return x;
}

function rounds(x: Uint32Array): void {
	for (let i = 0; i < 10; i++) {
		// column rounds, then row rounds
		quarterRound(x, 0, 4, 8, 12);
		quarterRound(x, 5, 9, 13, 1);
		quarterRound(x, 10, 14, 2, 6);
		quarterRound(x, 15, 3, 7, 11);
		quarterRound(x, 0, 1, 2, 3);
		quarterRound(x, 5, 6, 7, 4);
		quarterRound(x, 10, 11, 8, 9);
		quarterRound(x, 15, 12, 13, 14);
	}
}

/** HSalsa20: the 32 byte subkey that turns Salsa20 into XSalsa20 and NaCl's box precomputation. */
function hsalsa20(key: Uint8Array, nonce: Uint8Array): Uint8Array {
	const x = salsaState(key, nonce);
	rounds(x);
	const out = new Uint8Array(32);
	const view = new DataView(out.buffer);
	[0, 5, 10, 15, 6, 7, 8, 9].forEach((word, i) => view.setUint32(4 * i, x[word], true));
	return out;
}

/** One 64 byte Salsa20 block for a 16 byte nonce-and-counter input. */
function salsaBlock(key: Uint8Array, input: Uint8Array): Uint8Array {
	const initial = salsaState(key, input);
	const x = initial.slice();
	rounds(x);
	const out = new Uint8Array(64);
	const view = new DataView(out.buffer);
	for (let i = 0; i < 16; i++) view.setUint32(4 * i, (x[i] + initial[i]) >>> 0, true);
	return out;
}

function salsaStream(key: Uint8Array, nonce: Uint8Array, length: number): Uint8Array {
	const input = new Uint8Array(16);
	input.set(nonce);
	const out = new Uint8Array(length);
	for (let offset = 0; offset < length; offset += 64) {
		const block = salsaBlock(key, input);
		out.set(block.subarray(0, Math.min(64, length - offset)), offset);
		for (let i = 8; i < 16; i++) {
			input[i] = (input[i] + 1) & 0xff;
			if (input[i] !== 0) break;
		}
	}
	return out;
}

/** XSalsa20 keystream: HSalsa20 of the first 16 nonce bytes keys a Salsa20 stream. */
function xsalsaStream(key: Uint8Array, nonce: Uint8Array, length: number): Uint8Array {
	return salsaStream(hsalsa20(key, nonce.subarray(0, 16)), nonce.subarray(16, 24), length);
}

const POLY_MODULUS = (1n << 130n) - 5n;

function poly1305(oneTimeKey: Uint8Array, message: Uint8Array): Uint8Array {
	const r = oneTimeKey.slice(0, 16);
	r[3] &= 15;
	r[7] &= 15;
	r[11] &= 15;
	r[15] &= 15;
	r[4] &= 252;
	r[8] &= 252;
	r[12] &= 252;
	const multiplier = decode(r);
	const pad = decode(oneTimeKey.subarray(16, 32));

	let accumulator = 0n;
	for (let offset = 0; offset < message.length; offset += 16) {
		const block = message.subarray(offset, Math.min(offset + 16, message.length));
		const padded = new Uint8Array(block.length + 1);
		padded.set(block);
		padded[block.length] = 1;
		accumulator = (((accumulator + decode(padded)) % POLY_MODULUS) * multiplier) % POLY_MODULUS;
	}
	return encode((accumulator + pad) % (1n << 128n), 16);
}

function equalConstantTime(a: Uint8Array, b: Uint8Array): boolean {
	if (a.length !== b.length) return false;
	let diff = 0;
	for (let i = 0; i < a.length; i++) diff |= a[i] ^ b[i];
	return diff === 0;
}

/** NaCl secretbox: Poly1305 tag followed by the XSalsa20 ciphertext. */
function secretboxSeal(message: Uint8Array, nonce: Uint8Array, key: Uint8Array): Uint8Array {
	const stream = xsalsaStream(key, nonce, 32 + message.length);
	const out = new Uint8Array(16 + message.length);
	for (let i = 0; i < message.length; i++) out[16 + i] = message[i] ^ stream[32 + i];
	out.set(poly1305(stream.subarray(0, 32), out.subarray(16)), 0);
	return out;
}

function secretboxOpen(box: Uint8Array, nonce: Uint8Array, key: Uint8Array): Uint8Array | null {
	if (box.length < 16) return null;
	const stream = xsalsaStream(key, nonce, 32 + box.length - 16);
	if (!equalConstantTime(poly1305(stream.subarray(0, 32), box.subarray(16)), box.subarray(0, 16))) return null;
	const out = new Uint8Array(box.length - 16);
	for (let i = 0; i < out.length; i++) out[i] = box[16 + i] ^ stream[32 + i];
	return out;
}

function beforenm(privateKey: Uint8Array, peerPublicKey: Uint8Array): Uint8Array {
	return hsalsa20(scalarmult(privateKey, peerPublicKey), ZERO16);
}

export function generateKeyPair(privateKey?: Uint8Array): BoxKeyPair {
	const secret = privateKey ?? crypto.getRandomValues(new Uint8Array(32));
	return { privateKey: secret, publicKey: scalarmult(secret, BASE_POINT) };
}

export function boxSeal(message: Uint8Array, nonce: Uint8Array, peerPublicKey: Uint8Array, keyPair: BoxKeyPair): Uint8Array {
	return secretboxSeal(message, nonce, beforenm(keyPair.privateKey, peerPublicKey));
}

export function boxOpen(box: Uint8Array, nonce: Uint8Array, peerPublicKey: Uint8Array, keyPair: BoxKeyPair): Uint8Array | null {
	return secretboxOpen(box, nonce, beforenm(keyPair.privateKey, peerPublicKey));
}
