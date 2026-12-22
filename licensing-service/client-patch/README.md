# Client fix: drop cached licenses that Keygen reports as suspended / expired / revoked

Applies to /workspace/mercy_deepscan_resolve/mercy_verify/licensing.py.

- When an online validation (activation or re-check) returns SUSPENDED, EXPIRED, REVOKED or BANNED,
  the locally cached license.json for that key is deleted.
- A cached online license is re-validated with Keygen at most once every 6 hours
  (MERCY_VERIFY_LICENSE_RECHECK_SECONDS overrides). If Keygen says suspended/expired/revoked, the cache
  is cleared and the app reports the license inactive. If the license server cannot be reached,
  the existing 7-day offline grace window is kept unchanged.

The compiled v1.0.0 Linux binary was built before this change, so it still relies on re-activation
being refused and on the 7-day grace window. Rebuild the binaries to include this fix.

Apply: cd /workspace/mercy_deepscan_resolve && patch -p0 < .../client-patch/licensing-suspension-recheck.patch
