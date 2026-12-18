# Deploy Supabase derp function to <project>

Point the Supabase deployment at the `<project>` project (ap-southeast-2) instead of the Volcengine
workspace.

- [x] Link `supabase/` to the `<project>` project
- [x] Deploy `derp` with `--no-verify-jwt`
- [x] Verify live HTTP banner, probe, and websocket FrameServerKey

## Review

- `supabase link` writes `supabase/.temp/linked-project.json` (ignored by git).
- Deployed with:
  `supabase functions deploy derp --remote=<project-ref> --no-verify-jwt --use-api --yes`
- Live base: `https://<project-ref>.supabase.co/functions/v1/derp`
  - GET returns the DERP banner (200), `/probe` returns 200, POST `/probe` returns 405.
  - WebSocket upgrade with subprotocol `derp` is echoed and returns a 45-byte FrameServerKey
    (type 1, magic `DERP`).
- Raised the bus idle stop from 15s to 60s so LISTEN survives the isolate's warm reuse window and
  outlives `OWNER_TTL_MS`; probe/transient peer disconnects no longer churn the postgres session.
