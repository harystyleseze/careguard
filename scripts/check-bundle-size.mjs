#!/usr/bin/env node

/**
 * Bundle size budget checker for Next.js dashboard
 * Parses Next.js build output and enforces size budgets
 * 
 * Exit codes:
 *  0 - All budgets passed
 *  1 - One or more budgets exceeded
 */

import { readFileSync } from 'fs';
import { join } from 'path';

// Budget limits in KB for first-load JS
const BUDGETS = {
  // Per-page first-load JS budget (excluding shared chunks)
  maxPageBundle: 100, // KB
  
  // Total first-load JS budget (page + shared chunks)
  maxFirstLoad: 250, // KB
  
  // Shared chunks budget
  maxSharedChunks: 200, // KB
};

/**
 * Parse Next.js build manifest to extract bundle sizes
 */
function parseBuildManifest() {
  try {
    const manifestPath = join(process.cwd(), 'dashboard', '.next', 'build-manifest.json');
    const manifest = JSON.parse(readFileSync(manifestPath, 'utf-8'));
    
    return manifest;
  } catch (error) {
    console.error('❌ Failed to read build manifest:', error.message);
    console.error('Make sure to run "npm run build" in dashboard/ first');
    process.exit(1);
  }
}

/**
 * Parse Next.js build output stats
 */
function parseNextMeta() {
  try {
    const metaPath = join(process.cwd(), 'dashboard', '.next', 'next-build-meta.json');
    const meta = JSON.parse(readFileSync(metaPath, 'utf-8'));
    
    return meta;
  } catch (error) {
    console.warn('⚠️  Could not read next-build-meta.json:', error.message);
    return null;
  }
}

/**
 * Calculate bundle sizes from build stats
 */
function calculateBundleSizes() {
  const manifest = parseBuildManifest();
  const pages = manifest.pages || {};
  
  const results = [];
  
  for (const [route, files] of Object.entries(pages)) {
    const jsFiles = files.filter(f => f.endsWith('.js'));
    
    // For each JS file, we'd need the actual file size
    // Since we're parsing manifest, we'll read file sizes from disk
    let totalSize = 0;
    
    for (const file of jsFiles) {
      try {
        const filePath = join(process.cwd(), 'dashboard', '.next', file);
        const stats = readFileSync(filePath);
        totalSize += stats.length;
      } catch (error) {
        // File might not exist or be gzipped
        continue;
      }
    }
    
    results.push({
      route,
      sizeKB: Math.round(totalSize / 1024),
      files: jsFiles.length
    });
  }
  
  return results;
}

/**
 * Alternative: Parse Next.js CLI output for bundle sizes
 * This is more reliable as it uses Next.js's own size calculations
 */
function parseBuildOutput() {
  try {
    // Read the most recent build output from a file
    // In CI, we'll capture this during build
    const buildLogPath = join(process.cwd(), 'dashboard', '.next', 'build-log.txt');
    const buildLog = readFileSync(buildLogPath, 'utf-8');
    
    const routes = [];
    const lines = buildLog.split('\n');
    
    // Parse Next.js build output format:
    // ○ /path           123 kB         456 kB
    const routeRegex = /^[○●λ]\s+(\/\S*)\s+(\d+(?:\.\d+)?)\s+kB\s+(\d+(?:\.\d+)?)\s+kB/;
    
    for (const line of lines) {
      const match = line.match(routeRegex);
      if (match) {
        const [, route, pageSize, firstLoad] = match;
        routes.push({
          route,
          pageSizeKB: parseFloat(pageSize),
          firstLoadKB: parseFloat(firstLoad)
        });
      }
    }
    
    return routes;
  } catch (error) {
    console.error('❌ Failed to parse build output:', error.message);
    return null;
  }
}

/**
 * Check if any budgets are exceeded
 */
function checkBudgets(routes) {
  let failed = false;
  const violations = [];
  
  console.log('\n📊 Bundle Size Report\n');
  console.log('Budgets:');
  console.log(`  Max page bundle: ${BUDGETS.maxPageBundle} KB`);
  console.log(`  Max first-load JS: ${BUDGETS.maxFirstLoad} KB`);
  console.log(`  Max shared chunks: ${BUDGETS.maxSharedChunks} KB\n`);
  
  console.log('Routes:');
  
  for (const route of routes) {
    const pageExceeded = route.pageSizeKB > BUDGETS.maxPageBundle;
    const firstLoadExceeded = route.firstLoadKB > BUDGETS.maxFirstLoad;
    
    const status = (pageExceeded || firstLoadExceeded) ? '❌' : '✅';
    console.log(
      `${status} ${route.route.padEnd(30)} ` +
      `Page: ${route.pageSizeKB.toFixed(1)} KB | ` +
      `First Load: ${route.firstLoadKB.toFixed(1)} KB`
    );
    
    if (pageExceeded) {
      violations.push({
        route: route.route,
        type: 'page',
        size: route.pageSizeKB,
        budget: BUDGETS.maxPageBundle,
        excess: (route.pageSizeKB - BUDGETS.maxPageBundle).toFixed(1)
      });
      failed = true;
    }
    
    if (firstLoadExceeded) {
      violations.push({
        route: route.route,
        type: 'first-load',
        size: route.firstLoadKB,
        budget: BUDGETS.maxFirstLoad,
        excess: (route.firstLoadKB - BUDGETS.maxFirstLoad).toFixed(1)
      });
      failed = true;
    }
  }
  
  if (failed) {
    console.log('\n❌ Bundle size budget exceeded!\n');
    console.log('Violations:');
    for (const v of violations) {
      console.log(
        `  ${v.route}: ${v.type} bundle is ${v.size.toFixed(1)} KB ` +
        `(${v.excess} KB over ${v.budget} KB budget)`
      );
    }
    console.log('\n💡 Consider:');
    console.log('  - Code splitting with dynamic imports');
    console.log('  - Removing unused dependencies');
    console.log('  - Using lighter alternatives for heavy libraries');
    console.log('  - Lazy loading non-critical components\n');
  } else {
    console.log('\n✅ All bundle size budgets passed!\n');
  }
  
  return !failed;
}

/**
 * Baseline: Establish current sizes as budgets
 */
function establishBaseline(routes) {
  console.log('\n📏 Current Bundle Sizes (Baseline)\n');
  
  let maxPage = 0;
  let maxFirstLoad = 0;
  
  for (const route of routes) {
    console.log(
      `${route.route.padEnd(30)} ` +
      `Page: ${route.pageSizeKB.toFixed(1)} KB | ` +
      `First Load: ${route.firstLoadKB.toFixed(1)} KB`
    );
    
    maxPage = Math.max(maxPage, route.pageSizeKB);
    maxFirstLoad = Math.max(maxFirstLoad, route.firstLoadKB);
  }
  
  console.log('\n💡 Suggested budgets:');
  console.log(`  maxPageBundle: ${Math.ceil(maxPage * 1.1)} KB (current max + 10%)`);
  console.log(`  maxFirstLoad: ${Math.ceil(maxFirstLoad * 1.1)} KB (current max + 10%)\n`);
}

// Main execution
const args = process.argv.slice(2);
const isBaseline = args.includes('--baseline');

const routes = parseBuildOutput();

if (!routes || routes.length === 0) {
  console.error('❌ No routes found in build output');
  console.error('Run this after: npm run build (in dashboard/)');
  process.exit(1);
}

if (isBaseline) {
  establishBaseline(routes);
  process.exit(0);
}

const passed = checkBudgets(routes);
process.exit(passed ? 0 : 1);
