### Cryptography, signatures, and webhooks (ASVS V6, V13)

- **Bypassable signature checks.** Check whether a webhook or signed-request handler skips verification when a secret is unset, a header is missing, or an alternate route or content type is used.
- **Timing leaks on secret comparisons.** Check whether HMACs, webhook signatures, API keys, or tokens are compared with `===` or `==` instead of a constant-time comparison where timing differences are reachable.
- **Replay and freshness gaps.** Check whether signed webhooks or requests are accepted indefinitely without a timestamp window or event-ID deduplication where replay repeats a state change.
- **Payload mismatch.** Check whether a signature is verified over re-serialized JSON instead of the exact raw request bytes, or verified against a different payload than the handler executes.
- **Weak randomness and crypto misuse.** Check whether tokens, secrets, or nonces use predictable randomness, reuse IVs or nonces, fall back to hardcoded secrets, or use unauthenticated encryption where tampering alters behaviour.
- **Cross-purpose key reuse.** Check whether one signing secret validates tokens across incompatible flows or tenants so a token minted for one purpose works in another.
