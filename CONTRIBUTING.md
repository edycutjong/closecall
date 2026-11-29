# Contributing

1. `npm run install:all`
2. `npm run typecheck && npm test && npm --prefix lens test && npm run evidence:gate`
3. Keep it testnet-only. Changes that add a non-testnet order path will not be accepted.
4. Any number you add to the README or docs must grep to a file in `evidence/`.

5. Use Angular-convention commit messages: `fix:`/`perf:` cut a patch release, `feat:` a minor, `feat!:` or a `BREAKING CHANGE:` footer a major; `docs:`, `chore:`, `test:`, `refactor:`, `ci:` cut none. Releases are tagged automatically by `.github/workflows/release.yml`.

Open a pull request with a short description of the behaviour change and the test that covers it.
