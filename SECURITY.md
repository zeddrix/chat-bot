# Security policy

## Supported versions

| Version | Supported                                     |
| ------- | --------------------------------------------- |
| 1.x     | Yes, security fixes in the latest 1.x release |
| 0.x     | No                                            |

## Reporting a vulnerability

Please do not open a public issue for a security problem. Use the private security advisories of this repository on GitHub: open the Security tab and choose "Report a vulnerability". Describe what you found, the version and a way to reproduce it. You will get an answer as soon as the maintainer can read the report; please allow reasonable time for a fix before you disclose anything publicly.

## Threat model in short

The library sits between an untrusted browser and a paid model provider. It defends against:

- **Forged or edited history.** With `session.secret` set, signed turns and a signed chat-session token (HMAC-SHA-256) are verified on every request; anything that does not verify is dropped. Nothing is stored.
- **Cost abuse.** Message caps, several named rate limiters, a once-per-session human check (only with `session` configured, and a session token can be passed on to someone else for its two-hour life), a budget hook with 80% and 100% events and typed access reasons. The Supabase limiter fails closed.
- **Prompt injection and leaks.** Known injection phrasings are flagged, documents, questions and tool results are escaped and delimited and treated as data, and an output filter removes leaked rules, delimiter tags and unknown citations.
- **Information leaks through errors.** Error messages, events and streaming error frames are content-free (codes, categories, counts). A `ProviderError` may hold the underlying SDK error as `.cause` for your own server logs: never forward it to clients and never log it together with message content. The legacy handler also writes provider errors to the console.

It does not defend against a determined prompt-injection attacker beyond these layers, a client that replays an older valid prefix of its own history, or a compromised server or provider account. The filter's non-goals and the hold-back heuristic are described in [TECHNICAL.md](TECHNICAL.md).

## Responsibilities of the application

- Keep provider keys and the signing secret on the server and rotate them if they leak.
- Run the database migration and schedule the limiter cleanup (each `cleanup()` call deletes one batch). Keep the service-role key out of the browser.
- Check the client address your adapter reports: behind a proxy every anonymous visitor can share one limiter key.
- Decide who may chat, the limits and the budget.
- Cross-site requests: SvelteKit's default `csrf.checkOrigin` already rejects cross-origin form-type POSTs (form-urlencoded, multipart, text/plain) before the handler runs (the check is compiled out in `vite dev`), and a cross-origin `application/json` request needs a preflight that the handler never answers (it sets no CORS headers). The handler itself has no `Origin` or `Content-Type` check. If you disable `checkOrigin`, run outside SvelteKit's protection or authenticate with cookies that use `SameSite=None`, check `Origin` or `Sec-Fetch-Site` in `getContext`.
- Render model output as untrusted text; use `safeHref` for links.
- Tell users in your privacy policy that messages go to the model provider you use.
- Never run `eval:answers` against a provider module you do not trust, and treat it as a paid run.
