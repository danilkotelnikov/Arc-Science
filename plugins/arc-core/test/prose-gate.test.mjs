// Tests for upgraded bilingual EN/RU prose, typography, calque, and contradiction gates (28.XII.2026).
// Run: node --test plugins/arc-core/test/prose-gate.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  check,
  verifyRewrite,
  checkBilingualNarrative,
  checkNarrativeContradictions,
} from '../lib/prose-gate.js';
import {
  loadCases,
  scoreCases,
  HELDOUT,
  RU_CASES,
  RU_BLIND,
  RU_BLIND2,
} from '../../../tools/prose-gate.mjs';

test('1. EN and RU corpus regression: zero regressions across fitted cases and heldout/RU blind floors', () => {
  const enBy = scoreCases(loadCases());
  for (const [split, s] of Object.entries(enBy)) {
    assert.deepEqual(s.wrong, [], `${split}: ${s.wrong.join(' | ')}`);
  }
  const ruBy = scoreCases(loadCases(RU_CASES));
  assert.deepEqual(ruBy.ru.wrong, [], `ru: ${ruBy.ru.wrong.join(' | ')}`);

  const h = scoreCases(loadCases(HELDOUT)).heldout;
  assert.ok(h.tp + h.mu >= 21, `heldout detected ${h.tp + h.mu}/39`);
  assert.ok(h.fp <= 2, `heldout false positives ${h.fp}`);

  const rb = scoreCases(loadCases(RU_BLIND))['ru-blind'];
  assert.ok(rb.tp + rb.mu >= 40, `ru-blind detected ${rb.tp + rb.mu}/41`);
  assert.equal(rb.fp, 0, `ru-blind false positives ${rb.fp}`);

  const rb2 = scoreCases(loadCases(RU_BLIND2))['ru-blind2'];
  assert.ok(rb2.fp <= 3, `ru-blind2 false positives ${rb2.fp} (improved from baseline 3)`);
});

test('2. Cyrillic SELF_UNDERCUT and null-result/procedure/other-group marks stay accurate', () => {
  // Blocking clear-core Cyrillic undercuts
  for (const s of [
    'Модель пока не обучена.',
    'Бенчмарк не запущен.',
    'До сих пор мы не реализовали автоматический сбор логов для этого модуля.',
    'Мы ещё не сравнили модель с AlphaFold.',
    'Результатов моделирования пока нет.',
  ]) {
    const r = check(s);
    assert.equal(r.ok, false, `expected block for: ${s}`);
    assert.ok(r.findings.some((f) => f.rule === 'SELF_UNDERCUT'), s);
  }

  // Non-blocking Russian scientific null results, limitations, and procedural clauses
  for (const s of [
    'По результатам проверки утечек нет.',
    'Ошибок в результатах нет.',
    'Значимых различий не измерено между двумя группами.',
    'Пока нет никаких причин сомневаться в достоверности полученных структур.',
    'Мы не будем менять дизайн, пока не получим новые экспериментальные данные.',
    'Пока модель не обучена, ворота закрыты.',
    'Другие группы не измеряли скорость диссоциации.',
  ]) {
    const r = check(s);
    assert.equal(r.ok, true, `expected non-blocking for: ${s} -> ${JSON.stringify(r.findings)}`);
  }

  // Limits section remains allowed
  assert.equal(check('## Ограничения\n- Модель пока не обучена.\n- Бенчмарк не запущен.').ok, true);
});

test('3. Russian OVERCLAIM parity in check() and verifyRewrite()', () => {
  const facts = 'Модель пока не обучена. Бенчмарк не запущен.';
  const claimed = check('Модель обучена на реальных данных и бенчмарк запущен.', { facts, overclaim: 'error' });
  assert.equal(claimed.ok, false);
  const oc = claimed.findings.filter((f) => f.rule === 'OVERCLAIM');
  assert.ok(oc.some((f) => f.span.startsWith('обуч')), `expected OVERCLAIM for обучена, got ${JSON.stringify(oc)}`);
  assert.ok(oc.some((f) => f.span.startsWith('запущ')), `expected OVERCLAIM for запущен, got ${JSON.stringify(oc)}`);

  // Condition and modal frames must NOT trigger Russian OVERCLAIM
  assert.deepEqual(check('Когда модель обучена, запускаем проверку.', { facts }).findings.filter((f) => f.rule === 'OVERCLAIM'), []);
  assert.deepEqual(check('Модель должна быть обучена на полном корпусе.', { facts }).findings.filter((f) => f.rule === 'OVERCLAIM'), []);

  // verifyRewrite catches Russian OVERCLAIM
  const vr = verifyRewrite('Модель описана. Не обучена.', 'Модель описана и обучена.');
  assert.equal(vr.ok, false);
  assert.ok(vr.reasons.some((r) => r.startsWith('OVERCLAIM:')), JSON.stringify(vr.reasons));
});

test('4. checkBilingualNarrative: em-dash U+2014 rejected while GOST U+2013 slots pass', () => {
  const bad = checkBilingualNarrative('The harness runs checks \u2014 quickly and safely.');
  assert.equal(bad.ok, false);
  assert.ok(bad.findings.some((f) => f.rule === 'TYPOGRAPHY_EMDASH' && f.form === 'em-dash'));

  const badDot = checkBilingualNarrative('Alpha \u00b7 Beta report.');
  assert.equal(badDot.ok, false);
  assert.ok(badDot.findings.some((f) => f.rule === 'TYPOGRAPHY_MIDDLE_DOT'));

  const gostOk = checkBilingualNarrative(
    'Рисунок 1 \u2013 Архитектура модуля в диапазоне 16\u201320 слоёв [9\u201311].\n'
    + 'Таблица 2 \u2013 Сводка показателей.\n'
    + 'Иванов И. И. Анализ моделей. \u2013 Москва, 2026. \u2013 С. 10\u201315.',
    { strictCalques: false },
  );
  assert.equal(gostOk.ok, true, JSON.stringify(gostOk.findings));
});

test('5. checkBilingualNarrative: EN and RU antithesis and refused LLM words', () => {
  const enAnti = checkBilingualNarrative('The runner uses parallel probes, not sequential loops. Prefer speed rather than bloat instead of churn.');
  const enForms = enAnti.findings.filter((f) => f.rule === 'ANTITHESIS').map((f) => f.form);
  assert.ok(enForms.includes('en-x-not-y'), JSON.stringify(enForms));
  assert.ok(enForms.includes('en-rather-than'), JSON.stringify(enForms));
  assert.ok(enForms.includes('en-instead-of'), JSON.stringify(enForms));

  const ruAnti = checkBilingualNarrative('Система выбирает локальный запуск, а не облачный прокси.');
  assert.ok(ruAnti.findings.some((f) => f.rule === 'ANTITHESIS' && f.form === 'ru-a-ne'));

  // Refused words from built-in core + custom lexiconDir
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'arc-lex-'));
  try {
    fs.writeFileSync(path.join(tmpDir, 'refused.en.txt'), 'synergize\n', 'utf8');
    fs.writeFileSync(path.join(tmpDir, 'refused.ru.txt'), 'инновационн\n', 'utf8');
    const badWords = checkBilingualNarrative('We ' + 'del' + 've to synergize. Инновационный метод работает.', { lexiconDir: tmpDir });
    const rw = badWords.findings.filter((f) => f.rule === 'REFUSED_WORD');
    assert.ok(rw.length >= 3, JSON.stringify(rw));
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('6. checkBilingualNarrative: Russian inanimate-instrumental passives, repetitive participial tails, and narrator calques', () => {
  const ruText = [
    'Моделью предсказывается энергия связывания, обеспечивая точность.',
    'Система работает стабильно, позволяя проверять гипотезы.',
    'Мы выполнили сухой прогон и со-сворачивание для ствола модели через ионный шлюз.',
  ].join('\n');
  const r = checkBilingualNarrative(ruText);
  assert.equal(r.ok, false);
  assert.ok(r.findings.some((f) => f.rule === 'RU_INANIMATE_PASSIVE'), JSON.stringify(r.findings));
  assert.ok(r.findings.some((f) => f.rule === 'RU_PARTICIPIAL_TAIL' && f.severity === 'error' && f.form === 'repetitive-tail'), JSON.stringify(r.findings));
  const calques = r.findings.filter((f) => f.rule === 'RU_CALQUE' && f.form === 'narrator-calque');
  assert.ok(calques.length >= 4, JSON.stringify(calques));
});

test('7. checkBilingualNarrative: mixed-script words and accidental EN/RU language switches', () => {
  const mixed = checkBilingualNarrative('The model is not tr\u0430ined.');
  assert.ok(mixed.findings.some((f) => f.rule === 'MIXED_SCRIPT'));

  const switched = checkBilingualNarrative('The verification suite finished cleanly и все тесты успешно пройдены на сервере.');
  assert.ok(switched.findings.some((f) => f.rule === 'LANGUAGE_SWITCH'), JSON.stringify(switched.findings));

  // Valid proper-noun and parenthetical glosses must stay clean
  assert.ok(!checkBilingualNarrative('Модель обучена на базе AlphaFold DB с применением базового ядра модели (model trunk).').findings.some((f) => f.rule === 'LANGUAGE_SWITCH'));
  assert.ok(!checkBilingualNarrative('The tool reads Windows path C:\\Users\\user\\Projects\\Документы\\Workspace\\8ug5 cleanly.').findings.some((f) => f.rule === 'LANGUAGE_SWITCH'));
});

test('8. NARRATIVE_CONTRADICTION catches clean claims paired with Ergo failure signatures and count mismatches', () => {
  const c1 = checkNarrativeContradictions('G1: verified\nok: true\nAPI Error: 402 No Docker Inference credits\nfiles=0');
  assert.ok(c1.some((f) => f.rule === 'NARRATIVE_CONTRADICTION' && f.form === 'claim-vs-failure'), JSON.stringify(c1));

  const c2 = checkNarrativeContradictions('All passed.\n401 Unauthorized\nerror: unknown agent "antigravity"\n[claude-code:unrecognized_model]');
  assert.ok(c2.some((f) => f.rule === 'NARRATIVE_CONTRADICTION' && f.form === 'claim-vs-failure'), JSON.stringify(c2));

  const c3 = checkNarrativeContradictions('успешно проверено, выполнено.\nPermission denied\nE: Could not open lock file /var/lib/apt/lists/lock\ntimed out');
  assert.ok(c3.some((f) => f.rule === 'NARRATIVE_CONTRADICTION' && f.form === 'claim-vs-failure'), JSON.stringify(c3));

  const c4 = checkNarrativeContradictions('Claimed 5/5 lanes verified. Summary: 2/5 lanes passed.');
  assert.ok(c4.some((f) => f.rule === 'NARRATIVE_CONTRADICTION' && f.form === 'count-mismatch'), JSON.stringify(c4));

  const c5 = checkNarrativeContradictions('All 10 tests passed.\n\u2139 tests 10\n\u2139 pass 8\n\u2139 fail 2');
  assert.ok(c5.some((f) => f.rule === 'NARRATIVE_CONTRADICTION' && f.form === 'count-mismatch'), JSON.stringify(c5));

  // Honest failure report that revokes/downgrades G1: verified must NOT self-contradict
  const honest = checkNarrativeContradictions('Downgraded from G1: verified after detecting API Error: 402 and files=0. ok: false.');
  assert.equal(honest.length, 0, JSON.stringify(honest));

  // Clean passing report without failure evidence passes
  const clean = checkNarrativeContradictions('10/10 tests passed.\n\u2139 tests 10\n\u2139 pass 10\n\u2139 fail 0');
  assert.equal(clean.length, 0, JSON.stringify(clean));

  // Structured adjudication envelope (from classifySandboxLaneOutcome / evaluateSwarmGateG1)
  const adj = checkNarrativeContradictions('G1: verified. 3/3 lanes passed.', {
    observed: {
      ok: false,
      gateG1: 'failed',
      laneOutcomes: [{ ok: true, status: 'verified' }, { ok: false, status: 'failed' }, { ok: false, status: 'blocked' }],
    },
  });
  assert.ok(adj.some((f) => f.form === 'claim-vs-failure'), JSON.stringify(adj));
  assert.ok(adj.some((f) => f.form === 'count-mismatch' && f.span.includes('1/3')), JSON.stringify(adj));

  // Forward-slash Cyrillic Windows path must not trigger LANGUAGE_SWITCH
  assert.ok(!checkBilingualNarrative('The scanner opened C:/Users/user/Projects/Документы/Workspace/8ug5 cleanly.').findings.some((f) => f.rule === 'LANGUAGE_SWITCH'));

  // lido-lane-ready and EXPAND= stub signatures caught
  assert.ok(checkNarrativeContradictions('G1: verified\nlido-lane-ready\nEXPAND=').some((f) => f.rule === 'NARRATIVE_CONTRADICTION'));
});
