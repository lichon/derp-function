# TCB DERP HTTP WebSocket function

Deploy the Supabase `derp` edge function to CloudBase as an HTTP function with `--ws`.

- [x] Copy the Supabase function into `cloudbase/derp/` without touching the Supabase source
- [x] Add a Node HTTP/WebSocket adapter for the Deno APIs used by `index.ts` (`Deno.env`, `Deno.connect`, `Deno.startTls`, `Deno.upgradeWebSocket`)
- [x] Add `scf_bootstrap`, `package.json` with `ws`, and `cloudbase/cloudbaserc.json`
- [x] Local e2e check against the Node server (banner, probes, handshake, relay, violation close)
- [x] Deploy with `tcb fn deploy derp --httpFn --ws` and verify the live endpoint

## Review

- `cloudbase/derp/index.ts`: copy of `supabase/functions/derp/index.ts`; only change is turning the
  `PgLink` parameter-property constructor into explicit fields so Node 24 type stripping accepts it.
- `cloudbase/derp/server.mjs`: runs the function under Node 24 on port 9000. Implements `Deno.env`,
  `Deno.connect` / `Deno.startTls` (over `node:net` / `node:tls`) and `Deno.upgradeWebSocket`
  (over `ws`), then serves `handler.fetch` over `node:http`.
- `cloudbase/derp/scf_bootstrap`: `exec node server.mjs` (CloudBase V2 runtime exposes `node`, not
  `/var/lang/node24/bin/node`).
- `cloudbase/cloudbaserc.json`: HTTP function `derp`, `Nodejs24.11`, timeout 900 s, memory
  1024 MB, `public: true`, `gatewayPath: /derp`. The envId is intentionally not committed; pass
  `-e <envId>` or set a default env with `tcb env use <envId>`.
- The environment is CloudBase Functions V2 (CBF): WebSocket works automatically for HTTP functions,
  so `ProtocolType` stays empty in function detail even with `--ws`. Timeout max is 900 s.
- Gateway route `/derp` needed path transmission enabled so `/derp/probe` reaches the function intact:
  `MSYS_NO_PATHCONV=1 tcb gateway route update --path /derp --path-transmission -e <env> --yes`.
  Subsequent `tcb fn deploy` runs keep that flag.
- Deployed with:
  `tcb fn deploy derp --httpFn --ws --force --yes -e <envId> --cwd cloudbase`
- Live URL: the environment default domain at `/derp`.
- Verified: `node scripts/e2e/tcb-derp-local.mjs` (~1s), plus live HTTP banner/probe/405 and a live
  two-connection DERP handshake + relay + 1002 close over the deployed `/derp` websocket.
