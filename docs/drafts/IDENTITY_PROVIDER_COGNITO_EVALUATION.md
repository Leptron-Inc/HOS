# Identity provider evaluation: Amazon Cognito against the HOS authentication contract

**Status:** DRAFT, awaiting founder decision (D-021). Not an approved decision.
**Date:** 2026-11-29
**Basis:** AWS documentation (sources listed at the end), read 2026-11-29; the HOS credential verifier (`apps/api/src/modules/iam/credential-verifier.ts`) and MFA policy (`modules/iam/public/mfa-policy.ts`).
**Not done:** no user pool exists, so nothing below was observed on real Cognito tokens. MFA is **not operational** until the end-to-end test in §5 passes against a real pool.

## 1. The HOS contract a provider must meet

| Requirement (code) | What the cell checks |
|---|---|
| Signed JWT access token, asymmetric algorithm (CX-04) | RS256, PS256, ES256 or EdDSA; key from the issuer's JWKS (`https`) |
| One issuer per realm (hotel employees, guests, machines); Leptron operators only at the Control Plane (map §1.2) | Issuer → realm binding in `HOS_IDENTITY_ISSUERS` |
| Audience | `aud` equals the configured audience, or (new) `client_id` does |
| Required claims | `sub`, `exp`, `iat`; (new) optional exact values such as `token_use` |
| MFA assurance (closure item A) | `amr` or `acr` contains a value the issuer's config declares as MFA; `auth_time` within `IAM_MFA_MAX_AGE_SECONDS` and not in the future |
| Session revocation | HOS-owned (`sessions_valid_after`); tokens issued earlier are refused |
| Permissions | Never from tokens (CX-04): roles and scopes in tokens are ignored on tenant routes |

## 2. Cognito behaviour (documented) and the fit

| Topic | Cognito user pools | Fit |
|---|---|---|
| Algorithm, keys | RS256; JWKS at `https://cognito-idp.{region}.amazonaws.com/{poolId}/.well-known/jwks.json`; ID and access tokens use different keys | Fits |
| Issuer | `https://cognito-idp.{region}.amazonaws.com/{poolId}` | Fits; one pool per realm gives the realm separation |
| Audience | Access tokens carry `client_id` and **no `aud`**, unless a resource binding is requested (then `aud` is the resource server) | **Gap, now closed in code:** `audienceClaim: "client_id"` |
| Token type | `token_use` is `access` or `id`; the ID token's `aud` is the client ID | **Gap, now closed in code:** `requiredClaims: {"token_use": "access"}` stops ID tokens being used as access tokens |
| `auth_time` | In both tokens; **refresh does not reset it** | Fits: MFA freshness expires even across refreshes |
| `amr` / `acr` | In ID and access tokens. `amr` has `mfa` when two or more distinct factors were completed (also `pwd`, `otp`, `sms`, `email_otp`, `swk`, `hwk`, `fed`); `acr` is `urn:cognito:loa:1` to `loa:4`. **AWS says this is "rolling out gradually and might not yet be available to your user pool"** | Fits if present: configure `mfa: {"amr": ["mfa"]}`. Must be confirmed on the actual pool (§5) |
| Pre-token-generation trigger | Can add access-token claims (Essentials or Plus); it **cannot** see whether MFA was performed, and can't change `amr`/`acr`/`auth_time` | Must **not** be used to assert MFA |
| MFA modes | Off, optional, required; factors SMS, email, TOTP; passkeys with user verification can count as multi-factor | Required MFA for the staff pool; optional for guests |
| Refresh tokens | 30 days by default (60 minutes to 10 years); rotation available (each refresh returns a new refresh token, valid only until the original expiry) | Fits; HOS session revocation stays authoritative |
| Machine identities | Client-credentials tokens (machine-to-machine is a paid add-on per token request) | Fits the machine realm; check cost per volume |
| Plans and price (list, 2026-11-29) | Lite, Essentials (default; 10,000 MAU free per account, then USD 0.015 per MAU), Plus (USD 0.020 per MAU, no free tier). SMS and email messages billed separately | `acr_values` and access-token customisation need Essentials or Plus |

**Not answered by the documentation:** whether required MFA is re-enforced on refresh (refreshed tokens keep the original `amr`/`acr`/`auth_time`, so the HOS freshness check is what bounds it); the exact identity-pool `amr` (not relevant: HOS uses user pools only).

## 3. Code changes

**Made (2026-11-29, provider-neutral, no Cognito dependency):**
- `credential-verifier.ts` and `config/app-config.ts`: per-issuer `audienceClaim` (`aud` or `client_id`) and `requiredClaims` (1–10 exact claim values; reserved claims refused).
- Tests: `test/unit/credential-verifier-claims.test.ts` (12), using locally signed tokens **shaped** like Cognito's: access token accepted with MFA; ID token refused; wrong or missing `client_id` refused; missing `token_use` refused; password-only gives no MFA; a refreshed token with the original `auth_time` goes stale; configuration validation.

**Still needed once D-021 is decided:**
1. Issuer configuration per environment, for example:
   `{"issuer": "https://cognito-idp.<region>.amazonaws.com/<pool>", "audience": "<app client id>", "audienceClaim": "client_id", "requiredClaims": {"token_use": "access"}, "realm": "hotel_employee", "jwksUrl": "https://cognito-idp.<region>.amazonaws.com/<pool>/.well-known/jwks.json", "mfa": {"amr": ["mfa"]}}`
2. Web sign-in (authorization code with PKCE, managed login) in `apps/web` and `apps/control-plane-web`, replacing the development issuer. The access token should move out of `sessionStorage` to memory plus refresh through a backend-for-frontend or the managed-login cookie flow (security review item).
3. The Control Plane operator guard (`apps/control-plane/src/http/operator-auth.guard.ts`) needs the same `client_id`/`token_use` handling.
4. The invitation flow: a first sign-in creates the Cognito user; HOS still binds it to a tenant only through the invitation token.

## 4. Decision inputs for the founder

- **For:** AWS-only policy (D-025); documented `amr`/`acr`/`auth_time`; MFA factors including passkeys; per-realm pools; low cost at small scale.
- **Against / risks:** `amr`/`acr` availability is still rolling out (a hard prerequisite for privileged MFA); access tokens lack `aud` by default (handled); machine tokens cost extra; region choice is open (U-012); exit path is standard OIDC, so the verifier stays provider-neutral.

## 5. End-to-end MFA test (needs an approved user pool, D-025)

1. Create one Essentials pool (staff realm, MFA required, TOTP), one app client, one test user. No custom domain.
2. Sign in with password only (optional-MFA test client) and with password plus TOTP; capture both access tokens.
3. Check that the tokens contain `amr` (with `mfa` only for the second), `acr`, `auth_time`, `client_id`, `token_use: "access"`.
4. Point a local cell at the pool and call a privileged route: password-only → 403 `iam.mfa_required`; MFA → 200.
5. Refresh after `IAM_MFA_MAX_AGE_SECONDS` (set low for the test): the refreshed token → 403 `mfa_stale`.
6. Revoke sessions in HOS → 401 for earlier tokens.
7. Delete the pool. Expected cost: within the free tier (fewer than 10 MAU).

## Sources
docs.aws.amazon.com/cognito/latest/developerguide/: `amazon-cognito-user-pools-using-the-id-token.html`, `amazon-cognito-user-pools-using-the-access-token.html`, `amazon-cognito-user-pools-using-tokens-verifying-a-jwt.html`, `amazon-cognito-user-pools-using-the-refresh-token.html`, `user-pool-settings-mfa.html`, `user-pool-lambda-pre-token-generation.html`, `cognito-sign-in-feature-plans.html`, `cognito-user-pools-step-up-authentication.html`; aws.amazon.com/cognito/pricing/.
