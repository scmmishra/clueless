### Security boundaries and config (ASVS V14)

- **CORS and origin checks.** Check whether CORS reflects arbitrary `Origin` headers with credentials enabled, matches origins with `startsWith` or `includes`, or allows wildcard origins on authenticated endpoints.
- **CSRF and cookie flags.** Check whether cookie-authenticated state-changing endpoints skip CSRF protection, accept mutations over `GET`, or issue session cookies missing `HttpOnly`, `Secure`, or an appropriate `SameSite` attribute.
- **Proxy and forwarded headers.** Check whether `X-Forwarded-For`, `X-Forwarded-Host`, or `Host` are trusted for IP allowlists, rate limits, or generated reset links without enforcing trusted-proxy boundaries.
- **Route and middleware exposure.** Check whether new routes are mounted outside auth, tenant, or rate-limit middleware, or whether debug, admin, or metrics endpoints are exposed publicly in production config.
- **CSP and framing policies.** Check whether CSP, iframe sandbox, or framing headers are loosened (`unsafe-inline`, `unsafe-eval`, broad wildcards) in a way that enables script injection or clickjacking on sensitive flows.
