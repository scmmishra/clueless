### Access control and tenant isolation (ASVS V4)

- **Direct object access.** Check every record lookup by caller-supplied ID to confirm the query scopes the record to the caller's user, account, or tenant.
- **Nested and bulk references.** Check whether the parent resource is authorized while a nested child ID, foreign key, or ID inside a bulk list belongs to another user or tenant.
- **Function-level authorization.** Check whether admin, staff, or internal handlers enforce role and permission checks on the server rather than relying on UI hiding or route naming.
- **State and ownership transitions.** Check whether a caller can elevate their own role, modify an archived or suspended resource, or act on a record they no longer own.
- **Background and internal scoping.** Check whether background jobs, webhooks, or internal helpers load records by caller-supplied IDs without re-verifying the initiating actor's tenant or permission.
- **Default-allow fallbacks.** Check whether a policy, middleware, or branch falls through to allow access when a role, permission, or resource type is missing or unrecognized.
