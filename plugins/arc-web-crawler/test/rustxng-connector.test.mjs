import test from 'node:test';
import assert from 'node:assert/strict';
import {
  assertPublicScrapeUrl,
  queryRustXngLoopback,
  renderMetasearchMarkdown,
} from '../lib/rustxng-connector.js';

test('assertPublicScrapeUrl blocks loopback, RFC1918, cloud metadata, non-HTTP schemes, and DNS-rebound private IPs', async () => {
  await assert.rejects(() => assertPublicScrapeUrl('file:///etc/passwd'), /http or https/i);
  await assert.rejects(() => assertPublicScrapeUrl('http://127.0.0.1:8080/admin'), /non-public|loopback/i);
  await assert.rejects(() => assertPublicScrapeUrl('http://localhost:29483/healthz'), /non-public|loopback/i);
  await assert.rejects(() => assertPublicScrapeUrl('http://169.254.169.254/latest/meta-data/'), /non-public|link-local/i);
  await assert.rejects(() => assertPublicScrapeUrl('http://10.12.0.5/internal'), /non-public|private/i);
  await assert.rejects(() => assertPublicScrapeUrl('http://192.168.1.25/router'), /non-public|private/i);
  await assert.rejects(() => assertPublicScrapeUrl('http://198.51.100.42/test'), /non-public/i);
  await assert.rejects(() => assertPublicScrapeUrl('http://[2001:db8::1]/doc'), /non-public/i);
  await assert.rejects(() => assertPublicScrapeUrl('http://[64:ff9b::127.0.0.1]/nat64'), /non-public/i);
  await assert.rejects(() => assertPublicScrapeUrl('http://[::1]:7424/health'), /non-public|loopback/i);

  // DNS rebinding to 127.0.0.1 is rejected fail-closed
  await assert.rejects(
    () =>
      assertPublicScrapeUrl('https://rebind.example/page', {
        lookupImpl: async () => [{ address: '127.0.0.1', family: 4 }],
      }),
    /non-public/i,
  );

  const ok = await assertPublicScrapeUrl('https://arxiv.org/abs/2612.27189', {
    lookupImpl: async () => [{ address: '151.101.0.42', family: 4 }], // privacy-scan: allow
  });
  assert.equal(ok.url, 'https://arxiv.org/abs/2612.27189');
});

test('queryRustXngLoopback enforces loopback daemon guard, caps oversized responses, scrubs R007 secrets, and falls back when offline', async () => {
  // Rejects non-loopback daemon base URL by default so search queries never leak to untrusted hosts
  const badBase = await queryRustXngLoopback(
    { action: 'status' },
    { baseUrl: 'https://untrusted-metasearch.example' },
  );
  assert.equal(badBase.ok, false);
  assert.match(badBase.error, /loopback/i);

  const sampleSecret = 'sk-' + 'proj-1234567890abcdefghijklmnop';
  const mockFetch = async (url) => {
    const u = new URL(String(url));
    if (u.pathname === '/healthz') {
      return new Response(JSON.stringify({ status: 'ok', version: '1.0.0' }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }
    if (u.pathname === '/search') {
      return new Response(
        JSON.stringify({
          query: u.searchParams.get('q'),
          results: [
            {
              url: 'https://example.org/paper',
              title: 'Enterprise Metasearch Paper',
              content: `Verified abstract without leak ${sampleSecret}`,
              engine: 'arxiv',
            },
          ],
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }
    if (u.pathname === '/scrape') {
      return new Response(
        JSON.stringify({
          url: u.searchParams.get('url'),
          title: 'Scraped Public Document',
          markdown: 'A'.repeat(1200) + ' ' + sampleSecret,
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }
    if (u.pathname === '/research') {
      return new Response(
        JSON.stringify({
          query: u.searchParams.get('q') || 'cryo-EM',
          summary: 'Multi-query synthesis across primary literature.',
          sources: [{ url: 'https://pubmed.ncbi.nlm.nih.gov/12345678/', title: 'Cryo-EM validation' }],
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }
    return new Response('not found', { status: 404 });
  };

  const searchRes = await queryRustXngLoopback(
    { action: 'search', query: 'cryo-EM validation', limit: 5 },
    { baseUrl: 'http://127.0.0.1:29483', fetchImpl: mockFetch },
  );
  assert.equal(searchRes.ok, true);
  assert.equal(searchRes.engine, 'rustxng-loopback');
  assert.equal(searchRes.taint, 'untrusted_web');
  assert.equal(searchRes.sources.length, 1);
  assert.equal(JSON.stringify(searchRes).includes('sk-proj-'), false);

  const md = renderMetasearchMarkdown(searchRes);
  assert.ok(md.includes('untrusted data'));
  assert.ok(md.includes('Enterprise Metasearch Paper'));

  // Scrape enforces maxChars truncation and SSRF block
  const ssrfBlocked = await queryRustXngLoopback(
    { action: 'scrape', url: 'http://169.254.169.254/latest/meta-data/' },
    { baseUrl: 'http://127.0.0.1:29483', fetchImpl: mockFetch },
  );
  assert.equal(ssrfBlocked.ok, false);
  assert.equal(ssrfBlocked.reason, 'ssrf_blocked');

  const scrapeRes = await queryRustXngLoopback(
    { action: 'scrape', url: 'https://example.org/doc', maxChars: 400 },
    {
      baseUrl: 'http://127.0.0.1:29483',
      fetchImpl: mockFetch,
      lookupImpl: async () => [{ address: '93.184.216.34', family: 4 }], // privacy-scan: allow
    },
  );
  assert.equal(scrapeRes.ok, true);
  assert.equal(scrapeRes.truncated, true);
  assert.ok(scrapeRes.markdown.length <= 420);
  assert.equal(scrapeRes.markdown.includes('sk-proj-'), false);

  // Oversized wire response (> maxResponseBytes) fails closed instead of buffering 64 MiB
  const hugeFetch = async () =>
    new Response('X'.repeat(50_000), { status: 200, headers: { 'content-type': 'application/json' } });
  const tooLarge = await queryRustXngLoopback(
    { action: 'search', query: 'huge' },
    { baseUrl: 'http://127.0.0.1:29483', fetchImpl: hugeFetch, maxResponseBytes: 4096 },
  );
  assert.equal(tooLarge.ok, false);
  assert.equal(tooLarge.reason, 'response_too_large');

  // Offline daemon automatically falls back to Arc Crawler when fallbackRunner is provided
  const offlineRes = await queryRustXngLoopback(
    { action: 'search', query: 'fallback query', limit: 3 },
    {
      baseUrl: 'http://127.0.0.1:29483',
      fetchImpl: async () => {
        throw new Error('ECONNREFUSED 127.0.0.1:29483');
      },
      fallbackRunner: async (cmd, payload) => ({
        ok: true,
        cmd,
        sources: [{ url: 'https://arxiv.org/abs/2610.14224', title: `Fallback for ${payload.query}` }],
      }),
    },
  );
  assert.equal(offlineRes.ok, true);
  assert.equal(offlineRes.engine, 'arc-crawler-fallback');
  assert.equal(offlineRes.rustxngReachable, false);
  assert.equal(offlineRes.sources.length, 1);
});
