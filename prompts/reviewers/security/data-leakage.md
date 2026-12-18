### Sensitive data leakage and mass assignment (ASVS V7, V8, V9)

- **Mass assignment.** Check whether request payloads or query parameters are passed directly into create or update calls without an explicit allowlist, letting callers set protected fields such as roles, plans, verified flags, or owner IDs.
- **Over-serialization.** Check whether API responses, SSR props, GraphQL types, webhooks, or exports serialize full database rows or expose password hashes, tokens, internal notes, or other users' private fields.
- **Secret and PII logging.** Check whether credentials, bearer headers, cookies, signed URLs, or sensitive user fields are written to logs, attached to telemetry or error reports, or reflected in error responses.
- **Cross-user cache leakage.** Check whether authenticated or tenant-specific data is stored under a shared cache key without varying by user, tenant, or permission scope.
- **Client-side secret exposure.** Check whether server-only secrets are bundled into frontend assets, exposed via public environment prefixes, or embedded in HTML bootstrap data.
