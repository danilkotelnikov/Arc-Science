import assert from 'node:assert/strict';
import test from 'node:test';
import {
  apply,
  extractIOCs,
  getStats,
  lookupBin,
  lookupDialPlan,
  lookupPhone,
  luhnValid,
  maskPAN64,
  redactAndMask,
} from '../lib/index.js';

test('ArXloit Core loads embedded dialplan and BIN datasets with SHA-256 digests', () => {
  const st = getStats();
  assert.ok(st.dialplans_count >= 50, `expected >=50 dialplans, got ${st.dialplans_count}`);
  assert.ok(st.bins_count > 100, `expected >100 BIN rows, got ${st.bins_count}`);
  assert.equal(st.dialplans_sha256.length, 64);
  assert.equal(st.bins_sha256.length, 64);
});

test('redactAndMask enforces fail-closed R007 secret scrubbing and strict 6+4 Luhn PAN masking', () => {
  const tok = 'sk-' + 'live1234567890abcdef1234567890';
  const pan = '4111' + '1111'.repeat(3);
  assert.equal(luhnValid(pan), true);
  assert.equal(maskPAN64(pan), '411111******1111');

  const res = redactAndMask(`Authorization: Bearer ${tok} card=${pan} Cookie: __Secure-1PSID=abc123xyz dpapi=AQAAANCMnd8BFdERjHoAwECl+sBAAAA1234567890`);
  assert.ok(!res.text.includes(tok), 'secret token leaked');
  assert.ok(!res.text.includes(pan), 'raw PAN leaked');
  assert.ok(!res.text.includes('abc123xyz'), 'cookie leaked');
  assert.ok(!res.text.includes('AQAAANCMnd8BFdERjHoAwE'), 'DPAPI leaked');
  assert.ok(res.text.includes('411111******1111'), '6+4 masked PAN missing');
  assert.ok(res.secretsRedacted >= 3);
  assert.equal(res.pansMasked, 1);

  const arrRes = redactAndMask([
    { type: 'text', text: `card ${pan} and ${tok}` },
    { type: 'tool_result', content: [{ type: 'text', text: `nested ${tok}` }] },
    { type: 'image', url: 'x' },
  ]);
  assert.equal(arrRes.pansMasked, 1);
  assert.equal(arrRes.content[0].text.includes('411111******1111'), true);
  assert.equal(arrRes.content[0].text.includes(tok), false);
  assert.equal(arrRes.content[1].content[0].text.includes(tok), false);
});

test('lookupBin, lookupPhone, lookupDialPlan, and extractIOCs work deterministically', () => {
  const pan = '4111' + '1111'.repeat(3);
  const binRes = lookupBin(pan);
  assert.equal(binRes.query_masked, '411111******1111');
  assert.equal(binRes.luhn_valid, true);

  const dp = lookupDialPlan('US');
  assert.equal(dp.found, true);
  assert.equal(dp.plan.iso, 'US');

  const ph = lookupPhone('+12025550143');
  assert.equal(ph.found, true);
  assert.equal(ph.valid_length, true);

  const iocs = extractIOCs('Advisory CVE-2026-4102 at https://portal.example.org/p and sha ' + 'a'.repeat(64));
  assert.deepEqual(iocs.cves, ['CVE-2026-4102']);
  assert.deepEqual(iocs.defanged_urls, ['hxxps://portal.example.org/p']);
  assert.equal(iocs.sha256.length, 1);

  const tools = [];
  apply({ tools: { register: (t) => tools.push(t) } });
  assert.equal(tools.length, 3);
  assert.ok(tools.some((t) => t.name === 'arxloit_security_tools'));

  // Cordis strict Proxy context throws if ctx.tools is touched without ctx.inject(['tools'], ...)
  const strictTools = [];
  const strictCtx = new Proxy(
    {
      inject(deps, fn) {
        assert.deepEqual(deps, ['tools']);
        fn({ tools: { register: (t) => strictTools.push(t) } });
      },
    },
    {
      get(target, prop, receiver) {
        if (prop === 'tools') {
          throw new Error('cannot get property "tools" without inject');
        }
        return Reflect.get(target, prop, receiver);
      },
    },
  );
  apply(strictCtx);
  assert.equal(strictTools.length, 3);
});
