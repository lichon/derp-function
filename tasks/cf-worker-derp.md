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
  `<host>` (resolved from the request hostname; no STUN, `STUNPort: -1`, `Endpoint: /derp`) plus two STUN-only
  nodes `stun.nextcloud.com:443` and `stun.cloudflare.com:3478`, `OmitDefaultRegions: true`. Websocket upgrades are handled on
  `/derp` and `/api/test/derp`.
- `/derpmap.json?s=<name>` resolves a secret DERP URL (host + port + endpoint path) and rewrites the
  non-STUN DERP nodes in the map. Multi secret/value config via `DERP_SECRETS`
  (`s=<name> v=<url>` or `<name>=<url>` entries, newline/comma/space separated, or a JSON object)
  and `DERP_SECRET_<NAME>` env bindings; response is `no-store`, unknown secret is 404.
- Custom domain `<host>` configured in `wrangler.toml`; deployed with `wrangler deploy`
  (version `<version-id>`).
- Project migrated to the global `cf` CLI (`cf migrate`): `cloudflare.config.ts` holds the Worker
  config (`RELAY` Durable Object binding via `exports.DerpRelay`), `package.json` deploy script is
  `cf deploy`. Deployed with `cf deploy` (version `<version-id>`); live
  `https://<host>/derpmap.json` now serves region 900 only (`/derp` + Nextcloud
  STUN:443 + Cloudflare STUN:3478). `wrangler dev` is still used by the local e2e script.
- Live checks: `https://<host>/derpmap.json` returns the map, plain GET returns the DERP
  banner, websocket upgrade returns 101 with `Sec-WebSocket-Protocol: derp` and a valid
  FrameServerKey (magic `DERP🔑` + 32-byte key).
