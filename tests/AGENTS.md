# tests/AGENTS.md

- Do not locate a token with a short substring selector: `mkdtempSync` paths contain random characters that can match it. Use a unique selector or `lastIndexOf`.
- The faux provider never fires `before_provider_request`. Test that stage with the wire harness in `pi-docs-payload-wire.test.ts`.
