## Summary

State what changed, which problem or roadmap milestone (`M1` to `M6`) it addresses, and how it was verified.

## Verification

- [ ] `npm test` passes across all 10 plugins, HoH gates, and crawler suites.
- [ ] `npm run doctor` passes with zero errors.
- [ ] `node tools/rust-dist.mjs --check && node tools/rust-dist.mjs --release && node tools/rust-dist.mjs --manifest-check` passes when `native/` changed.
- [ ] `node tools/prose-gate.mjs check` passes on changed documentation files.
- [ ] `node scripts/privacy-scan.mjs` passes with zero leaked secrets or machine paths.
- [ ] `node scripts/pr-budget.mjs --base origin/main` stays within the $10 Macroscope review budget.
- [ ] Cross-family HoH review (`callerFamily !== freeze.callerFamily`) recorded for non-trivial changes.
