# Orderi Meta Muse Connector API

Status: implementation branch only. Do not configure production Muse access until the migration is applied, the approval inbox is integrated into the Orderi app, and the Bridge send adapter is completed and tested.

## Security boundary

- Muse receives a dedicated, revocable connector token. It never receives an Orderi login token, Bridge token, Supabase key, or WhatsApp credentials.
- Connector tokens are stored as SHA-256 hashes and are bound to the captain that created them.
- All order queries include the authenticated captain ID; caller-supplied captain IDs are ignored.
- The token has a 90-day expiry and fixed least-privilege scopes.
- Reply text is rendered server-side only from that captain's saved `captain_settings.settings` templates. The API does not accept arbitrary message text.
- Approval requests bind an immutable payload and SHA-256 hash, expire after five minutes, and can be confirmed only with the captain's Orderi session.
- Muse cannot approve its own requests.

## Endpoints implemented on this branch

| Endpoint | Authentication | Purpose |
|---|---|---|
| POST /api/muse/v1/connect | Orderi session | Create a connector token; returned once |
| POST /api/muse/v1/connect/revoke | Orderi session | Revoke all active Muse tokens for the captain |
| GET /api/muse/v1/health | Muse token | Validate connector |
| GET /api/muse/v1/orders | Muse token | List only this captain's orders |
| GET /api/muse/v1/orders/:id | Muse token | Read one order owned by this captain |
| GET /api/muse/v1/filter-settings | Muse token | Read only reply-template and outreach policy fields |
| GET /api/muse/v1/messages | Muse token | Deliberately returns BRIDGE_MESSAGE_ADAPTER_REQUIRED until a safe Bridge adapter exists |
| POST /api/muse/v1/approvals | Muse token | Create a pending request; no side effect |
| POST /api/muse/v1/approvals/:id/confirm | Orderi session | Record the human approval; does not execute the action |

## Not enabled yet

1. Orderi mobile/web approval inbox UI and token management screen.
2. Secure, account-scoped Bridge message retrieval adapter.
3. One-time execution worker that rechecks approval hash, expiry, account/license, and idempotency before changing an order or sending the exact approved reply through Bridge.
4. End-to-end tests against a staging Supabase project and Bridge instance.
5. Meta Muse Custom Connector configuration. The exact flow must be confirmed in the user's Muse account; do not assume an arbitrary MCP URL is supported.

The current implementation intentionally has no send or order-mutation execution route. An approved record is not an instruction to send automatically. This prevents accidental side effects while the app approval UI and Bridge adapter are unfinished.

## Database

Apply `migrations/20261211_meta_muse_connector.sql` to the Orderi Supabase project before testing token issuance. No production database changes are made by this repository commit.
