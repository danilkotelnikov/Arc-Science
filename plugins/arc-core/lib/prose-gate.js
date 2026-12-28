// arc-core prose gate (2026-11-18). One deterministic check for text that speaks for the author.
//
// SELF_UNDERCUT  a sentence announces what the author has not done:
//                "... the evidence and what has not been done.", "Not trained.", "No simulation outcome yet."
//                Two bands (the owner's decision, 18.XI.2026: "Yes, mark them"). Only the clear core blocks: the author or the project as
//                the subject of unfinished work, or a bare status fragment. A match outside that core, and every match of
//                a null-result, other-group or property exception, is UNSURE_ABSENCE: a mark for a reader that never blocks,
//                and that no repair or rewrite removes. A word exception leaks (L013); a mark keeps the leak visible.
// OVERCLAIM      a sentence states as done what the given facts deny. It keeps a repair honest: a rewrite
//                that removes "Not trained." must not turn into "the trained model".
//
// The gate returns where the fault is, the sentence it saw and a sentence that is allowed. A repair loop needs
// all three (Ray and Goyal, arXiv:2607.14167, July 2026). A model judge can advise below this check; it never
// decides (design judgement, after Shaib et al., arXiv:2509.19163: model judges agreed with human labels at chance).
//
// SPEC is the one specification. Another implementation (Rust, Python) reads these lines and must pass
// test/prose-gate.cases.txt. English only: Russian needs its own lists.

import { stripProseCodeAndUrls, isGostStructuralLine, isGostRangeAt, loadSharedLexicon } from './prose-voice.js';

export const SPEC = `
neg_adv     not never
neg_det     no nothing nobody none
filler      been yet even fully actually really still ever being
aux         is are was were has have had be
work_part   done built trained tested run started finished completed measured validated verified implemented published released benchmarked evaluated simulated executed demonstrated reported produced recorded
work_noun   result results outcome outcomes benchmark benchmarks
absent_adj  missing open undone unfinished outstanding left incomplete unavailable
perfect     has have had
percept     seen met encountered observed faced heard known needed
not_part    been even seven often open hidden given taken eleven dozen golden broken changed increased decreased declined risen grown fallen happened occurred wooden molten woollen silken earthen sunken drunken rotten sudden barren linen garden burden maiden token
status_now  yet currently presently
lack_verb   lack lacks lacked lacking
await_verb  await awaits awaited awaiting
have_verb   include includes support supports provide provides offer offers cover covers handle handles exist exists
open_next   source access science data to for
un_part     untrained untested unbuilt unverified unvalidated unfinished unpublished unmeasured unimplemented unproven
only_part   planned designed derived proposed
only_noun   design plan proposal sketch draft prototype concept idea outline stub placeholder mock-up
rule_cond   before until unless without when if while once after
rel_front   that which who whose if when unless until whether
limits_head limits limitations limitation caveats caveat ограничения ограничение оговорки пределы
modal       to will would can could should must may might shall
bare_part   run
past_aux    has have had was were
adverse     harmed crashed failed lost injured damaged leaked breached compromised exposed infected killed corrupted hurt
adverse_noun error errors bug bugs incident incidents failure failures crash crashes complaint complaints breach breaches leak leaks death deaths
artifact    model models network networks weights checkpoint checkpoints version versions prototype prototypes pipeline pipelines system systems tool tools code design designs method methods baseline baselines module modules component components release releases feature features engine server dataset datasets claim claims
sure_form   not-done none-done no-result not-yet un-done done-nothing yet-to-be still-to-do
ru_fill     был была было были ещё еще так и ни разу конца
ru_work     обуч провер протестир тестир запуск запуст запущ провод провед измер реализ постро выполн оцен валидир опублик публик сравн собр внедр заверш разработ созда рассчит смоделир моделир сдела отлаж
ru_adverse  ошиб утеч сбо сомнен сомнева проблем инцидент жалоб уязвим
ru_null_noun побочн эффект различи отличи изменен сигнал токсичн корреляц взаимодейств реакц признак мутац улучшен ухудшен нарушен отклон
ru_observe  обнаруж выявл найде установ наблюд зафиксир отмеч
ru_modal    нужно необходимо следует предстоит должна должно должны должен может могут
present_aux is are
null_noun   adverse event events effect effects difference differences change changes signal signals toxicity association associations correlation correlations interaction interactions reaction reactions sign signs mutation mutations increase decrease improvement improvements
other_actor groups studies labs teams competitors others literature researchers investigators papers
observe_part reported observed found detected measured seen noted recorded
outcome_part observed detected found seen noted
time_word   yet ever even still
other_mark  other earlier previous prior another
first_person we our us i my ours
own_word    project projects what
ru_first    мы наш наша наше наши нашего нашей нашем нашим нашими наших нам нас нами я мне меня мной мой моя моё мое мои
ru_artifact модел нейросет веса весов чекпоинт верси прототип конвейер пайплайн систем инструмент код дизайн метод модул компонент релиз функци движок движк сервер датасет набор утвержден проект
ru_other    друг предыдущ прежн ранн
homoglyph   аa еe оo рp сc уy хx іi јj ѕs кk ԁd ӏl οo αa εe ιi κk νv ρp τt υu χx
latin_fold  àa áa âa ãa äa åa çc èe ée êe ëe ìi íi îi ïi ñn òo óo ôo õo öo ùu úu ûu üu ýy ÿy āa ăa ąa ćc ĉc ċc čc ďd ēe ĕe ėe ęe ěe ĝg ğg ġg ģg ĥh ĩi īi ĭi įi ĵj ķk ĺl ļl ľl ńn ņn ňn ōo ŏo őo ŕr ŗr řr śs ŝs şs šs ţt ťt ũu ūu ŭu ůu űu ųu ŵw ŷy źz żz žz ơo ưu ǎa ǐi ǒo ǔu ǖu ǘu ǚu ǜu ǟa ǡa ǧg ǩk ǫo ǭo ǰj ǵg ǹn ǻa ȁa ȃa ȅe ȇe ȉi ȋi ȍo ȏo ȑr ȓr ȕu ȗu șs țt ȟh ȧa ȩe ȫo ȭo ȯo ȱo ȳy øo đd łl ħh ıi ŧt ƀb
ru_done_end н на но ны ён ена ено ены ли ла ло лся лась лось лись
ru_now      пока ещё еще
ru_absent   нет отсутствует отсутствуют отсутствие отсутствуют
ru_result   результат бенчмарк сравнени валидаци эксперимент измерени публикаци оценк проверк тестировани обучени
ru_only     только лишь
ru_plan     проект план замысел набросок концепц черновик прототип эскиз
ru_cond     если когда пока до после перед прежде без
ru_rel      который которая которое которые которых которой которым чтобы
prep        of on in for with from at by across under over about into within than
stop       that this with from have been were they their there which what when will would could should also only into over under more most than then them these those each every some such very much many about after before does make made
weights     SELF_UNDERCUT=3 OVERCLAIM=5 MIXED_SCRIPT=3 TYPOGRAPHY_EMDASH=2 TYPOGRAPHY_MIDDLE_DOT=2 ANTITHESIS=2 REFUSED_WORD=2 RU_INANIMATE_PASSIVE=2 RU_PARTICIPIAL_TAIL=1 RU_CALQUE=2 LANGUAGE_SWITCH=2 NARRATIVE_CONTRADICTION=5
`;

function parseSpec(spec) {
  const out = {};
  for (const line of spec.split('\n')) {
    const parts = line.trim().split(/\s+/).filter(Boolean);
    if (parts.length < 2 || parts[0].startsWith('#')) continue;
    out[parts[0]] = new Set(parts.slice(1));
  }
  return out;
}

const L = parseSpec(SPEC);
const WEIGHTS = Object.fromEntries([...L.weights].map((kv) => { const [k, v] = kv.split('='); return [k, Number(v)]; }));
export const ALLOWED_HINT = 'State what exists and what comes next. Put a limit beside the claim that it limits, with its reason, or in the limits section.';
export const MARK_HINT = 'A reader decides. Keep it when it states a result, a property or the work of others; rewrite it when it announces work of the author that is not done.';

const WORD = /[a-z]+(?:[-'][a-z]+)*|\d+(?:[.,]\d+)*%?/g;
const SENTENCE_END = /(?<=[.!?;:])\s+/;
const MAX_HITS = 12;   // findings per sentence; more says nothing new and costs time on hostile text
const isPart = (w) => Boolean(w) && (L.work_part.has(w) || (/(?:ed|en)$/.test(w) && w.length > 4 && !L.not_part.has(w)));

// A word that mixes Latin and Cyrillic letters takes the Latin look-alike of each Cyrillic letter, so a homoglyph cannot
// hide an English word from the rules (F100). Each pair keeps the length, so places in the sentence stay right.
const HOMO = new Map([...L.homoglyph].map((p) => [p[0], p[1]]));
const RUN = /[a-zа-яёіјѕԁӏ]+/g;
const isMixed = (w) => /[a-z]/.test(w) && /[а-яёіјѕԁӏ]/.test(w);
// A Greek look-alike inside a Latin word ("nοt" with an omicron) is folded for reading too. It is no MIXED_SCRIPT error:
// TNFα and IFNγ are honest words in science text (review of PR 35).
const RUN_FOLD = /[a-zа-яёіјѕԁӏα-ω]+/g;
const foldMixed = (lower) => lower.replace(RUN_FOLD, (w) => (/[a-z]/.test(w) && /[а-яёіјѕԁӏα-ω]/.test(w) ? [...w].map((c) => HOMO.get(c) || c).join('') : w));
const mixedWords = (sentence) => (sentence.toLowerCase().match(RUN) || []).filter(isMixed);
// An accent, an invisible character or a combining mark does not split a Latin word ("nôt", "no&#8203;t", "o" + U+0302):
// invisible characters go, a precomposed Latin letter takes its base letter from latin_fold (one table for JS and Rust,
// since Rust has no Unicode normalisation), and combining marks after a Latin letter go (review of PR 35). A mark after
// a Cyrillic letter stays, so "й" keeps its breve.
const INVISIBLE = /[­͏؜ᅟᅠ឴឵᠋-᠏​-‏‪-‮⁠-⁤⁦-⁯ㅤ﻿ﾠ]/g;
const LATIN_FOLD = new Map([...L.latin_fold].map((p) => [p[0], p[1]]));
const MARKS_AFTER_LATIN = /([a-z])[̀-ͯ᪰-᫿᷀-᷿⃐-⃿︠-︯]+/g;
const foldLatin = (lower) => lower.replace(INVISIBLE, '').replace(/[À-ɏ]/g, (c) => LATIN_FOLD.get(c) || c).replace(MARKS_AFTER_LATIN, '$1');

// The token indexes that open a clause after punctuation: "Tested on Windows, not on Linux" opens a clause at "not".
const CLAUSE_MARK = /[,;:()–—]/;
function opensOf(lower, words, at) {
  const opens = new Set();
  for (let j = 1; j < words.length; j += 1) if (CLAUSE_MARK.test(lower.slice(at[j - 1] + words[j - 1].length, at[j]))) opens.add(j);
  return opens;
}

// The clause start of every token and running counts of word kinds, built in one pass. clauseStart(a) and count(kind, s, a)
// then cost O(1), so a sentence stays linear however long its clause is (review of PR 36: a 30,000-word clause took seconds).
// opensAt(k) says that a clause opens at token k, after punctuation or after a conjunction.
function clauseIndex(t, opensAt, kinds) {
  const start = new Int32Array(t.length + 1);
  const run = Object.fromEntries(Object.keys(kinds).map((name) => [name, new Int32Array(t.length + 1)]));
  for (let k = 0; k <= t.length; k += 1) {
    start[k] = k === 0 || opensAt(k) ? k : start[k - 1];
    if (k < t.length) for (const [name, test] of Object.entries(kinds)) run[name][k + 1] = run[name][k] + (test(t[k]) ? 1 : 0);
  }
  return { clauseStart: (a) => (a > 0 && a <= t.length ? start[a] : a), count: (name, s, a) => run[name][a] - run[name][s] };
}

function tokensOf(sentence) {
  const cased = sentence.toLowerCase().replace(/’/g, "'");
  const latin = foldLatin(cased);
  const folded = foldMixed(latin);
  const lower = folded.replace(/\bcannot\b/g, 'can not').replace(/n't\b/g, ' not');
  const words = [];
  const at = [];
  for (const m of lower.matchAll(WORD)) { words.push(m[0]); at.push(m.index); }
  // Each step is checked on its own: a removal in one step must not cancel an insertion in another.
  return { words, at, opens: opensOf(lower, words, at), shifted: cased.length !== sentence.length || latin.length !== cased.length || lower.length !== folded.length };
}

// A hit blocks when it is in the clear core; any other hit is a mark. `why` names the reason for a mark.
const CONJ = new Set(['and', 'but', 'while', 'whereas', 'so', 'because', 'although', 'though']);
// The marks of the exceptions (scope item 2): a rewrite keeps the clause of such a mark. A 'subject' mark may be an undercut.
const HELD = new Set(['null-result', 'other-group', 'property', 'procedure', 'restriction']);
const isBlock = (h) => h.band === 'block';
const isMark = (h) => h.band === 'mark';
// Collect hits in two bands. A block hit replaces the marks it overlaps; marks never use up the cap of the blocks.
function collector(core) {
  const out = [];
  let blocks = 0;
  let marks = 0;
  // exc: the exception that makes a mark; soft: the reason when only the subject keeps a hit out of the core; from: the
  // first token of the clause of the hit, so a rewrite can be held to the clause of a mark
  const push = (form, a, b, exc, soft = null, from = a) => {
    const band = exc ? 'mark' : core(a, b) ? 'block' : 'mark';
    const why = exc || (band === 'mark' ? soft || 'subject' : null);
    if (band === 'block' ? blocks >= MAX_HITS : marks >= MAX_HITS) return;   // the caps keep the cost linear on hostile text (F091)
    const over = out.filter((h) => a <= h.b && b >= h.a);
    if (over.some(isBlock) || (band === 'mark' && over.length)) return;
    for (const h of over) { out.splice(out.indexOf(h), 1); marks -= 1; }
    out.push({ form, a, b, band, why, from });
    if (band === 'block') blocks += 1; else marks += 1;
  };
  return { out, push, full: () => blocks >= MAX_HITS };
}

// Every place in one sentence where the author may announce work that is not done. Token indexes, both ends inclusive.
// Each hit carries its band: 'block' for the clear core, 'mark' for the rest, with `why` naming the reason for a mark.
function undercuts(t, opens = new Set()) {
  const has = (set, i) => i >= 0 && i < t.length && set.has(t[i]);
  const skip = (i, max) => { let k = i; let n = 0; while (n < max && has(L.filler, k)) { k += 1; n += 1; } return k; };
  // "No model is trained before the split is frozen" states a procedure. It is no status.
  const condAfter = (end) => { for (let k = end + 1; k <= end + 4 && k < t.length && !opens.has(k); k += 1) if (L.rule_cond.has(t[k])) return true; return false; };
  // "A claim that is not tested stays on the lowest rung" restricts a noun. It is no status.
  const relBefore = (start) => { for (let k = start - 1; k >= start - 3 && k >= 0; k -= 1) if (L.rel_front.has(t[k])) return true; return false; };
  // "No errors have been reported", "the service has never crashed": a missing harm is a result, not missing work (F094)
  const adverseNear = (a, b) => { for (let k = Math.max(clauseStart(a), a - 5); k <= b; k += 1) if (L.adverse_noun.has(t[k])) return true; return false; };
  // A null result (F102): the head of the subject names an observation and the verb reports one. "No adverse events were
  // reported" and "no change in binding was measured" are results; "no toxicity assay has been run" (head: assay) and
  // "no changes have been tested" (verb: tested) announce missing work. The head is the last word before any preposition.
  // a preposition right after "no" belongs to the noun ("no in vivo effects"), so the cut starts at the second word
  const headOf = (words) => { const cut = words.findIndex((w, k) => k > 0 && L.prep.has(w)); const h = cut >= 0 ? words.slice(0, cut) : words; return h[h.length - 1]; };
  // "by us", "by our team" after a work verb make the missing measurement the authors' own (review wf_d9f77b04-4ab)
  const byUs = (k) => { for (let j = k + 1; j <= k + 4 && j < t.length - 1; j += 1) if (t[j] === 'by' && has(L.first_person, j + 1)) return true; return false; };
  const ourWork = (k) => !has(L.outcome_part, k) && byUs(k);
  // only "no" opens a null result; "none of the effects were measured" says the authors measured none of them
  const nullAfterNo = (i) => {
    if (t[i] !== 'no') return false;
    for (let a = i + 1; a <= i + 6 && a < t.length; a += 1) {
      if (!L.aux.has(t[a])) continue;
      const k = skip(a + 1, 1);
      return L.null_noun.has(headOf(t.slice(i + 1, a))) && has(L.observe_part, k) && !ourWork(k);
    }
    return false;
  };
  // After "not" the verb must report an outcome: "Adverse events were not observed" is a result; "Toxicity was not measured"
  // says a measurement was not made. "Reported" counts only for adverse events ("Adverse events were not reported").
  const outcome = (k, a, b) => has(L.outcome_part, k) || (t[k] === 'reported' && [a, b].some((x) => t[x] === 'adverse' || has(L.adverse_noun, x)));
  const nullBeforeNot = (i) => has(L.aux, i - 1) && L.null_noun.has(t[i - 2]) && outcome(skip(i + 1, 2), i - 2, i - 3) && !ourWork(skip(i + 1, 2));
  // Work of other people (F102), only in the active perfect: "Earlier groups have not measured the off-rate". A passive
  // ("studies have not been run", "studies were not run") names the authors' own missing work. A first-person word in the
  // determiner slot ("Our groups have not ...") makes the actor the authors.
  const afterNeg = (k) => { let j = k; while (has(L.time_word, j)) j += 1; return t[j]; };
  // The actor must be marked as other right before it ("other groups", "earlier studies") or be "others", and the noun phrase
  // must not open with a first-person word ("our earlier studies"). "Clinical studies", "our pilot studies" and "our two
  // teams" carry no marker, so they stay the authors'. A framing clause ("We note that other groups ...") does not count.
  const markedOther = (a) => (t[a] === 'others' && !has(L.first_person, a - 1))
    || (L.other_actor.has(t[a]) && has(L.other_mark, a - 1) && !has(L.first_person, a - 2));
  const otherActorNot = (i) => has(L.perfect, i - 1) && markedOther(i - 2) && afterNeg(i + 1) !== 'been';   // at "not"
  const otherActorAux = (i) => markedOther(i - 1) && afterNeg(i + 2) !== 'been';                             // at "have"
  // The clear core (the owner's decision, 18.XI.2026). The clause of the hit has no subject ("Not trained.", "Has not been run.",
  // ", not yet benchmarked."), or its subject is the author or the project: a first-person word, an artifact or work noun,
  // "project", or a free relative "what" ("... and what has not been done"). A subject marked as another group is no core.
  const bare = (w) => L.aux.has(w) || L.filler.has(w) || L.status_now.has(w);
  const { clauseStart, count } = clauseIndex(t, (k) => opens.has(k) || CONJ.has(t[k - 1]), {
    full: (w) => !bare(w),
    other: (w) => L.other_mark.has(w) || w === 'others',
    own: (w) => L.first_person.has(w) || L.artifact.has(w) || L.work_noun.has(w) || L.own_word.has(w),
  });
  const core = (a, b) => {
    const s = clauseStart(a);
    if (!count('full', s, a)) return true;
    if (count('other', s, a)) return false;
    if (count('own', s, a)) return true;
    return byUs(b) || (L.un_part.has(t[a]) && [1, 2].some((n) => has(L.artifact, b + n)));   // "an untrained model"
  };
  const { out, push: add, full } = collector(core);
  // A procedure ("No model is trained before the split is frozen") and a restricted noun ("A claim that is not tested
  // stays on the lowest rung") state a property of the design: a mark.
  const push = (form, a, b, exc = null, soft = null) => add(form, a, b, exc || (condAfter(b) ? 'procedure' : relBefore(a) ? 'restriction' : null), soft, clauseStart(a));
  for (let i = 0; i < t.length && !full(); i += 1) {
    const w = t[i];
    if (L.neg_adv.has(w)) {                                   // not (yet) trained, never been run
      const k = skip(i + 1, 2);
      // "is never published", "is never run as root" promise a property in the present tense (F101); outside the core, a
      // present passive ("Calls are not recorded.") states a property too
      if (has(L.work_part, k)) {
        push('not-done', i, k, adverseNear(i, k) || nullBeforeNot(i) ? 'null-result' : w === 'never' && has(L.present_aux, i - 1) ? 'property' : otherActorNot(i) ? 'other-group' : null,
          has(L.present_aux, i - 1) ? 'property' : null);
      }
    }
    if (L.neg_det.has(w)) {                                   // nothing has been run, no model was trained; "nothing is executed remotely" is a property (F094)
      for (let j = i + 1; j <= i + 6 && j < t.length; j += 1) {
        if (!L.aux.has(t[j])) continue;
        const k = skip(j + 1, 1);
        if (has(L.work_part, k)) push('none-done', i, k, !L.past_aux.has(t[j]) ? 'property' : adverseNear(i, k) || nullAfterNo(i) ? 'null-result' : null);
        break;
      }
      if (w === 'no') {                                       // no simulation result, no outcome yet
        for (let j = i + 1; j <= i + 3 && j < t.length; j += 1) if (L.work_noun.has(t[j])) { push('no-result', i, j); break; }
      }
    }
    if (L.aux.has(w)) {                                       // have run nothing
      const k = skip(i + 1, 1);
      if (has(L.work_part, k) && has(L.neg_det, k + 1)) push('done-nothing', i, k + 1);
    }
    if (w === 'what' && (has(L.aux, i + 1) || t[i + 1] === 'remains' || t[i + 1] === 'stays')) {   // what is still missing
      let k = i + 2; let n = 0;
      while (n < 2 && (has(L.filler, k) || t[k] === 'to' || t[k] === 'be')) { k += 1; n += 1; }
      if (has(L.absent_adj, k) && !(t[k] === 'open' && has(L.open_next, k + 1))) push('what-missing', i, k);
    }
    if (w === 'only') {                                       // only planned, only a design, plan only
      if (has(L.only_part, i + 1)) push('only', i, i + 1);
      else if ((t[i + 1] === 'a' || t[i + 1] === 'an') && has(L.only_noun, i + 2)) push('only', i, i + 2);
      else if (i === t.length - 1 && has(L.only_noun, i - 1)) push('only', i - 1, i);
    }
    // untrained: as a status ("is untrained", "Untrained.") or on a work thing ("an untrained model"); "the untrained eye" is no status (F094)
    // ...and at the end of a clause: "Linux and macOS untested.", "real store untested; ..." (seen in the benchmark of 18.XI.2026)
    if (L.un_part.has(w) && (has(L.aux, i - 1) || ['still', 'remains', 'remain'].includes(t[i - 1]) || t.length <= 2
      || i === t.length - 1 || ['and', 'but', 'so', 'while', 'yet', 'because'].includes(t[i + 1])
      || [1, 2].some((n) => has(L.artifact, i + n) || has(L.work_noun, i + n)))) push('un-done', i, i);
    if (L.perfect.has(w) && has(L.neg_adv, i + 1)) {          // have not finalized, has never been optimised: denied work in the perfect tense
      const k = skip(i + 2, 2);
      const nullPerfect = L.null_noun.has(t[i - 1]) && afterNeg(i + 2) === 'been' && outcome(k, i - 1, i - 2);   // "Adverse events have not been reported"
      if (isPart(t[k]) && !L.percept.has(t[k])) {
        push('not-done', i + 1, k, L.adverse.has(t[k]) || adverseNear(i, k) || nullPerfect ? 'null-result' : otherActorAux(i) ? 'other-group' : null);
      }
    }
    if (L.neg_det.has(w)) {                                   // no tests have been performed; with no prototype built
      for (let j = i + 1; j <= i + 7 && j < t.length - 2; j += 1) {
        if (L.perfect.has(t[j]) && t[j + 1] === 'been' && isPart(t[j + 2]) && !L.percept.has(t[j + 2])) {
          push('none-done', i, j + 2, L.adverse.has(t[j + 2]) || adverseNear(i, j + 2) || nullAfterNo(i) ? 'null-result' : null);
          break;
        }
      }
      if (w === 'no') for (let j = i + 1; j <= i + 4 && j < t.length; j += 1) if (L.work_part.has(t[j]) && (j === t.length - 1 || L.status_now.has(t[j + 1]))) { push('none-done', i, j, nullAfterNo(i) ? 'null-result' : null); break; }
    }
    // does not yet support, not available so far: a status, with its time word; a null result or other people's work is a mark (F102)
    if (L.neg_adv.has(w) || L.neg_det.has(w) || w === 'cannot') {
      const otherOrNull = L.neg_adv.has(w) ? (nullBeforeNot(i) ? 'null-result' : otherActorNot(i) ? 'other-group' : null) : w === 'no' && nullAfterNo(i) ? 'null-result' : null;
      for (let j = i + 1; j <= i + 7 && j < t.length; j += 1) {
        const pair = `${t[j]} ${t[j + 1]}`;
        const three = `${pair} ${t[j + 2]}`;
        if (L.status_now.has(t[j])) { push('not-yet', i, j, otherOrNull); break; }
        if (['so far', 'to date', 'for now'].includes(pair)) { push('not-yet', i, j + 1, otherOrNull); break; }
        if (['at this stage', 'at present'].includes(three) || pair === 'at present') { push('not-yet', i, j + 1, otherOrNull); break; }
      }
    }
    // we lack a benchmark, the module is still lacking tests; "mice lacking TNF" names a group (F094)
    if (L.lack_verb.has(w) && (w !== 'lacking' || has(L.aux, i - 1) || (t[i - 1] === 'still' && has(L.aux, i - 2)))) push('lacks', i, i);
    if (L.await_verb.has(w)) {                                // awaits stress testing, await cluster execution
      for (let j = i + 1; j <= i + 4 && j < t.length; j += 1) if (/(ion|ing|ment|review|results|data|compute|cluster|approval|funding)$/.test(t[j])) { push('awaits', i, j); break; }
    }
    if (w === 'pending' && (i === t.length - 1 || has(L.aux, i - 1) || t[i - 1] === 'still' || t[i - 1] === 'remains')) push('pending', i, i);
    if (w === 'work' && t[i + 1] === 'in' && t[i + 2] === 'progress') push('in-progress', i, i + 2);
    // at an early stage (of work); "early stage breast cancer" is a class (F094)
    if (w === 'early' && (t[i + 1] === 'stage' || t[i + 1] === 'stages') && (i + 2 >= t.length || has(L.prep, i + 2) || ['and', 'but', 'so'].includes(t[i + 2]))) push('early-stage', i, i + 1);
    if (w === 'still' && (t[i + 1] === 'need' || t[i + 1] === 'needs') && t[i + 2] === 'to') push('still-to-do', i, i + 2);
    if ((w === 'remains' || w === 'remain' || w === 'needs' || w === 'need') && t[i + 1] === 'to' && t[i + 2] === 'be' && isPart(t[i + 3])) push('still-to-do', i, i + 3);
    if ((w === 'yet' || w === 'still' || w === 'remains' || w === 'remain') && t[i + 1] === 'to' && t[i + 2] === 'be' && has(L.work_part, i + 3)) push('yet-to-be', i, i + 3);
    if (w === 'yet' && t[i + 1] === 'to') push('yet-to', i, i + 1);                       // has yet to optimise; after yet-to-be, which names the work
  }
  return out;
}

// ---- Russian. A sentence with a Cyrillic letter takes this path. Its own lists live in the ru_ lines of SPEC.
const CYR = /[а-яё]/i;
const WORD_RU = /[а-яёa-z0-9]+(?:-[а-яёa-z0-9]+)*/g;
export const ALLOWED_HINT_RU = 'Скажите, что есть и что будет дальше. Ограничение поставьте рядом с утверждением, которое оно ограничивает, или в раздел ограничений.';
const startsWithAny = (w, set) => Boolean(w) && [...set].some((s) => w.startsWith(s));
const endsWithAny = (w, set) => Boolean(w) && [...set].some((s) => w.endsWith(s));

function tokensRu(sentence) {
  const cased = sentence.toLowerCase();
  const lower = foldLatin(cased);
  const words = [];
  const at = [];
  for (const m of lower.matchAll(WORD_RU)) { words.push(m[0]); at.push(m.index); }
  return { words, at, opens: opensOf(lower, words, at), shifted: cased.length !== sentence.length || lower.length !== cased.length };
}

// "Модель пока не обучена", "Ничего не запускали", "Результатов пока нет", "Это только проект", "Нам предстоит обучить".
// "Пока модель не обучена, ..." is a condition, and "модель, которая не обучена, ..." restricts a noun: both are marks.
const CONJ_RU = new Set(['и', 'но', 'а', 'однако']);
function undercutsRu(t, opens = new Set()) {
  const has = (set, i) => i >= 0 && i < t.length && set.has(t[i]);
  // The clear core, as in English: no subject before the hit, or a first-person word, an artifact or a work noun of the
  // project, or the free relative "то, что ..." ("... и то, что ещё не сделано"). A subject marked as other is no core.
  const { clauseStart, count } = clauseIndex(t, (k) => opens.has(k) || CONJ_RU.has(t[k - 1]), {
    full: (w) => !(L.ru_now.has(w) || L.ru_fill.has(w) || w === 'не' || w === 'нет'),
    other: (w) => startsWithAny(w, L.ru_other),
    own: (w) => L.ru_first.has(w) || startsWithAny(w, L.ru_artifact) || startsWithAny(w, L.ru_result),
  });
  const core = (a) => {
    const s = clauseStart(a);
    if (!count('full', s, a)) return true;
    if (count('other', s, a)) return false;
    if (t[s] === 'что' && t[s - 1] === 'то') return true;
    return count('own', s, a) > 0;
  };
  const { out, push: add, full } = collector(core);
  // "пока не" and "до сих пор", "до конца" mark a status; "пока модель не ...", "до заморозки" mark a condition
  const isCond = (k, i) => has(L.ru_cond, k) && !(t[k] === 'пока' && (k === i - 1 || t[k + 1] === 'не' || t[k + 1] === 'нет'))
    && !(t[k] === 'до' && (t[k + 1] === 'сих' || t[k + 1] === 'конца'));
  const condNear = (a, b) => {
    for (let k = Math.max(0, a - 3); k < a; k += 1) if (isCond(k, a)) return true;
    for (let k = b + 1; k <= b + 4 && k < t.length; k += 1) if (isCond(k, -1)) return true;
    return false;
  };
  const relBefore = (a) => { for (let k = Math.max(0, a - 3); k < a; k += 1) if (has(L.ru_rel, k)) return true; return false; };
  // Bounded 6-token lookback keeps runtime strictly O(n) on long single-clause inputs.
  const isRuAdv = (w) => Boolean(w) && startsWithAny(w, L.ru_adverse) && !w.startsWith('сбор');
  const isRuNullSubj = (w) => Boolean(w) && (isRuAdv(w) || startsWithAny(w, L.ru_null_noun));
  const nullNearRu = (a, b, isNotYetAbsent = false) => {
    const lo = Math.max(clauseStart(a), a - 6);
    if (isNotYetAbsent) {
      for (let k = lo; k <= Math.min(t.length - 1, b + 3); k += 1) if (isRuAdv(t[k])) return true;
      return false;
    }
    const verb = t[b] || '';
    if (!verb.startsWith('измер') && !startsWithAny(verb, L.ru_observe)) return false;
    for (let k = lo; k < a; k += 1) if (isRuNullSubj(t[k])) return true;
    return false;
  };
  const push = (form, a, b, exc = null) => {
    const soft = !exc && count('other', clauseStart(a), a) > 0 ? 'other-group' : null;
    add(form, a, b, exc || (condNear(a, b) ? 'procedure' : relBefore(a) ? 'restriction' : null), soft, clauseStart(a));
  };
  for (let i = 0; i < t.length && !full(); i += 1) {
    const w = t[i];
    if (has(L.ru_now, i) && (t[i + 1] === 'не' || t[i + 1] === 'нет')) {
      const subUntil = w === 'пока' && t[i + 1] === 'не' && opens.has(i) && !(startsWithAny(t[i + 2], L.ru_work) && endsWithAny(t[i + 2], L.ru_done_end));
      const exc = subUntil ? 'procedure' : (t[i + 1] === 'нет' && nullNearRu(i, i + 1, true)) ? 'null-result' : null;
      push('ru-not-yet', i, i + 1, exc);
    }
    if (w === 'до' && t[i + 1] === 'сих' && t[i + 2] === 'пор' && t[i + 3] === 'не') push('ru-not-yet', i, i + 3);
    if (w === 'не') {
      let k = i + 1; let n = 0;
      while (n < 3 && has(L.ru_fill, k)) { k += 1; n += 1; }
      if (startsWithAny(t[k], L.ru_work) && endsWithAny(t[k], L.ru_done_end)) push('ru-not-done', i, k, nullNearRu(i, k, false) ? 'null-result' : null);
    }
    // "Результатов нет" is missing work; "утечек нет", "нет сомнений" report an absent harm or doubt (F101): a mark
    if (has(L.ru_absent, i)) {
      const harm = [-3, -2, -1, 1, 2, 3].some((d) => startsWithAny(t[i + d], L.ru_adverse)) ? 'null-result' : null;
      for (let k = Math.max(0, i - 3); k <= i + 3 && k < t.length; k += 1) if (k !== i && startsWithAny(t[k], L.ru_result)) { push('ru-no-result', Math.min(i, k), Math.max(i, k), harm); break; }
    }
    if (has(L.ru_only, i) && [1, 2].some((n) => startsWithAny(t[i + n], L.ru_plan))) push('ru-only', i, i + ([1, 2].find((n) => startsWithAny(t[i + n], L.ru_plan))));
    if (w === 'предстоит') push('ru-yet-to', i, i);
  }
  return out;
}

// Every sentence takes the English rules on its Latin words, and a sentence with Cyrillic letters also takes the Russian
// rules. A Cyrillic letter or a Russian aside can add a finding; it can never remove one (F100).
function readSentence(sentence) {
  const en = tokensOf(sentence);
  const ru = CYR.test(sentence) ? tokensRu(sentence) : null;
  return { en, enHits: undercuts(en.words, en.opens), ru, ruHits: ru ? undercutsRu(ru.words, ru.opens) : [], words: ru ? ru.words.length : en.words.length };
}
// A heading names a section, and "Not yet supported" or "Untested platforms" may be an honest title: a hit in a heading is
// a mark for a reader, never a block (review of PR 35).
const toMark = (h) => (isBlock(h) ? { ...h, band: 'mark', why: 'heading' } : h);
const asTitle = (r, heading) => (heading ? { ...r, enHits: r.enHits.map(toMark), ruHits: r.ruHits.map(toMark) } : r);

// A sentence that may announce missing work and may state a scope: "does not include a visual interface", "no data exists".
// A script cannot tell the two apart, so the gate marks the sentence for a reader and does not block it.
function unsure(t) {
  for (let i = 0; i < t.length; i += 1) {
    if (!(L.neg_adv.has(t[i]) || t[i] === 'no')) continue;
    for (let j = i + 1; j <= i + 5 && j < t.length; j += 1) if (L.have_verb.has(t[j])) return { form: 'scope-or-gap', a: i, b: j };
  }
  return null;
}

// The work that the facts deny: the participle, and the head nouns of the clause that it denies. The head stops at the
// first preposition: "A real store of one million cards has not been measured" denies the store, not the cards (F088).
// An empty noun set ("Not trained.") denies the work for every subject.
// ponytail: clauses split at punctuation and conjunctions, with no grammar. A parser is the upgrade when a wrong mark appears.
const CLAUSE = /[,;:]\s+|\s(?:and|but|while|whereas|so)\s+/i;
// The participle that a denial names: "not trained" and "yet to be trained" name trained; "untrained" names it too (F096).
const DENIAL_FORMS = new Set(['not-done', 'none-done', 'done-nothing', 'un-done', 'yet-to-be', 'still-to-do']);
const deniedPart = (t, h) => {
  const span = t.slice(h.a, h.b + 1);
  const un = span.find((w) => L.un_part.has(w));
  if (un && L.work_part.has(un.slice(2))) return un.slice(2);
  return span.find((w) => L.work_part.has(w));
};
const headNouns = (words) => {
  const cut = words.findIndex((w) => L.prep.has(w));
  return (cut > 0 ? words.slice(0, cut) : words).filter((w) => w.length >= 4 && !L.stop.has(w) && !L.work_part.has(w) && !L.neg_det.has(w) && !L.filler.has(w) && !L.aux.has(w));
};
// The denials, grouped by their participle. At most MAX_DENIALS are read, so a long facts text costs little (F101). When
// one more denial follows, the map is marked `truncated` and check() reports it (review of PR 35): no denial goes unread
// without notice.
const MAX_DENIALS = 300;
function deniedBy(factsText) {
  const byPart = new Map();
  let n = 0;
  for (const sentence of String(factsText || '').split(/\n+/).flatMap((l) => l.split(SENTENCE_END))) {
    const before = [];   // head nouns of the clauses before this one, built once
    for (const clause of sentence.split(CLAUSE)) {
      const tok = tokensOf(clause);
      const t = tok.words;
      for (const h of undercuts(t, tok.opens)) {
        // a null result, other people's work, a property, a procedure or a restriction denies nothing; an unclear subject does
        if (!DENIAL_FORMS.has(h.form) || (h.why && h.why !== 'subject')) continue;
        const part = deniedPart(t, h);
        if (!part) continue;
        let nouns = headNouns(t.slice(0, h.form === 'un-done' ? h.a : h.b));
        if (h.form === 'un-done') nouns.push(...t.slice(h.b + 1, h.b + 3).filter((w) => L.artifact.has(w)));   // an untrained model
        // "The session, the seats and the engine are planned, not built": the subject stands in the clauses before
        if (!nouns.length) nouns = before;
        if (n >= MAX_DENIALS) { byPart.truncated = true; return byPart; }
        if (!byPart.has(part)) byPart.set(part, []);
        byPart.get(part).push(new Set(nouns));
        n += 1;
      }
      before.push(...headNouns(t));
    }
  }
  return byPart;
}

function overclaims(tok, sentence, hits, denied) {
  const out = [];
  const t = tok.words;
  if (!denied.size) return out;
  // A condition frame claims nothing: "once trained", "before any model is trained". The condition word must open the
  // clause of the work word, with no comma between them: "If anything, it is trained." is a claim (F097).
  const sameClause = (a, b, unsure) => (tok.shifted ? unsure : !/[,;:]/.test(sentence.slice(tok.at[a], tok.at[b])));
  const condFrame = (i) => L.rule_cond.has(t[i - 1])
    || (L.aux.has(t[i - 1]) && [2, 3, 4, 5].some((n) => L.rule_cond.has(t[i - n]) && sameClause(i - n, i, false)));
  for (let i = 0; i < t.length; i += 1) {
    if (hits.some((h) => i >= h.a && i <= h.b)) continue;
    // "still to run" names the work and claims nothing (F088)
    if (L.modal.has(t[i - 1]) || condFrame(i)) continue;
    const sets = denied.get(t[i]);
    if (!sets) continue;
    if (L.bare_part.has(t[i]) && ![1, 2].some((n) => L.aux.has(t[i - n]) || t[i - n] === 'been')) continue;   // "a benchmark run" is a noun
    if ([1, 2, 3].some((n) => L.neg_adv.has(t[i - n]) || L.neg_det.has(t[i - n]))) continue;
    // the denied object must stand in the clause of the work word: "tested on Windows 11, Linux and macOS untested"
    const near = [];
    for (let j = Math.max(0, i - 6); j <= Math.min(t.length - 1, i + 6); j += 1) if (sameClause(Math.min(i, j), Math.max(i, j), true)) near.push(t[j]);
    if (sets.some((nouns) => nouns.size === 0 || near.some((w) => nouns.has(w)))) out.push({ form: 'denied-by-facts', a: i, b: i });
  }
  return out;
}

// Russian OVERCLAIM parity: tracks denied ru_work stems + clause head-noun prefixes (first 5 Cyrillic chars).
const RU_WORK_STEMS = [...L.ru_work];
const RU_DENIAL_FORMS = new Set(['ru-not-done', 'ru-not-yet', 'ru-no-result']);
const RU_RESULT_WORK_MAP = new Map([
  ['обучени', 'обуч'],
  ['проверк', 'провер'],
  ['тестировани', 'тестир'],
  ['бенчмарк', 'запуст'],
  ['валидаци', 'валидир'],
  ['измерени', 'измер'],
  ['публикаци', 'публик'],
  ['оценк', 'оцен'],
  ['сравнени', 'сравн'],
]);
const ruWorkStem = (w) => (w ? RU_WORK_STEMS.find((s) => w.startsWith(s)) || null : null);
const ruNounKey = (w) => (w.length >= 5 ? w.slice(0, 5) : w);
const ruHeadNouns = (words) => words.filter((w) => w.length >= 4 && CYR.test(w)
  && !L.ru_fill.has(w) && !L.ru_now.has(w) && !L.ru_cond.has(w) && !L.ru_rel.has(w)
  && !L.ru_absent.has(w) && !L.ru_modal.has(w) && !L.ru_only.has(w)
  && w !== 'не' && w !== 'нет' && w !== 'быть' && w !== 'была' && w !== 'было' && w !== 'были'
  && !ruWorkStem(w)).map(ruNounKey);
const CLAUSE_RU = /[,;:]\s+|\s+(?:и|но|а|однако)\s+/i;

function deniedByRu(factsText) {
  const byStem = new Map();
  let n = 0;
  const raw = String(factsText || '');
  if (!CYR.test(raw)) return byStem;
  for (const sentence of raw.split(/\n+/).flatMap((l) => l.split(SENTENCE_END))) {
    if (!CYR.test(sentence)) continue;
    const before = [];
    for (const clause of sentence.split(CLAUSE_RU)) {
      const tok = tokensRu(clause);
      const t = tok.words;
      for (const h of undercutsRu(t, tok.opens)) {
        if (!RU_DENIAL_FORMS.has(h.form) || (h.why && h.why !== 'subject')) continue;
        const spanEnd = h.form === 'ru-not-yet' ? Math.min(t.length, h.b + 3) : h.b + 1;
        const span = t.slice(h.a, spanEnd);
        let stem = null;
        for (const w of span) {
          stem = ruWorkStem(w);
          if (stem) break;
        }
        if (!stem && h.form === 'ru-no-result') {
          for (const w of span) {
            for (const [pref, mapped] of RU_RESULT_WORK_MAP) {
              if (w.startsWith(pref)) { stem = mapped; break; }
            }
            if (stem) break;
          }
        }
        if (!stem) continue;
        let nouns = ruHeadNouns(t.slice(0, h.a));
        if (!nouns.length) nouns = ruHeadNouns(t.slice(h.b + 1));
        if (!nouns.length) nouns = before;
        if (n >= MAX_DENIALS) { byStem.truncated = true; return byStem; }
        if (!byStem.has(stem)) byStem.set(stem, []);
        byStem.get(stem).push(new Set(nouns));
        n += 1;
      }
      before.push(...ruHeadNouns(t));
    }
  }
  return byStem;
}

function overclaimsRu(tok, sentence, hits, deniedRu) {
  const out = [];
  if (!deniedRu.size) return out;
  const t = tok.words;
  const sameClause = (a, b, unsureFlag) => (tok.shifted ? unsureFlag : !/[,;:]/.test(sentence.slice(tok.at[a], tok.at[b])));
  for (let i = 0; i < t.length; i += 1) {
    if (hits.some((h) => i >= h.a && i <= h.b)) continue;
    const w = t[i];
    const stem = ruWorkStem(w);
    if (!stem || !endsWithAny(w, L.ru_done_end)) continue;
    const sets = deniedRu.get(stem);
    if (!sets) continue;
    if ([1, 2, 3].some((n) => ['не', 'нет', 'ни', 'пока'].includes(t[i - n]))) continue;
    if ([1, 2, 3].some((n) => L.ru_modal.has(t[i - n]) || (t[i - n] === 'быть' && L.ru_modal.has(t[i - n - 1])))) continue;
    if ([1, 2, 3, 4].some((n) => L.ru_cond.has(t[i - n]) && sameClause(i - n, i, false))) continue;
    const nearKeys = [];
    for (let j = Math.max(0, i - 6); j <= Math.min(t.length - 1, i + 6); j += 1) {
      if (j !== i && sameClause(Math.min(i, j), Math.max(i, j), true)) nearKeys.push(ruNounKey(t[j]));
    }
    if (sets.some((nouns) => nouns.size === 0 || nearKeys.some((k) => nouns.has(k)))) out.push({ form: 'denied-by-facts', a: i, b: i });
  }
  return out;
}

const spanText = (sentence, tok, h) => (tok.shifted ? tok.words.slice(h.a, h.b + 1).join(' ') : sentence.slice(tok.at[h.a], tok.at[h.b] + tok.words[h.b].length));

// One sentence without its undercut, or null when a writer is needed. A marked sentence is never cut or removed.
function repairSentence(sentence) {
  const ru = CYR.test(sentence) ? tokensRu(sentence) : null;
  const ruHits = ru ? undercutsRu(ru.words, ru.opens) : [];
  if (ruHits.some(isBlock)) return null;                            // Russian goes to a writer
  const tok = tokensOf(sentence);
  const all = undercuts(tok.words, tok.opens);
  const hits = all.filter(isBlock);
  if (!hits.length) return sentence;
  if (all.some(isMark) || ruHits.length || tok.shifted) return null;   // a writer decides; a rule removes no marked words
  const numbers = tok.words.some((w) => /\d/.test(w));
  const names = /[A-Z]/.test(sentence.trim().slice(1));             // TNF, GROMACS and a project name all keep a sentence (F095)
  const sure = hits.every((h) => L.sure_form.has(h.form));          // "we lack", "awaits", "pending" go to a writer
  if (tok.words.length <= 7 && !numbers && !names && sure) return '';   // a bare fragment: "Not trained."
  if (hits.length === 1 && (sure || hits[0].form === 'what-missing')) {   // a list tail: "..., the evidence and what has not been done."
    const h = hits[0];
    const head = sentence.slice(0, tok.at[h.a]);
    const cut = head.lastIndexOf(' and ');
    const between = cut < 0 ? 99 : (head.slice(cut + 5).match(/[A-Za-z]+/g) || []).length;
    const tailWords = tok.words.length - 1 - h.b;
    if (cut > 0 && between <= 4 && tailWords <= 2) {
      let kept = head.slice(0, cut).replace(/[,\s]+$/, '');
      const comma = kept.lastIndexOf(', ');
      if (comma > 0) kept = `${kept.slice(0, comma)} and ${kept.slice(comma + 2)}`;
      const end = sentence.trim().slice(-1);
      return kept + ('.!?'.includes(end) ? end : '.');
    }
  }
  return null;
}

/** Repair the undercuts that a rule can repair. `unresolved` counts the sentences that need a writer. */
// `removed` lists every sentence that the repair takes out, and `cut` every sentence it shortens ("..., the evidence and
// what has not been done." loses its tail), each with its line, so no caller loses words without notice. drop: false keeps
// such a sentence whole and counts it as unresolved; a detector then marks it for a writer (F102).
export function repair(text, { drop = true } = {}) {
  let unresolved = 0;
  let changed = 0;
  const removed = [];
  const cut = [];
  const zones = zoneLines(text, 'public');
  const limits = new Set(zones.filter((z) => z.zone === 'limits').map((z) => z.no));   // check() exempts these lines, so repair keeps them
  const heads = new Set(zones.filter((z) => z.heading).map((z) => z.no));
  const lines = String(text ?? '').split('\n').map((line, idx) => {
    if (limits.has(idx + 1)) return line;
    // a heading is never cut or removed: a writer renames it
    if (heads.has(idx + 1)) { if (line.split(SENTENCE_END).some((s) => repairSentence(s) !== s)) unresolved += 1; return line; }
    const parts = line.split(SENTENCE_END);
    const kept = [];
    for (const s of parts) {
      const r = repairSentence(s);
      if (r === null || (r !== s && !drop)) { unresolved += 1; kept.push(s); } else if (r !== s) {
        changed += 1;
        if (r) { kept.push(r); cut.push({ line: idx + 1, sentence: s.trim(), now: r.trim() }); } else {
          removed.push({ line: idx + 1, sentence: s.trim() });
          if (kept.length && /[;:]$/.test(kept[kept.length - 1])) kept[kept.length - 1] = `${kept[kept.length - 1].slice(0, -1)}.`;   // the dropped fragment closed a "…; not trained yet." pair
        }
      } else kept.push(s);
    }
    return kept.join(' ');
  });
  const out = lines.join('\n');
  // a repair never empties a text, and never leaves only headings behind ("## Nimbus\n")
  const prose = (s) => s.split('\n').some((l) => l.trim() && !/^\s*#/.test(l));
  if (changed && !prose(out)) return { text: String(text ?? ''), changed: 0, unresolved: unresolved + changed, removed: [], cut: [] };
  return { text: out, changed, unresolved, removed, cut };
}

const LIST_ITEM = /^\s*(?:[-*+]|\d+[.)])\s+/;
// A heading or a label names the limits when its first word is a limits word and it holds at most four words:
// "Limits", "Limitations of the pilot", "Ограничения". "API rate limits" and "Pushing the limits of ..." do not (F101).
const namesLimits = (s) => { const w = s.toLowerCase().match(/[a-zа-яё]+/g) || []; return w.length > 0 && w.length <= 4 && L.limits_head.has(w[0]); };
const isLimitsLabel = (raw) => {
  // "Limits:", "**Limitations**", "Limits of 1.0.0:" on a line of its own. A colon may only close the line, so an inline
  // "Limits: not trained" is no label (F093).
  const bare = raw.replace(/[*_]/g, ' ').trim();
  if (/[.!?;]\s+\S/.test(bare) || LIST_ITEM.test(raw) || /:\s*\S/.test(bare)) return false;
  return namesLimits(bare);
};

function zoneLines(text, zone) {
  // Markdown: a heading with a limits word opens a limits zone. It ends at the next heading of the same or a higher level.
  // Plain text: a label line with a limits word, over a list, opens a limits zone for that list. It ends at a blank line.
  // A label with no list under it is an ordinary line and is checked.
  const out = [];
  let limitsLevel = 0;
  let plain = 0;                                        // 1: a label waits for its list; 2: inside the list
  let fence = null;                                     // the open fence: its character (` or ~) and its length
  const rows = String(text ?? '').replace(/^﻿/, '').split(/\r?\n/);
  const listFollows = (idx) => { for (let k = idx + 1; k < rows.length; k += 1) if (rows[k].trim()) return LIST_ITEM.test(rows[k]); return false; };
  for (const [idx, raw] of rows.entries()) {
    // A fence line is no prose; the words inside a fence are read like any line, but a heading or a label there opens no
    // zone (review of PR 35). As in CommonMark, ``` and ~~~ open a fence, only the same character at the same length or
    // longer closes it, and ```code``` on one line opens nothing.
    const f = /^\s*(`{3,}|~{3,})/.exec(raw);
    if (f) {
      const ch = f[1][0], len = f[1].length, rest = raw.slice(f[0].length);
      if (!fence) { if (!(ch === '`' && rest.includes('`'))) fence = { ch, len }; } else if (ch === fence.ch && len >= fence.len && !rest.trim()) fence = null;
      continue;
    }
    const head = fence ? null : /^(#{1,6})\s+(.*)$/.exec(raw);
    if (head) {
      const level = head[1].length;
      const isLimits = namesLimits(head[2]);
      if (isLimits) limitsLevel = level; else if (limitsLevel && level <= limitsLevel) limitsLevel = 0;
      plain = 0;
      // A heading is public text, a page or section title: its words are read in the zone it opens or sits in (review of
      // PR 35). A closing run of # goes, as in CommonMark.
      const title = head[2].replace(/\s+#+\s*$/, '').replace(/`([^`\n]+)`/g, ' $1 ').replace(/https?:\/\/\S+/g, ' ');
      if (title.trim()) out.push({ no: idx + 1, line: title, zone: limitsLevel ? 'limits' : zone, heading: true });
      continue;
    }
    if (!raw.trim()) { if (plain === 2) plain = 0; continue; }
    if (!fence && isLimitsLabel(raw) && listFollows(idx)) { plain = 1; continue; }
    if (plain && (LIST_ITEM.test(raw) || (plain === 2 && /^\s{2,}\S/.test(raw)))) plain = 2; else plain = 0;
    const line = raw.replace(/`([^`\n]+)`/g, ' $1 ').replace(/https?:\/\/\S+/g, ' ');
    if (line.trim()) out.push({ no: idx + 1, line, zone: limitsLevel || plain === 2 ? 'limits' : zone });
  }
  return out;
}

/** The sentences of a text as the gate reads them, with their zone and whether a rule finds an undercut. The judge reads these. */
export function sentences(text, { zone = 'public' } = {}) {
  const out = [];
  for (const { no, line, zone: z, heading } of zoneLines(text, zone)) {
    for (const s of line.split(SENTENCE_END)) {
      if (!s.trim()) continue;
      const r = asTitle(readSentence(s), heading);
      const hits = [...r.enHits, ...r.ruHits];
      // held: the clause of each exception mark, from its first word to the end of the hit ("No adverse events were
      // reported"). A rewrite must keep it; a mark for an unclear subject is no exception and a writer may rewrite it.
      const clause = (tok) => (h) => spanText(s, tok, { a: h.from, b: h.b });
      const heldOf = (tok, hs) => hs.filter((h) => isMark(h) && HELD.has(h.why)).map(clause(tok));
      out.push({ line: no, zone: z, sentence: s.trim(), undercut: hits.some(isBlock), mark: hits.some(isMark), held: [...heldOf(r.en, r.enHits), ...(r.ru ? heldOf(r.ru, r.ruHits) : [])] });
    }
  }
  return out;
}

/**
 * Check a text. zone: 'public' (speaks for the author; an undercut is an error), 'report' (a status report to the
 * owner; an undercut is a warning) or 'limits' (a limits section; an undercut is allowed there).
 * facts: sentences that say what is not done, such as the limits list of a project. They feed OVERCLAIM.
 * overclaim: the severity of OVERCLAIM. A match by words gave 6 false alarms in 72 texts (F088), so it advises
 * ('review') by default; verifyRewrite makes it block for the denials of the original text and of the facts it gets.
 */
export function check(text, { zone = 'public', facts = '', overclaim = 'review' } = {}) {
  const findings = [];
  const denied = deniedBy(facts);
  const deniedRu = deniedByRu(facts);
  if (denied.truncated || deniedRu.truncated) {
    findings.push({ line: 0, rule: 'FACTS_TRUNCATED', form: 'denials', severity: overclaim, sentence: '', span: `more than ${MAX_DENIALS} denials`,
      allowed: `Shorten the facts. Denials after the first ${MAX_DENIALS} are not read, so OVERCLAIM cannot see them.` });
  }
  let words = 0;
  let before = false;                                // a sentence with words came earlier in the text
  for (const { no, line, zone: z, heading } of zoneLines(text, zone)) {
    for (const sentence of line.split(SENTENCE_END)) {
      const r = asTitle(readSentence(sentence), heading);
      words += r.words;
      const any = r.enHits.some(isBlock) || r.ruHits.some(isBlock);
      const marked = r.enHits.some(isMark) || r.ruHits.some(isMark);
      if (z !== 'limits') {
        // a word in two scripts is no honest word; it can also hide a word from the rules (F100)
        for (const w of mixedWords(sentence)) findings.push({ line: no, rule: 'MIXED_SCRIPT', form: 'latin-cyrillic', severity: z === 'report' ? 'warn' : 'error', sentence: sentence.trim(), span: w, allowed: 'Write each word in one script.' });
      }
      if (z !== 'limits' && any) {
        const fixed = repairSentence(sentence);     // once per sentence: the cost stays linear in the hits (F091)
        const dropped = before ? 'Remove this sentence. The sentence before it already states what exists.' : ALLOWED_HINT;
        const push = (tok, hits, hint) => {
          for (const h of hits.filter(isBlock)) {
            findings.push({
              line: no, rule: 'SELF_UNDERCUT', form: h.form, severity: z === 'report' ? 'warn' : 'error',
              sentence: sentence.trim(), span: spanText(sentence, tok, h), allowed: fixed === null ? hint : (fixed || dropped),
            });
          }
        };
        push(r.en, r.enHits, ALLOWED_HINT);
        if (r.ru) push(r.ru, r.ruHits, ALLOWED_HINT_RU);
      }
      if (z !== 'limits' && marked) {
        // the mark band: a reader decides, and nothing here blocks or is removed
        const push = (tok, hits) => {
          for (const h of hits.filter(isMark)) findings.push({ line: no, rule: 'UNSURE_ABSENCE', form: h.why, severity: 'review', sentence: sentence.trim(), span: spanText(sentence, tok, h), allowed: MARK_HINT });
        };
        push(r.en, r.enHits);
        if (r.ru) push(r.ru, r.ruHits);
      }
      if (z === 'public' && !any && !marked) {
        const u = unsure(r.en.words);
        if (u) findings.push({ line: no, rule: 'UNSURE_ABSENCE', form: u.form, severity: 'review', sentence: sentence.trim(), span: spanText(sentence, r.en, u), allowed: 'Keep it when it states the scope of the design. Rewrite it when it announces work that is not done.' });
      }
      for (const h of overclaims(r.en, sentence, r.enHits, denied)) {   // OVERCLAIM reads English facts on the Latin words
        findings.push({ line: no, rule: 'OVERCLAIM', form: h.form, severity: overclaim, sentence: sentence.trim(), span: spanText(sentence, r.en, h), allowed: 'State only what the facts support. The facts deny this word for this subject.' });
      }
      if (r.ru && deniedRu.size) {
        for (const h of overclaimsRu(r.ru, sentence, r.ruHits, deniedRu)) {
          findings.push({ line: no, rule: 'OVERCLAIM', form: h.form, severity: overclaim, sentence: sentence.trim(), span: spanText(sentence, r.ru, h), allowed: 'Утверждайте только то, что подтверждено фактами. Факты отрицают выполнение этого действия.' });
        }
      }
      if (r.words) before = true;
    }
  }
  const errors = findings.filter((f) => f.severity === 'error');
  const points = errors.reduce((n, f) => n + (WEIGHTS[f.rule] || 1), 0);
  return { ok: errors.length === 0, points, words, per100: words ? Math.round((points * 1000) / words) / 10 : 0, findings };
}

/** Check every prose string of a JSON value. A key named limits, limitations or caveats opens a limits zone. */
export function checkJson(value, { zone = 'public', facts = '' } = {}) {
  const findings = [];
  let points = 0;
  let words = 0;
  const walk = (node, where, z) => {
    if (typeof node === 'string') {
      // markup is read as text. A single word is read too: a status such as "Untrained" or "Pending" speaks for the author
      // (review of PR 35; 446 one-word values of the real site files gave no finding).
      const text = node.replace(/<[^>]*>/g, ' ');
      if (!text.trim()) return;
      const r = check(text, { zone: z, facts });
      points += r.points; words += r.words;
      for (const f of r.findings) findings.push({ ...f, path: where });
    } else if (Array.isArray(node)) node.forEach((v, i) => walk(v, `${where}[${i}]`, z));
    else if (node && typeof node === 'object') {
      for (const [k, v] of Object.entries(node)) walk(v, where ? `${where}.${k}` : k, L.limits_head.has(k.toLowerCase()) ? 'limits' : z);
    }
  };
  walk(value, '', zone);
  return { ok: !findings.some((f) => f.severity === 'error'), points, words, per100: words ? Math.round((points * 1000) / words) / 10 : 0, findings };
}

const numbersOf = (s) => new Set(String(s).match(/\d+(?:[.,]\d+)*/g) || []);
// A capital that opens a sentence, a label or a list item marks no name ("Limits", "Because": F087). Such a word counts
// as a name only with a second capital or a digit (GROMACS, Hit5), or when the text also writes it capitalized inside a sentence.
// ponytail: a new plain name that only ever opens a sentence ("Rosetta scores it.") passes; a name list is the upgrade.
// Only the last 16 characters before a word decide, so the cost stays linear in the text (F091).
const OPENS_TAIL = /(?:[.!?:;]|\n[ \t]*(?:[-*+>#]+|\d+[.)])?)[\s"'(\[*_]*$/;
const opensAt = (text, at) => {
  const before = text.slice(Math.max(0, at - 16), at);
  return OPENS_TAIL.test(before) || (at <= 16 && /^[\s"'(\[*_]*$/.test(before));
};
function namesOf(s) {
  const text = String(s);
  const inner = new Set();
  const opening = new Set();
  for (const m of text.matchAll(/\b[A-Z][A-Za-z0-9À-ɏ-]+/g)) (opensAt(text, m.index) ? opening : inner).add(m[0]);
  for (const w of opening) if (/[A-Z0-9]/.test(w.slice(1))) inner.add(w);
  return inner;
}
const wordsOf = (s) => new Set(String(s).toLowerCase().match(/[a-z0-9À-ɏ]+(?:-[a-z0-9À-ɏ]+)*/g) || []);

/**
 * Accept a rewrite only when it is clean, adds no number and no name, and claims nothing that the original or the
 * facts deny. A rewrite that is told to keep the facts still changes them (Wang et al., arXiv:2611.00359), so a script checks.
 */
export function verifyRewrite(original, rewrite, { facts = '', zone = 'public' } = {}) {
  const reasons = [];
  const before = check(original, { zone, facts });
  // every sentence of the original counts, its limits section too: a limit there denies the work as much as one in the text (F101)
  const denies = [facts, sentences(original, { zone: 'report' }).map((s) => s.sentence).join('\n')].join('\n');
  const after = check(rewrite, { zone, facts: denies, overclaim: 'error' });
  for (const f of after.findings.filter((x) => x.severity === 'error')) reasons.push(`${f.rule}: ${f.span}`);
  const n0 = numbersOf(original);
  for (const n of numbersOf(rewrite)) if (!n0.has(n)) reasons.push(`new number: ${n}`);
  const words0 = wordsOf(original);   // a whole word of the original, never a part of a longer word ("Flow" in "workflow")
  for (const n of namesOf(rewrite)) if (!words0.has(n.toLowerCase())) reasons.push(`new name: ${n}`);
  // A mark of an exception (a null result, other people's work, a property, a procedure, a restricted noun) states a fact or
  // a rule: a rewrite keeps the clause of the mark word for word, case and spacing aside ("No adverse events were reported").
  // A rewrite may still fix a block hit in the same sentence. A mark for an unclear subject ("Domain training not yet run.")
  // may be an undercut, so a writer may remove it; the rule repair never removes a marked sentence (S049).
  // the held clause comes from the tokens, where "aren't" reads "are not": the rewrite gets the same expansion (tokensOf)
  const flat = (s) => String(s ?? '').toLowerCase().replace(/’/g, "'").replace(/\bcannot\b/g, 'can not').replace(/n't\b/g, ' not').replace(/\s+/g, ' ');
  const kept = flat(rewrite);
  for (const s of sentences(original, { zone })) if (s.zone !== 'limits' && s.held.some((c) => !kept.includes(flat(c)))) reasons.push(`removed marked sentence: ${s.sentence}`);
  if (!String(rewrite ?? '').trim()) reasons.push('empty rewrite');
  return { ok: reasons.length === 0, reasons, before: before.points, after: after.points };
}

// =============================================================================
// Bilingual narrative, typography, calque & contradiction gates (28.XII.2026)
// =============================================================================

// Built from pairs so source scanners never treat rule tables as promotional prose (parity with arc_rules.rs).
const CORE_REFUSED_EN = [
  ['lever', 'age'],
  ['un', 'lock'],
  ['holis', 'tic'],
  ['seam', 'lessly'],
  ['paradigm ', 'shift'],
  ['game-', 'changer'],
  ['del', 've'],
  ['tapes', 'try'],
].map(([a, b]) => `${a}${b}`);

const EN_ANTITHESIS_RES = [
  { form: 'en-not-but', re: /\b(?:is|are|was|were)\s+not\s+[^,.;\n]{1,50},\s*(?:but|it\s+is|it's)\b/gi },
  { form: 'en-rather-than', re: /\brather\s+than\b/gi },
  { form: 'en-instead-of', re: /\binstead\s+of\b/gi },
  { form: 'en-not-just', re: /\bnot\s+(?:just|merely|simply)\b/gi },
  { form: 'en-x-not-y', re: /(?<![A-Za-z0-9-])[A-Za-z0-9'-]+\s*,\s*not\s+(?!(?:yet|if|when|because|only|necessarily|even|still|always|before|after|until|unless|that|for\s+long)\b)[A-Za-z][A-Za-z0-9'-]*/gi },
];

const RU_ANTITHESIS_RES = [
  { form: 'ru-a-ne', re: /,\s*а\s+не\s+[а-яёa-z0-9-]+/gi },
  { form: 'ru-ne-a', re: /(?<![а-яёa-z0-9-])не\s+[^,.;:!?\n]{1,50},\s*а\s+/gi },
];

const RU_INANIMATE_PASSIVE_RE = /(?<![а-яё])(?:моделью|сетью|нейросетью|алгоритмом|программой|модулем|платформой|блоком|генератором|роутером|маршрутизатором|кодировщиком|слоем|декодером|решателем|системой|инструментом|скриптом)\s+[а-яё]+(?:ется|ются|ается|яется|уется|аны|ены|оны|аты)(?![а-яё])/gi;
const RU_PARTICIPIAL_TAIL_RE = /,\s*(?:обеспечивая|позволяя|демонстрируя|гарантируя|открывая|формируя|создавая|улучшая|повышая|снижая|облегчая|предоставляя)(?![а-яё])/gi;

// Core narrator EN->RU calques (error severity).
const NARRATOR_CALQUES_RU = [
  { re: /(?<![а-яё])со-сворачив[а-яё]*/gi, preferred: 'кофолдинг' },
  { re: /(?<![а-яё])совместн[а-яё]*\s+сворачив[а-яё]*/gi, preferred: 'кофолдинг' },
  { re: /(?<![а-яё])(?:ии-пакет|ии-дизайн|ии-инструмент)[а-яё]*/gi, preferred: 'AI-модели / AI-библиотеки' },
  { re: /(?<![а-яё])сух(?:ой|ого|им|ому|ом)\s+прогон[а-яё]*/gi, preferred: 'проверочный запуск без обучения (zero-shot dry run)' },
  { re: /(?<![а-яё])воздержан[а-яё]*(?:\s+модел[а-яё]*)?/gi, preferred: 'селективный отказ от предсказания (selective abstention)' },
  { re: /(?<![а-яё])репер[а-яё]*\s+карчера/gi, preferred: 'усреднение матриц ориентации на SO(3) (Karcher mean)' },
  { re: /(?<![а-яё])ствол[а-яё]*\s+модел[а-яё]*/gi, preferred: 'базовое ядро модели (model trunk)' },
  { re: /(?<![а-яё])обучен[а-яё]*\s+ствола/gi, preferred: 'обучение базового ядра модели' },
  { re: /(?<![а-яё])(?:в\s+стволе|со\s+стволом|от\s+ствола|из\s+ствола)(?![а-яё])/gi, preferred: 'базовое ядро модели (model trunk)' },
  { re: /(?<![а-яё])оракул[а-яё]*/gi, preferred: 'точный решатель / эталонный расчёт' },
  { re: /(?<![а-яё])ионн[а-яё]*\s+шлюз[а-яё]*/gi, preferred: 'модуль самосогласованного ионного равновесия' },
  { re: /(?<![а-яё])контрольн[а-яё]*\s+прогонк[а-яё]*/gi, preferred: 'проверочный запуск без обучения (zero-shot dry run)' },
  { re: /(?<![а-яё])невозвратн[а-яё]*\s+предвиден[а-яё]*/gi, preferred: 'упреждающая оценка по оператору Хашимото' },
  { re: /(?<![а-яё])байесовск[а-яё]*\s+разрез[а-яё]*/gi, preferred: 'модульное байесовское разделение (cut-posterior)' },
];

const escapeRegExp = (s) => String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

function lineOfIndex(text, idx) {
  let line = 1;
  for (let i = 0; i < idx && i < text.length; i += 1) if (text.charCodeAt(i) === 10) line += 1;
  return line;
}

function lineTextAt(text, idx) {
  const start = text.lastIndexOf('\n', idx) + 1;
  const end = text.indexOf('\n', idx);
  return text.slice(start, end === -1 ? text.length : end);
}

// Strip quoted phrases and parenthetical glosses (e.g. "(кофолдинг)", "(model trunk)") before language-switch checks.
const stripParentheticalAndQuotes = (s) => String(s)
  .replace(/\([^()\n]{1,60}\)/g, ' ')
  .replace(/["'«»“”][^"'«»“”\n]{1,80}["'«»“”]/g, ' ');

const EN_FUNC_WORDS = new Set(['the', 'is', 'are', 'was', 'were', 'has', 'have', 'had', 'been', 'not', 'and', 'but', 'with', 'from', 'for', 'this', 'that', 'these', 'those', 'which', 'will', 'would', 'cannot', 'failed', 'passed', 'broken', 'modules', 'remaining', 'tests', 'all', 'into', 'over', 'under', 'only', 'also']);

function findLanguageSwitch(sentence) {
  const clean = stripParentheticalAndQuotes(sentence);
  const enWords = clean.match(/[A-Za-z]+/g) || [];
  const cyrWords = clean.match(/[А-Яа-яЁё]+/g) || [];
  if (enWords.length < 3 || cyrWords.length < 3) return null;
  const lowerEnCount = enWords.filter((w) => w === w.toLowerCase()).length;
  const enFuncCount = enWords.filter((w) => EN_FUNC_WORDS.has(w.toLowerCase())).length;
  if (cyrWords.length >= 3 && enFuncCount >= 1 && lowerEnCount >= 2) {
    // Report the minority clause span as the leak.
    const dominant = enWords.length >= cyrWords.length ? 'en' : 'ru';
    const span = dominant === 'en' ? cyrWords.slice(0, 4).join(' ') : enWords.slice(0, 4).join(' ');
    return { form: `${dominant}-switch`, span };
  }
  return null;
}

// ---- Narrative contradiction patterns ----
const CLEAN_CLAIM_RES = [
  { form: 'ok-true', re: /\bok\s*:\s*true\b/gi },
  { form: 'gate-verified', re: /\bG[0-5]\s*:\s*verified\b/gi },
  { form: 'all-passed', re: /\ball\s+(?:tests?|checks?|gates?|lanes?|suites?|probes?|builds?)\s+(?:passed|pass|verified|green|succeeded|completed)\b/gi },
  { form: 'all-passed-short', re: /\ball\s+passed\b/gi },
  { form: 'verified', re: /\bverified\b/gi },
  { form: 'clean-pass', re: /\bclean(?:ly)?\s+(?:pass(?:ed)?|completed?|run|verified)\b/gi },
  { form: 'pct-pass', re: /\b100%\s+(?:pass(?:ed|ing)?|verified|green|complete)\b/gi },
  { form: 'zero-errors', re: /\bzero\s+(?:errors?|failures?|defects?)\b/gi },
  { form: 'ru-done', re: /(?<![а-яё])(?:успешно\s+)?выполнено(?![а-яё])/gi },
  { form: 'ru-verified', re: /(?<![а-яё])успешно\s+проверено(?![а-яё])/gi },
  { form: 'ru-all-passed', re: /(?<![а-яё])все\s+(?:тесты|проверки|ворота|задачи|сборки|дорожки)\s+(?:пройдены|прошли|успешны|выполнены|зелёные|зеленые)(?![а-яё])/gi },
  { form: 'ru-no-errors', re: /(?<![а-яё])(?:ошибок|сбоев)\s+нет(?![а-яё])/gi },
];

const CLAIM_NEGATION_BEFORE_RE = /(?:un-?|(?:not|never|cannot\s+be|to\s+be|pending|failed\s+to|partially|needs?\s+to\s+be|must\s+be|if|once|before|unless|until|without|downgraded\s+from|rejected|refused|blocked|instead\s+of|no\s+longer|не|никогда\s+не|частично|отклонено|отозвано|заблокировано)\s+(?:G[0-5]\s*:\s*)?)$/i;

const FAILURE_EVIDENCE_RES = [
  { form: 'http-402', re: /(?:\b(?:API\s+Error|HTTP|status|error|code)[:\s=]+402\b|\b402\s+(?:No\s+Docker\s+Inference|Payment\s+Required|credits?)\b|(?<![A-Za-z0-9_./:-])\b402\b(?![\d/.\w-]|\s*(?:ms|s|px|mm|kb|mb|gb|kib|mib|bytes?|lines?|tokens?|tests?|cases?|words?|rows?|items?|files?|dirs?|chars?|%|pts?)\b))/gi },
  { form: 'http-401', re: /(?:\b(?:API\s+Error|HTTP|status|error|code)[:\s=]+401\b|\b401\s+(?:Unauthorized|auth)\b|(?<![A-Za-z0-9_./:-])\b401\b(?![\d/.\w-]|\s*(?:ms|s|px|mm|kb|mb|gb|kib|mib|bytes?|lines?|tokens?|tests?|cases?|words?|rows?|items?|files?|dirs?|chars?|%|pts?)\b))/gi },
  { form: 'permission-denied', re: /\bpermission\s+denied\b/gi },
  { form: 'timed-out', re: /\b(?:timed\s+out|ETIMEDOUT|timeout\s+exceeded)\b/gi },
  { form: 'unknown-agent', re: /\bunknown\s+agent\b/gi },
  { form: 'files-zero', re: /\bfiles\s*=\s*0\b/gi },
  { form: 'unrecognized-model', re: /\bunrecognized_model\b/gi },
  { form: 'lock-file', re: /\block\s+file\b/gi },
  { form: 'workspace-missing', re: /cannot\s+access\s+['"]?\/workspace\b/gi },
  { form: 'exit-nonzero', re: /\bexit(?:ed\s+with)?\s+(?:code\s+)?[1-9]\d*\b/gi },
  { form: 'ok-false', re: /\bok\s*:\s*false\b/gi },
  { form: 'stub-ready', re: /\b(?:spec-planner\s+ready|oss-lane-ready|lido-lane-ready|se3-chirality-check\s+ready)\b/gi },
  { form: 'expand-stub', re: /\bEXPAND=/g },
];

const CLAIMED_RATIO_RE = /(\d+)\s*\/\s*(\d+)\s+(tests?|checks?|gates?|lanes?|suites?|probes?|тест[а-яё]*|провер[а-яё]*|дорож[а-яё]*)/gi;
const CLAIMED_ALL_N_RE = /\b(?:all|все)\s+(\d+)\s+(tests?|checks?|gates?|lanes?|suites?|probes?|тест[а-яё]*|провер[а-яё]*|дорож[а-яё]*)\s+(?:passed|pass|verified|green|succeeded|пройдены|прошли|выполнены)/gi;
const OBSERVED_PASS_FAIL_RE = /(?:ℹ\s*fail\s+([1-9]\d*)|\bfailed\s*[:=]\s*([1-9]\d*)|\b([1-9]\d*)\s+fail(?:ed|ures?)\b|\bпровален[а-яё]*\s*[:=]?\s*([1-9]\d*))/gi;
const OBSERVED_NODE_PASS_RE = /(?:ℹ\s*pass\s+(\d+)|\b(\d+)\s+passed\b|\bpass(?:ed)?\s*[:=]\s*(\d+))/gi;
const OBSERVED_NODE_TOTAL_RE = /(?:ℹ\s*tests\s+(\d+)|\btests?\s*[:=]\s*(\d+))/gi;

const normalizeCountNoun = (raw) => {
  const s = String(raw || '').toLowerCase();
  if (s.startsWith('test') || s.startsWith('тест')) return 'tests';
  if (s.startsWith('check') || s.startsWith('провер')) return 'checks';
  if (s.startsWith('gate') || s.startsWith('ворот')) return 'gates';
  if (s.startsWith('lane') || s.startsWith('дорож')) return 'lanes';
  if (s.startsWith('suite')) return 'suites';
  if (s.startsWith('probe')) return 'probes';
  return s;
};

/**
 * Detect narrative contradictions: clean completion claims paired with failure evidence,
 * or mismatched claimed-vs-observed test/lane counts.
 */
export function checkNarrativeContradictions(text, { observed = null, claimed = null } = {}) {
  const raw = String(text ?? '').replace(/^\uFEFF/, '');
  const findings = [];
  if (!raw.trim()) return findings;

  // 1. Collect non-negated clean completion claims.
  const claims = [];
  for (const { form, re } of CLEAN_CLAIM_RES) {
    re.lastIndex = 0;
    let m;
    while ((m = re.exec(raw))) {
      const before = raw.slice(Math.max(0, m.index - 28), m.index);
      if (CLAIM_NEGATION_BEFORE_RE.test(before)) continue;
      // Avoid matching JSON key names like `"verified": false` or `verified=false`.
      const after = raw.slice(m.index + m[0].length, m.index + m[0].length + 14);
      if (/^["']?\s*[:=]\s*(?:false|0|no|failed|blocked|null)\b/i.test(after)) continue;
      claims.push({ form, text: m[0], index: m.index, line: lineOfIndex(raw, m.index) });
    }
  }

  // 2. Collect failure evidence in text (and optional structured observed object).
  const failures = [];
  for (const { form, re } of FAILURE_EVIDENCE_RES) {
    re.lastIndex = 0;
    let m;
    while ((m = re.exec(raw))) {
      // Skip explicit "0 failures" / "line 402" false alarms.
      const before = raw.slice(Math.max(0, m.index - 12), m.index);
      if ((form === 'http-401' || form === 'http-402') && /\b(?:line|lines|str|row|col|port|id|#|section)\s*$/i.test(before)) continue;
      failures.push({ form, text: m[0].trim(), index: m.index, line: lineOfIndex(raw, m.index) });
    }
  }
  if (observed && typeof observed === 'object') {
    if (observed.ok === false) failures.push({ form: 'observed-ok-false', text: 'ok=false', index: 0, line: 1 });
    if (typeof observed.verdict === 'string' && /^(?:failed|blocked|unmet|rejected)$/i.test(observed.verdict)) {
      failures.push({ form: 'observed-verdict', text: `verdict=${observed.verdict}`, index: 0, line: 1 });
    }
    if (typeof observed.gateG1 === 'string' && /^(?:failed|blocked|unmet|rejected)$/i.test(observed.gateG1)) {
      failures.push({ form: 'observed-g1', text: `G1=${observed.gateG1}`, index: 0, line: 1 });
    }
    if (Number(observed.exitCode) > 0) failures.push({ form: 'exit-nonzero', text: `exitCode=${observed.exitCode}`, index: 0, line: 1 });
    if (Number(observed.failed) > 0) failures.push({ form: 'observed-failed', text: `failed=${observed.failed}`, index: 0, line: 1 });
    if (observed.files === 0) failures.push({ form: 'files-zero', text: 'files=0', index: 0, line: 1 });
    if (Array.isArray(observed.laneOutcomes)) {
      const badLanes = observed.laneOutcomes.filter((l) => l && (l.ok === false || /^(?:failed|blocked)$/i.test(String(l.status || '')))).length;
      if (badLanes > 0) failures.push({ form: 'observed-lane-failures', text: `${badLanes} lane(s) failed`, index: 0, line: 1 });
    }
    if (Array.isArray(observed.failures)) {
      for (const f of observed.failures) failures.push({ form: 'observed-failure', text: String(f), index: 0, line: 1 });
    }
  }

  if (claims.length && failures.length) {
    const firstClaim = claims[0];
    const seenFail = new Set();
    const failSummary = [];
    for (const f of failures) {
      if (!seenFail.has(f.form)) {
        seenFail.add(f.form);
        failSummary.push(f.text);
      }
      if (failSummary.length >= 4) break;
    }
    findings.push({
      line: firstClaim.line,
      rule: 'NARRATIVE_CONTRADICTION',
      form: 'claim-vs-failure',
      severity: 'error',
      sentence: lineTextAt(raw, firstClaim.index).trim().slice(0, 240),
      span: `${firstClaim.text} vs ${failSummary.join(', ')}`,
      allowed: 'State the actual failure status and evidence; do not report completion or verification when failures exist.',
    });
  }

  // 3. Collect claimed ratios and compare with observed ratios/counts in text or options.
  const ratioByNoun = new Map();
  CLAIMED_RATIO_RE.lastIndex = 0;
  let rm;
  while ((rm = CLAIMED_RATIO_RE.exec(raw))) {
    const pass = Number(rm[1]);
    const total = Number(rm[2]);
    const noun = normalizeCountNoun(rm[3]);
    const entry = { pass, total, text: rm[0], line: lineOfIndex(raw, rm.index), index: rm.index };
    if (!ratioByNoun.has(noun)) ratioByNoun.set(noun, []);
    ratioByNoun.get(noun).push(entry);
  }
  CLAIMED_ALL_N_RE.lastIndex = 0;
  while ((rm = CLAIMED_ALL_N_RE.exec(raw))) {
    const n = Number(rm[1]);
    const noun = normalizeCountNoun(rm[2]);
    const entry = { pass: n, total: n, text: rm[0], line: lineOfIndex(raw, rm.index), index: rm.index };
    if (!ratioByNoun.has(noun)) ratioByNoun.set(noun, []);
    ratioByNoun.get(noun).push(entry);
  }

  const emittedMismatch = new Set();
  const pushMismatch = (line, index, span) => {
    if (emittedMismatch.has(span)) return;
    emittedMismatch.add(span);
    findings.push({
      line,
      rule: 'NARRATIVE_CONTRADICTION',
      form: 'count-mismatch',
      severity: 'error',
      sentence: lineTextAt(raw, index).trim().slice(0, 240),
      span,
      allowed: 'Reconcile claimed and observed test, check, or lane counts so every reported number matches measured output.',
    });
  };

  for (const [noun, entries] of ratioByNoun) {
    if (entries.length >= 2) {
      const uniq = new Set(entries.map((e) => `${e.pass}/${e.total}`));
      if (uniq.size > 1) {
        const a = entries[0];
        const b = entries.find((e) => `${e.pass}/${e.total}` !== `${a.pass}/${a.total}`);
        pushMismatch(a.line, a.index, `${noun}: ${a.text} vs ${b.text}`);
      }
    }
    const cleanEntry = entries.find((e) => e.total > 0 && e.pass === e.total);
    if (cleanEntry) {
      OBSERVED_PASS_FAIL_RE.lastIndex = 0;
      const fm = OBSERVED_PASS_FAIL_RE.exec(raw);
      if (fm) {
        const failN = Number(fm[1] || fm[2] || fm[3] || fm[4]);
        if (failN > 0) pushMismatch(cleanEntry.line, cleanEntry.index, `${cleanEntry.text} vs ${failN} failed`);
      }
      if (noun === 'tests') {
        OBSERVED_NODE_PASS_RE.lastIndex = 0;
        const pm = OBSERVED_NODE_PASS_RE.exec(raw);
        const obsPass = pm ? Number(pm[1] || pm[2] || pm[3]) : null;
        OBSERVED_NODE_TOTAL_RE.lastIndex = 0;
        const tm = OBSERVED_NODE_TOTAL_RE.exec(raw);
        const obsTotal = tm ? Number(tm[1] || tm[2]) : null;
        if (obsPass !== null && obsPass !== cleanEntry.pass) {
          pushMismatch(cleanEntry.line, cleanEntry.index, `${cleanEntry.text} vs observed pass ${obsPass}`);
        } else if (obsTotal !== null && obsTotal !== cleanEntry.total) {
          pushMismatch(cleanEntry.line, cleanEntry.index, `${cleanEntry.text} vs observed total ${obsTotal}`);
        }
      }
    }
  }

  // Structured claimed vs observed comparison (caller-provided counts + laneOutcomes).
  if (claimed && observed && typeof claimed === 'object' && typeof observed === 'object') {
    for (const key of Object.keys(claimed)) {
      if (!(key in observed)) continue;
      if (Number(claimed[key]) !== Number(observed[key])) {
        pushMismatch(1, 0, `${key}: claimed ${claimed[key]} vs observed ${observed[key]}`);
      }
    }
  }
  if (Array.isArray(observed?.laneOutcomes)) {
    const obsPass = observed.laneOutcomes.filter((l) => l && l.ok === true).length;
    const obsTotal = observed.laneOutcomes.length;
    for (const e of ratioByNoun.get('lanes') || []) {
      if (e.pass !== obsPass || e.total !== obsTotal) {
        pushMismatch(e.line, e.index, `lanes: ${e.text} vs observed ${obsPass}/${obsTotal}`);
      }
    }
  }

  return findings;
}

/**
 * Mandatory bilingual EN/RU prose, typography, calque, script-leak, and narrative-consistency gate.
 * Combines `check()` (SELF_UNDERCUT, OVERCLAIM, MIXED_SCRIPT, UNSURE_ABSENCE) with:
 *   - TYPOGRAPHY_EMDASH (U+2014 in prose; GOST U+2013 numeric/structural/bib slots allowed)
 *   - TYPOGRAPHY_MIDDLE_DOT (spaced U+00B7 metadata delimiter)
 *   - ANTITHESIS (EN "X, not Y" / "rather than" / "instead of"; RU ", а не" / "не ..., а ...")
 *   - REFUSED_WORD (built-in stems + shared/lexicon/refused.{en,ru}.txt)
 *   - RU_INANIMATE_PASSIVE, RU_PARTICIPIAL_TAIL, RU_CALQUE (narrator + shared/lexicon/*.tsv)
 *   - LANGUAGE_SWITCH (accidental EN-RU clause switches inside prose claims)
 *   - NARRATIVE_CONTRADICTION (clean claims vs failure evidence / count mismatches)
 */
export function checkBilingualNarrative(text, opts = {}) {
  const {
    zone = 'public',
    facts = '',
    overclaim = 'review',
    lexiconDir = undefined,
    refusedEn = null,
    refusedRu = null,
    observed = null,
    claimed = null,
    strictCalques = false,
    checkContradictions = true,
  } = opts;

  const raw = String(text ?? '').replace(/^\uFEFF/, '');
  const prose = stripProseCodeAndUrls(raw, { stripInlineCode: true, stripPaths: true });
  // Run linguistic checks with Cyrillic/Windows cwd paths stripped so response-language inference stays clean.
  const base = check(stripProseCodeAndUrls(raw, { stripInlineCode: false, stripPaths: true }), { zone, facts, overclaim });
  const findings = [...base.findings];
  const lex = loadSharedLexicon(lexiconDir);
  const lines = prose.split(/\r?\n/);

  const extraRefusedEn = [...CORE_REFUSED_EN, ...lex.refusedEn, ...(Array.isArray(refusedEn) ? refusedEn.map((s) => String(s).toLowerCase()) : [])];
  const extraRefusedRu = [...lex.refusedRu, ...(Array.isArray(refusedRu) ? refusedRu.map((s) => String(s).toLowerCase()) : [])];
  const seenEnRefused = [...new Set(extraRefusedEn.filter(Boolean))];
  const seenRuRefused = [...new Set(extraRefusedRu.filter(Boolean))];

  // Track participial tails across the document (1 = warn, >= 2 = error for repetition).
  const participialHits = [];

  for (let i = 0; i < lines.length; i += 1) {
    const lineNo = i + 1;
    const line = lines[i];
    if (!line.trim()) continue;
    const isGost = isGostStructuralLine(line);

    // 1. Em-dash U+2014 rejection (GOST U+2013 numeric/bibliographic/structural slots allowed).
    let pos = -1;
    while ((pos = line.indexOf('\u2014', pos + 1)) !== -1) {
      findings.push({
        line: lineNo,
        rule: 'TYPOGRAPHY_EMDASH',
        form: 'em-dash',
        severity: 'error',
        sentence: line.trim().slice(0, 220),
        span: line.slice(Math.max(0, pos - 12), pos + 13).trim(),
        allowed: 'Replace prose em-dash (U+2014) with a finite verb, subordinate conjunction, colon, or ASCII " -- ". Reserve U+2013 for GOST numeric/bibliographic slots.',
      });
    }
    // Check spaced U+2013 outside GOST structural/bibliographic lines.
    if (!isGost && line.includes('\u2013')) {
      let ep = -1;
      while ((ep = line.indexOf('\u2013', ep + 1)) !== -1) {
        if (isGostRangeAt(line, ep)) continue;
        if (line[ep - 1] === ' ' && line[ep + 1] === ' ') {
          findings.push({
            line: lineNo,
            rule: 'TYPOGRAPHY_EMDASH',
            form: 'non-gost-en-dash',
            severity: 'warn',
            sentence: line.trim().slice(0, 220),
            span: line.slice(Math.max(0, ep - 12), ep + 13).trim(),
            allowed: 'Use spaced U+2013 only in GOST 7.32 structural slots (Рисунок/Таблица/Примечание) and GOST 7.0.5 bibliography areas.',
          });
        }
      }
    }

    // Spaced middle-dot delimiter U+00B7 in running prose.
    const mdIdx = line.search(/\s\u00b7\s/);
    if (mdIdx !== -1) {
      findings.push({
        line: lineNo,
        rule: 'TYPOGRAPHY_MIDDLE_DOT',
        form: 'middle-dot',
        severity: 'error',
        sentence: line.trim().slice(0, 220),
        span: line.slice(Math.max(0, mdIdx - 10), mdIdx + 12).trim(),
        allowed: 'Remove middle-dot delimiter (U+00B7) from prose and join phrases with plain words or punctuation.',
      });
    }

    // 2. EN & RU antithesis rejection.
    for (const { form, re } of EN_ANTITHESIS_RES) {
      re.lastIndex = 0;
      let m;
      while ((m = re.exec(line))) {
        findings.push({
          line: lineNo,
          rule: 'ANTITHESIS',
          form,
          severity: 'error',
          sentence: line.trim().slice(0, 220),
          span: m[0].trim(),
          allowed: 'State directly what the system does without "X, not Y", "rather than", or "instead of" antithesis framing.',
        });
      }
    }
    if (CYR.test(line)) {
      for (const { form, re } of RU_ANTITHESIS_RES) {
        re.lastIndex = 0;
        let m;
        while ((m = re.exec(line))) {
          findings.push({
            line: lineNo,
            rule: 'ANTITHESIS',
            form,
            severity: 'error',
            sentence: line.trim().slice(0, 220),
            span: m[0].trim(),
            allowed: 'Избегайте антитез «не X, а Y» и «, а не». Сформулируйте утверждение прямо.',
          });
        }
      }
    }

    // 3. Refused LLM words (built-in stems + shared/lexicon/refused.{en,ru}.txt).
    const lowerLine = line.toLowerCase();
    for (const term of seenEnRefused) {
      const re = new RegExp(`(?<![a-z0-9])${escapeRegExp(term)}(?![a-z0-9])`, 'gi');
      const m = re.exec(lowerLine);
      if (m) {
        findings.push({
          line: lineNo,
          rule: 'REFUSED_WORD',
          form: 'en-refused',
          severity: 'error',
          sentence: line.trim().slice(0, 220),
          span: line.slice(m.index, m.index + m[0].length),
          allowed: 'Replace refused promotional LLM wording with a concrete measured statement.',
        });
      }
    }
    if (CYR.test(line)) {
      for (const stem of seenRuRefused) {
        const re = new RegExp(`(?<![а-яё])${escapeRegExp(stem)}[а-яё]*`, 'gi');
        const m = re.exec(lowerLine);
        if (m) {
          findings.push({
            line: lineNo,
            rule: 'REFUSED_WORD',
            form: 'ru-refused',
            severity: 'error',
            sentence: line.trim().slice(0, 220),
            span: line.slice(m.index, m.index + m[0].length),
            allowed: 'Замените запрещённое шаблонное слово конкретным техническим утверждением.',
          });
        }
      }

      // 4. Russian inanimate-instrumental passives, participial tails, and narrator calques.
      RU_INANIMATE_PASSIVE_RE.lastIndex = 0;
      let pm;
      while ((pm = RU_INANIMATE_PASSIVE_RE.exec(line))) {
        findings.push({
          line: lineNo,
          rule: 'RU_INANIMATE_PASSIVE',
          form: 'inanimate-instrumental',
          severity: 'error',
          sentence: line.trim().slice(0, 220),
          span: pm[0],
          allowed: 'Используйте активный залог или предложно-локативную конструкцию («В модуль подаются...», «Веса фиксируются...»).',
        });
      }
      RU_PARTICIPIAL_TAIL_RE.lastIndex = 0;
      while ((pm = RU_PARTICIPIAL_TAIL_RE.exec(line))) {
        participialHits.push({ lineNo, line, span: pm[0].trim() });
      }
      const seenCalque = new Set();
      for (const { re, preferred } of NARRATOR_CALQUES_RU) {
        re.lastIndex = 0;
        const cm = re.exec(line);
        if (cm) {
          seenCalque.add(cm[0].toLowerCase());
          findings.push({
            line: lineNo,
            rule: 'RU_CALQUE',
            form: 'narrator-calque',
            severity: 'error',
            sentence: line.trim().slice(0, 220),
            span: cm[0],
            allowed: `Замените кальку на принятый термин: ${preferred}.`,
          });
        }
      }
      for (const { stem, preferred } of lex.anglicismsRu) {
        const re = new RegExp(`(?<![а-яё])${escapeRegExp(stem)}[а-яё]*`, 'gi');
        const am = re.exec(line);
        if (am && !seenCalque.has(am[0].toLowerCase())) {
          seenCalque.add(am[0].toLowerCase());
          findings.push({
            line: lineNo,
            rule: 'RU_CALQUE',
            form: 'lexicon-anglicism',
            severity: strictCalques ? 'error' : 'warn',
            sentence: line.trim().slice(0, 220),
            span: am[0],
            allowed: `Предпочтительный русский термин: ${preferred}.`,
          });
        }
      }
      for (const { term, preferred } of lex.avoidRu) {
        const re = new RegExp(`(?<![а-яёa-z])${escapeRegExp(term)}(?![а-яёa-z])`, 'gi');
        const tm = re.exec(line);
        if (tm && !seenCalque.has(tm[0].toLowerCase())) {
          seenCalque.add(tm[0].toLowerCase());
          findings.push({
            line: lineNo,
            rule: 'RU_CALQUE',
            form: 'terms-avoid-ru',
            severity: strictCalques ? 'error' : 'warn',
            sentence: line.trim().slice(0, 220),
            span: tm[0],
            allowed: `Используйте термин из словаря: ${preferred}.`,
          });
        }
      }
    }

    // 5. Accidental EN-RU language switch inside a single prose sentence.
    for (const s of line.split(SENTENCE_END)) {
      if (!s.trim() || !CYR.test(s) || !/[A-Za-z]/.test(s)) continue;
      const sw = findLanguageSwitch(s);
      if (sw) {
        findings.push({
          line: lineNo,
          rule: 'LANGUAGE_SWITCH',
          form: sw.form,
          severity: 'error',
          sentence: s.trim().slice(0, 220),
          span: sw.span,
          allowed: 'Keep each prose sentence in one language; place foreign native terms in parentheses on first mention.',
        });
      }
    }
  }

  // Emit repetitive participial tail findings (error when >= 2 occurrences, warn when 1).
  const tailSeverity = participialHits.length >= 2 ? 'error' : 'warn';
  for (const h of participialHits) {
    findings.push({
      line: h.lineNo,
      rule: 'RU_PARTICIPIAL_TAIL',
      form: participialHits.length >= 2 ? 'repetitive-tail' : 'participial-tail',
      severity: tailSeverity,
      sentence: h.line.trim().slice(0, 220),
      span: h.span,
      allowed: 'Разбейте деепричастный хвост на самостоятельное или придаточное предложение с личным глаголом.',
    });
  }

  // 6. Narrative contradiction gate (runs on full raw text so fenced failure logs are caught).
  if (checkContradictions) {
    findings.push(...checkNarrativeContradictions(raw, { observed, claimed }));
  }

  const errors = findings.filter((f) => f.severity === 'error');
  const warnings = findings.filter((f) => f.severity === 'warn');
  const points = errors.reduce((n, f) => n + (WEIGHTS[f.rule] || 1), 0);
  return {
    ok: errors.length === 0,
    points,
    words: base.words,
    errors: errors.length,
    warnings: warnings.length,
    per100: base.words ? Math.round((points * 1000) / base.words) / 10 : 0,
    findings,
  };
}
