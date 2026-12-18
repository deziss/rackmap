# 🔐 Encryption & Credential Vault

Threat model, telemetry claims and the offline activation path are in
[docs/SECURITY.md](./SECURITY.md).

RackMap uses a two-tier cryptographic architecture to protect infrastructure credentials.

## Tier 1 — application at-rest encryption

Set `APP_ENCRYPTION_KEY` (or `APP_ENCRYPTION_PASSPHRASE`) in `.env`. It encrypts sensitive database fields —
server passwords, tokens, secrets — with AES-256-GCM.

```bash
# Recommended: maximum entropy
APP_ENCRYPTION_KEY=$(openssl rand -base64 32)

# Or a human-readable passphrase (a 32-byte AES key is derived from it)
APP_ENCRYPTION_PASSPHRASE="YourSecurePassphraseHere123!"
```

## Tier 2 — credential vault (envelope encryption)

Envelope encryption (`v2.<iv>.<tag>.<cipher>`) using PBKDF2 (100,000 iterations, SHA-512) to derive a 256-bit
key-encryption key that wraps an ephemeral 256-bit data-encryption key. **The master passphrase is never stored in the
database** — only a random salt and a verifier. Key derivation happens on the server, so the passphrase travels over
the connection on unlock: terminate TLS in front of RackMap. Option A below deliberately writes it to `.env`.

Three ways to unlock it:

| Option | Where | Best for |
|--------|-------|----------|
| **A — automated unlock** | `VAULT_PASSPHRASE` in `.env` | Production. Unlocks at API startup, so discovery, metrics, scheduled runbooks, patch and drift scans, and access-grant revocation can decrypt credentials unattended |
| **B — global unlock via UI** | **Settings → Vault Security** | Admins unlocking for the whole instance. Optionally tick *Keep unlocked permanently* (saves the passphrase to `.env`) to survive restarts |
| **C — ephemeral session** | Header of any server detail page | Per-operator, time-boxed unlock (30 minutes) |

## Changing or recovering the master passphrase

There are two distinct operations, and only one of them destroys data.

**Change the passphrase (safe).** Requires the current passphrase. The data-encryption key is re-wrapped under
the new passphrase, so every stored credential keeps working.

```bash
curl -X POST https://rackmap.example.com/api/v1/vault/reset \
  -H "Content-Type: application/json" \
  -H "Cookie: better-auth.session_token=<admin-session>" \
  -d '{"currentPassphrase":"OldPassphrase!","newPassphrase":"NewSecureMasterPassphrase!"}'
```

**Recover a forgotten passphrase (destructive).** Only when the current passphrase is genuinely lost. This mints
a brand-new data-encryption key.

```bash
curl -X POST https://rackmap.example.com/api/v1/vault/reset \
  -H "Content-Type: application/json" \
  -H "Cookie: better-auth.session_token=<admin-session>" \
  -d '{"newPassphrase":"NewSecureMasterPassphrase!","forceDestroy":true}'
```

> **`forceDestroy` is irreversible.** Every credential encrypted under the old passphrase becomes permanently
> unreadable and must be re-entered. A request that supplies neither `currentPassphrase` nor `forceDestroy` is
> rejected — the API will not guess which one you meant.

In the UI: **Settings → Vault Security → Reset / Change Passphrase**, **Security → Master Credential Vault**, or the
**Vault** badge in any server header.
The destructive path is behind an explicit checkbox.
