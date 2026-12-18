### Authentication and sessions (ASVS V2, V3)

- **Token verification.** Check whether signature verification is skipped, uses an unpinned or weak algorithm, trusts a decoded payload before verification, or skips `iss`, `aud`, `exp`, or `nbf` validation.
- **Session lifecycle.** Check whether login or a privilege change fails to rotate the session ID, whether logout or a password or email change leaves existing sessions or refresh tokens valid, and whether a deactivated user keeps an active session.
- **Recovery and invite tokens.** Check whether password-reset, magic-link, or invite tokens stay reusable after redemption, are predictable, bind to the wrong account, or leak in URLs, referrers, or logs.
- **MFA and step-up bypasses.** Check whether a caller can skip a second factor by calling the protected endpoint directly, reusing a pre-MFA session, or replaying a previously verified code.
- **OAuth and SSO boundaries.** Check whether OAuth or OIDC flows skip `state`, `nonce`, or PKCE verification, auto-link unverified email claims to an existing account, or allow an unvalidated `redirect_uri`.
- **Online guessing paths.** Check whether a login, OTP, or token verification endpoint allows unlimited guesses of a short secret or lets an auth error fall through as authenticated.
