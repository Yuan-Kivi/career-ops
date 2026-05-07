#!/usr/bin/env node

/**
 * custom-crawl.mjs — Custom website job scraper
 *
 * Crawls job listings from user-specified websites and adds new ones to pipeline.
 * Supports: Greenhouse API, Ashby API, Lever API, Wellfound, and generic HTML scraping.
 *
 * Usage:
 *   node custom-crawl.mjs                  # scan all enabled sources
 *   node custom-crawl.mjs --dry-run        # preview without writing files
 *   node custom-crawl.mjs --source "Name" # scan a single source by name
 */

import { readFileSync, writeFileSync, appendFileSync, existsSync, mkdirSync } from 'fs';
import { resolve, dirname } from 'path';
import { fileURLToPath } from 'url';
import yaml from 'js-yaml';

const __dirname = dirname(fileURLToPath(import.meta.url));

const CONFIG_PATH = resolve(__dirname, 'custom-crawl-sources.yml');
const PIPELINE_PATH = resolve(__dirname, 'data', 'pipeline.md');
const SCAN_HISTORY_PATH = resolve(__dirname, 'data', 'scan-history.tsv');
const CRAWL_HISTORY_PATH = resolve(__dirname, 'data', 'crawl-history.json');

const DRY_RUN = process.argv.includes('--dry-run');
const SINGLE_SOURCE = process.argv.find(a => a.startsWith('--source='))?.split('=')[1];

mkdirSync(resolve(__dirname, 'data'), { recursive: true });

function loadConfig() {
  if (!existsSync(CONFIG_PATH)) {
    console.error(`❌ Config not found: ${CONFIG_PATH}`);
    console.error('   Copy custom-crawl-sources.yml.example to custom-crawl-sources.yml and configure it.');
    process.exit(1);
  }
  return yaml.load(readFileSync(CONFIG_PATH, 'utf8'));
}

function loadHistory() {
  const seen = new Set();
  if (existsSync(SCAN_HISTORY_PATH)) {
    const content = readFileSync(SCAN_HISTORY_PATH, 'utf8');
    content.split('\n').forEach(line => {
      const parts = line.split('\t');
      if (parts[0]) seen.add(parts[0].trim());
    });
  }
  if (existsSync(CRAWL_HISTORY_PATH)) {
    const data = JSON.parse(readFileSync(CRAWL_HISTORY_PATH, 'utf8'));
    Object.values(data).forEach(urls => urls.forEach(url => seen.add(url)));
  }
  return seen;
}

function saveHistory(newJobs) {
  let history = {};
  if (existsSync(CRAWL_HISTORY_PATH)) {
    try { history = JSON.parse(readFileSync(CRAWL_HISTORY_PATH, 'utf8')); } catch {}
  }
  const date = new Date().toISOString().split('T')[0];
  if (!history[date]) history[date] = [];
  newJobs.forEach(j => {
    if (!history[date].includes(j.url)) history[date].push(j.url);
  });
  writeFileSync(CRAWL_HISTORY_PATH, JSON.stringify(history, null, 2));
}

function matchesTitleFilter(title, config) {
  const posKeywords = config.title_filter?.positive || [];
  const negKeywords = config.title_filter?.negative || [];

  const posMatch = posKeywords.length === 0 || posKeywords.some(kw =>
    kw.startsWith('!') ? false : new RegExp(kw.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i').test(title)
  );
  const negMatch = negKeywords.some(kw => new RegExp(kw.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i').test(title));

  return posMatch && !negMatch;
}

async function fetchWithTimeout(url, timeout = 15000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeout);
  try {
    const res = await fetch(url, {
      signal: controller.signal,
      headers: { 'User-Agent': 'Career-Ops/1.0 (job scraper)' }
    });
    clearTimeout(timer);
    return res;
  } catch (err) {
    clearTimeout(timer);
    throw err;
  }
}

async function crawlGreenhouse(config, seen) {
  const apiMatch = config.url.match(/jobs\.greenhouse\.io\/([^/?#]+)/);
  if (!apiMatch) {
    const apiUrl = `https://boards-api.greenhouse.io/v1/boards/${apiMatch[1]}/jobs`;
    const res = await fetchWithTimeout(apiUrl);
    const json = await res.json();
    const jobs = (json.jobs || []).map(j => ({
      title: j.title,
      url: j.absolute_url,
      location: j.location?.name || 'N/A',
      company: config.company
    }));
    return jobs.filter(j => matchesTitleFilter(j.title, config));
  }
  return [];
}

async function crawlAshby(config, seen) {
  const match = config.url.match(/jobs\.ashbyhq\.com\/([^/?#]+)/);
  if (!match) return [];
  const apiUrl = `https://api.ashbyhq.com/posting-api/job-board/${match[1]}?includeCompensation=true`;

  try {
    const res = await fetchWithTimeout(apiUrl);
    const json = await res.json();
    const jobs = (json.jobs || []).map(j => ({
      title: j.title,
      url: j.url,
      location: j.location || 'N/A',
      company: config.company
    }));
    return jobs.filter(j => matchesTitleFilter(j.title, config));
  } catch {
    return [];
  }
}

async function crawlLever(config, seen) {
  const match = config.url.match(/jobs\.lever\.co\/([^/?#]+)/);
  if (!match) return [];
  const apiUrl = `https://api.lever.co/v0/postings/${match[1]}`;

  try {
    const res = await fetchWithTimeout(apiUrl);
    const json = await res.json();
    const jobs = (json.data || []).map(j => ({
      title: j.text,
      url: j.hostedUrl,
      location: j.location,
      company: config.company
    }));
    return jobs.filter(j => matchesTitleFilter(j.title, config));
  } catch {
    return [];
  }
}

async function crawlGeneric(config, seen, browser) {
  if (!browser) {
    console.warn(`⚠️  Playwright not available for ${config.name}, skipping generic scrape`);
    return [];
  }

  try {
    await browser.goto(config.url, { waitUntil: 'networkidle' });
    const content = await browser.content();
    const jobs = [];

    const listContainer = config.selectors?.list_container;
    const jobItem = config.selectors?.job_item || 'a[href*="job"]';

    if (listContainer) {
      const listMatch = content.match(new RegExp(`<[^>]*${listContainer.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}[^>]*>([\\s\\S]*?)</[^>]+>`, 'i'));
      if (listMatch) {
        const items = listMatch[1].match(new RegExp(`<[^>]*${jobItem.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}[^>]*>([\\s\\S]*?)</[^>]+>`, 'gi')) || [];
        items.forEach(item => {
          const titleMatch = item.match(new RegExp(`<[^>]*(?:${(config.selectors?.job_title || 'h[23]').split(',').map(s => s.trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|')})[^>]*>([^<]+)</[^>]+>`, 'i'));
          const urlMatch = item.match(/href=["']([^"']*job[^"']*)["']/i) || item.match(/href=["']([^"']+)["']/);
          const locMatch = item.match(new RegExp(`<[^>]*(?:${(config.selectors?.job_location || '.location').split(',').map(s => s.trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|')})[^>]*>([^<]+)</[^>]+>`, 'i'));

          if (titleMatch && urlMatch) {
            let url = urlMatch[1];
            if (!url.startsWith('http')) url = new URL(url, config.url).href;
            jobs.push({
              title: titleMatch[1].trim(),
              url,
              location: locMatch ? locMatch[1].trim() : 'N/A',
              company: config.company
            });
          }
        });
      }
    }

    return jobs.filter(j => matchesTitleFilter(j.title, config));
  } catch (err) {
    console.error(`   ❌ Error crawling ${config.name}: ${err.message}`);
    return [];
  }
}

async function crawlWellfound(config, seen) {
  try {
    const res = await fetchWithTimeout(config.url);
    const html = await res.text();
    const jobs = [];
    const jobRegex = /href="(\/jobs\/[^"]+)"[^>]*>[\s\S]*?<[^>]*class="[^"]*title[^"]*"[^>]*>([^<]+)<\/[^>]+>[\s\S]*?<[^>]*class="[^"]*company[^"]*"[^>]*>([^<]+)<\/[^>]+>/gi;
    let match;
    while ((match = jobRegex.exec(html)) !== null) {
      jobs.push({
        title: match[2].trim(),
        url: `https://wellfound.com${match[1]}`,
        location: 'Remote',
        company: match[3].trim()
      });
    }
    return jobs.filter(j => matchesTitleFilter(j.title, config));
  } catch {
    return [];
  }
}

function addToPipeline(jobs, seen) {
  const newJobs = jobs.filter(j => !seen.has(j.url));

  if (newJobs.length === 0) {
    console.log('✅ No new jobs found');
    return [];
  }

  if (DRY_RUN) {
    console.log(`\n📋 Dry run — would add ${newJobs.length} jobs:`);
    newJobs.forEach(j => console.log(`   • ${j.title} @ ${j.company} (${j.url})`));
    return newJobs;
  }

  let pipeline = existsSync(PIPELINE_PATH) ? readFileSync(PIPELINE_PATH, 'utf8') : '';
  const pendingSection = pipeline.includes('## Procesadas') ? pipeline.split('## Procesadas')[0] : pipeline;

  const date = new Date().toISOString().split('T')[0];
  const newEntries = newJobs.map(j => {
    const company = j.company || extractCompanyFromUrl(j.url);
    const role = j.title;
    return `- [ ] ${j.url} | ${company} | ${role}`;
  }).join('\n');

  let updatedPipeline;
  if (pendingSection.includes('## Pendientes')) {
    updatedPipeline = pipeline.replace(
      '## Pendientes',
      `## Pendientes\n${newEntries}`
    );
  } else {
    updatedPipeline = `## Pendientes\n${newEntries}\n\n${pipeline}`;
  }

  writeFileSync(PIPELINE_PATH, updatedPipeline);

  newJobs.forEach(j => seen.add(j.url));
  saveHistory(newJobs);

  console.log(`\n✅ Added ${newJobs.length} new jobs to pipeline`);
  newJobs.forEach(j => console.log(`   • ${j.title} @ ${j.company}`));

  return newJobs;
}

function extractCompanyFromUrl(url) {
  try {
    const hostname = new URL(url).hostname;
    return hostname.replace(/^www\./, '').split('.')[0];
  } catch {
    return 'Unknown';
  }
}

async function main() {
  console.log('\n🔍 Career-Ops Custom Crawl');
  console.log('='.repeat(40));

  if (DRY_RUN) console.log('📋 Mode: DRY RUN (no changes will be written)\n');

  const config = loadConfig();
  const seen = loadHistory();
  const sources = (config.sources || []).filter(s => s.enabled);

  if (SINGLE_SOURCE) {
    const source = sources.find(s => s.name === SINGLE_SOURCE);
    if (!source) {
      console.error(`❌ Source "${SINGLE_SOURCE}" not found or disabled`);
      process.exit(1);
    }
    sources.length = 0;
    sources.push(source);
  }

  if (sources.length === 0) {
    console.log('⚠️  No sources enabled in custom-crawl-sources.yml');
    console.log('   Set enabled: true on sources you want to crawl');
    return;
  }

  let browser;
  try {
    const { chromium } = await import('playwright');
    browser = await chromium.launch({ headless: true });
  } catch {
    console.log('ℹ️  Playwright not available — generic scraping disabled\n');
  }

  let totalNew = 0;

  for (const source of sources) {
    console.log(`\n📦 Crawling: ${source.name}`);
    console.log(`   URL: ${source.url}`);

    let jobs = [];

    switch (source.type) {
      case 'greenhouse':
        jobs = await crawlGreenhouse(source, seen);
        break;
      case 'ashby':
        jobs = await crawlAshby(source, seen);
        break;
      case 'lever':
        jobs = await crawlLever(source, seen);
        break;
      case 'wellfound':
        jobs = await crawlWellfound(source, seen);
        break;
      case 'generic':
        jobs = await crawlGeneric(source, seen, browser);
        break;
      default:
        console.warn(`   ⚠️  Unknown type: ${source.type}`);
    }

    const newJobs = addToPipeline(jobs, seen);
    totalNew += newJobs.length;
  }

  if (browser) await browser.close();

  console.log('\n' + '='.repeat(40));
  if (totalNew > 0) {
    console.log(`\n✨ Scan complete! ${totalNew} new jobs added to pipeline`);
    console.log('   Run `/career-ops pipeline` to process them');
  } else {
    console.log('\n✅ Scan complete — no new jobs found');
  }
}

main().catch(err => {
  console.error('\n❌ Error:', err.message);
  process.exit(1);
});
