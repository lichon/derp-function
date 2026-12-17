# cf-worker DERP endpoint

Port the Supabase DERP relay to a Cloudflare Worker in `cf-worker/`.

- [x] Worker entry serves the DERP websocket upgrade (subprotocol `derp`) and forwards it to a Durable Object
- [x] Durable Object holds the peer table, peer table replaces the pg_notify bus
- [x] Persist server private key in DO storage (or `DERP_PRIVATE_KEY` secret)
- [x] Reuse the NaCl box / DERP framing implementation
- [x] Typecheck and e2e check against `wrangler dev`

## Review

- `cf-worker/src/index.ts`: Worker fetch entry + `DerpRelay` Durable Object; all connections routed
  to one object (`idFromName('derp')`), so peers share one relay table without a cross-isolate bus.
  Server key comes from `DERP_PRIVATE_KEY` or is generated once into DO storage.
- `cf-worker/src/derp.ts`: DERP frame handling and `RelayConnection`, peers map injected by the DO.
- `cf-worker/src/box.ts`, `cf-worker/src/bytes.ts`: NaCl box and byte helpers ported from the
  Supabase function unchanged.
- Verified: `npm run typecheck` in `cf-worker`, `node scripts/e2e/cf-worker-derp.mjs` (plain GET,
  subprotocol echo, sealed handshake, stable server key, relayed packet, 1002 on violation) in ~2s.

## DERP map and deploy

- Added `cf-worker/derpmap.json` served at `/derpmap.json`: region 900 = worker DERP at
  `<host>` (resolved from the request hostname; no STUN, `STUNPort: -1`, `Endpoint: /api/test/derp`) plus STUN-only
  `stun.cloudflare.com:3478`, region 901 = same worker DERP plus STUN-only
  `stun.chat.bilibili.com:3478`, `OmitDefaultRegions: true`. Websocket upgrades are handled on
  `/derp` and `/api/test/derp`.
- `/derpmap.json?s=<name>` resolves a secret DERP URL (host + port + endpoint path) and rewrites the
  non-STUN DERP nodes in the map. Multi secret/value config via `DERP_SECRETS`
  (`s=<name> v=<url>` or `<name>=<url>` entries, newline/comma/space separated, or a JSON object)
  and `DERP_SECRET_<NAME>` env bindings; response is `no-store`, unknown secret is 404.
- Custom domain `<host>` configured in `wrangler.toml`; deployed with `wrangler deploy`
  (version `<version-id>`).
- Live checks: `https://<host>/derpmap.json` returns the map, plain GET returns the DERP
  banner, websocket upgrade returns 101 with `Sec-WebSocket-Protocol: derp` and a valid
  FrameServerKey (magic `DERP🔑` + 32-byte key).
