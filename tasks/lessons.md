# Lessons

- Put CloudBase deployment artifacts in `cloudbase/` (not inside `supabase/functions/`), per the
  user's directory convention.
- This CloudBase environment is Functions V2 (CBF): HTTP functions support WebSocket without
  `ProtocolType`; `ProtocolType` reads back empty, max timeout is 900 s, memory must be 1024+,
  and `scf_bootstrap` must call `node` from PATH instead of `/var/lang/node24/bin/node`.
- CloudBase HTTP gateway strips the route prefix by default; enable path transmission on the route
  when the backend matches subpaths (e.g. `/derp/probe`).
- Never commit Supabase project refs/IDs to git (or docs/task files); refer to the project by name
  and use `<project-ref>` placeholders.
