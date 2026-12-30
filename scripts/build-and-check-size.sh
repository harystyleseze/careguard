#!/bin/bash
# Build dashboard and capture output for bundle size analysis

set -e

cd dashboard

echo "🔨 Building Next.js dashboard..."

# Build and capture output
npm run build 2>&1 | tee .next/build-log.txt

echo ""
echo "📊 Analyzing bundle sizes..."

cd ..
node scripts/check-bundle-size.mjs
