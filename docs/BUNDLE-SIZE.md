# Dashboard Bundle Size Budget

## Overview

The Next.js dashboard build is monitored for bundle size to prevent dependency bloat that can negatively impact first-load performance. CI automatically checks bundle sizes on every PR that touches the `dashboard/` directory.

## Budgets

Current bundle size budgets (defined in `scripts/check-bundle-size.mjs`):

| Metric | Budget | Description |
|--------|--------|-------------|
| `maxPageBundle` | 100 KB | Maximum size for page-specific JS (excluding shared chunks) |
| `maxFirstLoad` | 250 KB | Maximum total first-load JS (page + shared chunks) |
| `maxSharedChunks` | 200 KB | Maximum size for shared framework and common chunks |

## How It Works

### In CI

1. **Build**: Dashboard is built with `npm run build` in the `dashboard/` directory
2. **Capture Output**: Build output is saved to `.next/build-log.txt`
3. **Parse**: `scripts/check-bundle-size.mjs` parses the Next.js build output
4. **Check**: Each route's bundle sizes are compared against budgets
5. **Report**: CI fails if any route exceeds budgets, with detailed violation report

### Locally

Check bundle sizes locally:

```bash
# From repo root
npm run check:bundle-size

# Or manually
cd dashboard
npm run build 2>&1 | tee .next/build-log.txt
cd ..
node scripts/check-bundle-size.mjs
```

### Establish New Baseline

After intentional size increases (e.g., adding legitimate features), establish a new baseline:

```bash
cd dashboard
npm run build 2>&1 | tee .next/build-log.txt
cd ..
node scripts/check-bundle-size.mjs --baseline
```

This shows current sizes and suggests new budget values (current + 10% headroom).

## When Budgets Are Exceeded

If CI reports a bundle size violation:

```
❌ Bundle size budget exceeded!

Violations:
  /dashboard: first-load bundle is 265.3 KB (15.3 KB over 250 KB budget)

💡 Consider:
  - Code splitting with dynamic imports
  - Removing unused dependencies  
  - Using lighter alternatives for heavy libraries
  - Lazy loading non-critical components
```

### Fixing Violations

1. **Identify the culprit**: Check what changed in the PR
   - New dependencies? Check their size with `npm info <package> dist.unpackedSize`
   - New components? Are they code-split appropriately?

2. **Optimize**:
   - **Dynamic imports**: Use `next/dynamic` for non-critical components
     ```tsx
     const HeavyComponent = dynamic(() => import('./HeavyComponent'), {
       loading: () => <Spinner />,
     });
     ```
   - **Tree shaking**: Ensure imports are specific, not entire libraries
     ```tsx
     // ❌ Bad - imports entire library
     import _ from 'lodash';
     
     // ✅ Good - only imports needed function
     import debounce from 'lodash/debounce';
     ```
   - **Lighter alternatives**: Replace heavy dependencies
     - `date-fns` instead of `moment` (smaller, tree-shakeable)
     - `preact` instead of full `react` for simple components (if not SSR)
     - `zod` instead of `yup` (smaller, better types)
   
   - **Analyze bundle**: Use Next.js bundle analyzer
     ```bash
     npm install --save-dev @next/bundle-analyzer
     ```
     Then in `next.config.ts`:
     ```ts
     const withBundleAnalyzer = require('@next/bundle-analyzer')({
       enabled: process.env.ANALYZE === 'true',
     });
     module.exports = withBundleAnalyzer({ /* config */ });
     ```
     Run with: `ANALYZE=true npm run build`

3. **If optimization isn't possible**: The budget can be increased if the size increase is justified (e.g., critical feature requiring a larger dependency). Update `BUDGETS` in `scripts/check-bundle-size.mjs` and document the rationale in the PR.

## CI Workflow

The bundle size check runs as part of the main CI workflow (`.github/workflows/ci.yml`):

```yaml
- name: Build dashboard and check bundle size (#681)
  run: npm run build 2>&1 | tee .next/build-log.txt
  working-directory: dashboard

- name: Verify dashboard bundle size budget (#681)
  run: node scripts/check-bundle-size.mjs
```

## Related

- **Issue**: #681 Track dashboard bundle-size budget in CI
- **Next.js docs**: [Optimizing Bundle Size](https://nextjs.org/docs/app/building-your-application/optimizing/bundle-analyzer)
- **Performance budgets**: [Web.dev Performance Budgets](https://web.dev/performance-budgets-101/)
