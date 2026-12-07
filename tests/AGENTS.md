# tests/AGENTS.md

- Create and remove temp fixtures in `beforeAll`/`afterAll`, never in a top-level `try/finally`: that cleanup runs before the `it()` callbacks.
- Do not locate a token with a short substring selector: `mkdtempSync` paths contain random characters that can match it. Use a unique selector or `lastIndexOf`.
- Give each temp workspace of a real-session test its own `.git` marker: under `$HOME`, pi's ancestor walk otherwise loads the real `~/.agents/skills`.
- Pin the load order of several extensions with an explicit manifest: pi loads an extensions directory in unsorted `readdir` order.
- The faux provider never fires `before_provider_request`. Test that stage with the wire harness in `pi-docs-payload-wire.test.ts`.
- Test a system-prompt change on every request of a run, including an idle turn and its tool continuation, never only the first response.
