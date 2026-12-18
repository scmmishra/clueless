### Untrusted input into sinks (ASVS V5)

- **Query injection.** Check whether untrusted input is interpolated into SQL, ORM raw clauses, `ORDER BY`, column or table names, NoSQL operators, or LDAP and GraphQL queries instead of bound parameters or strict allowlists.
- **XSS and template injection.** Check whether unescaped user data reaches HTML, script blocks, `href` or `src` attributes (`javascript:` URLs), Markdown renderers, or server-side templates.
- **Command, code, and regex sinks.** Check whether untrusted input reaches shell commands, `eval`, dynamic module paths, expression evaluators, or dynamic regular expressions that can hang on attacker input.
- **SSRF and open redirects.** Check whether caller-controlled URLs, hosts, or redirect targets are fetched by the server or placed in `Location` headers without scheme and host allowlists or private-IP and redirect checks.
- **Unsafe deserialization and prototype pollution.** Check whether untrusted JSON, YAML, XML, or serialized payloads use unsafe loaders or merge recursively into objects through `__proto__`, `constructor`, or `prototype`.
- **Validation-before-transform mismatches.** Check whether validation runs on a raw value while the sink consumes a decoded, trimmed, or normalized form that bypasses the check.
