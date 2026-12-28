// arc-hoh 0.2.0 (2026-10-31): the tools and prompt sections. No arc imports here, so node can test it.
import { appendLedger, checkDigest, clip, FAMILY_ALPHA_TOKENS, GATEWAY_WRAPPER_PREFIXES, goalEvents, hasRepeatedGatewayPrefix, hashFiles, inferKnownFamily, lastEvent, ledgerFile, optedOut, stripGatewayPrefixes, verifyLedger, decideGate, withLedger } from './gates.js';
import { CONTRACT, briefText } from './contract.js';
import { proseOfFiles } from './prose.js';
import { retainNote } from './brief.js';
import { routeOptimalDecision, pairBuilderAndChecker, emitDecisionPacket, TAINT_LEVELS, joinTaint, enforceConsentNonEscalation } from './intuition.js';
import { evaluateComputeParity } from './budget.js';
import { freezeGuard, makeResearchTool } from './research-gate.js';
import {
  BOUNDLESS_DEFAULT_MODELS,
  discoverLiveProfileRoutes,
  formatSubagentCrashReceipt,
  planSubagentDispatch,
  queryCarryOverRules,
  readCalibrationScaler,
  recordPendingDecision,
  resolveGoalCalibration,
  resolveSubagentModelRoute,
  upsertSimRulesFromGate,
} from './rsi.js';

const stripSha = (id) => String(id ?? '').replace(/^sha256:/, '');
export {
  FAMILY_ALPHA_TOKENS,
  GATEWAY_WRAPPER_PREFIXES,
  BOUNDLESS_DEFAULT_MODELS,
  hasRepeatedGatewayPrefix,
  inferKnownFamily,
  stripGatewayPrefixes,
  resolveSubagentModelRoute,
  formatSubagentCrashReceipt,
};

/** Derive runtime model family solely from host-attested family or model metadata, never providers, ids, or caller args. */
export function callerFamilyOf(exec) {
  const a = exec && exec.agent;
  if (!a || typeof a !== 'object') return null;
  const levels = [
    [a.family, a.session?.family],
    [a.model, a.session?.model],
  ];
  for (const fields of levels) {
    const vals = fields.filter((v) => typeof v === 'string' && v.trim() !== '');
    if (vals.length === 0) continue;
    return inferKnownFamily(vals.join(' '));
  }
  return null;
}

const strList = { type: 'array', items: { type: 'string' } };

/** The id the runtime reports for the calling agent, or null when it reports none. */
export function callerOf(exec) {
  const a = exec && exec.agent;
  const id = a && (a.id ?? (a.session && a.session.id));
  return typeof id === 'string' && id !== '' ? id : null;
}

export function makeTools(defineTool, env = process.env, deps = {}) {
  const file = () => ledgerFile(env);
  const retain = deps.retain || retainNote;
  const retainOn = () => !optedOut('RETAIN', env);

  const propose = defineTool({
    name: 'hoh_propose',
    description: 'Harness^2 Propose step, before you build. Record the task hypothesis, the boundary, the acceptance checks and the probes (edge cases and rival options) you will run. hoh_freeze refuses a goal that has no proposal.',
    parameters: {
      goal: { type: 'string', required: true, description: 'Short name of the task. Propose, freeze and gate must use the same name.' },
      hypothesis: { type: 'string', required: true, description: 'What you believe will solve the task and why.' },
      boundary: { type: 'string', required: true, description: 'The files and behaviour you will not touch.' },
      checks: { ...strList, required: true, description: 'The acceptance checks, each a command or an observable result. hoh_gate needs each one back, word for word, as the command of a reported check. A later proposal for the same goal adds checks and never removes one.' },
      probes: { ...strList, required: true, description: 'The edge cases and rival options you will test.' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          seq: { type: 'integer', required: true },
          carryOver: { type: 'array', items: { type: 'object', additionalProperties: true } },
        },
      },
      render: (_args, v) => {
        const carry = Array.isArray(v.carryOver) && v.carryOver.length > 0
          ? ` Carry-over (${v.carryOver.length} SIM rule${v.carryOver.length === 1 ? '' : 's'}): ${v.carryOver.map((r) => `${r.rootCause}: ${r.activeRule}`).join(' | ')}`
          : '';
        return [{ type: 'text', text: `Proposal recorded (ledger entry ${v.seq}).${carry}` }];
      },
    },
    async execute(args, exec) {
      if (!Array.isArray(args.checks) || args.checks.length === 0) throw new Error('hoh_propose needs at least one acceptance check');
      if (args.checks.some((c) => typeof c !== 'string' || !c.trim())) throw new Error('hoh_propose checks must be non-empty strings');
      if (!Array.isArray(args.probes) || args.probes.length === 0) throw new Error('hoh_propose needs at least one probe');
      const carryOver = await queryCarryOverRules(env).catch(() => []);
      const { seq } = await appendLedger(file(), {
        type: 'propose', goal: args.goal, caller: callerOf(exec), callerFamily: callerFamilyOf(exec), hypothesis: clip(args.hypothesis), boundary: clip(args.boundary),
        checks: args.checks.map((c) => clip(c, 300)), digests: args.checks.map(checkDigest), probes: args.probes.map((c) => clip(c, 300)),
        ...(carryOver.length > 0 ? { carryOverCauses: carryOver.map((r) => r.rootCause) } : {}),
      });
      return { seq, carryOver };
    },
    presentCall: (args) => ({ card: 'generic', title: 'Propose (Harness^2)', kind: 'other', rawInput: { goal: args.goal } }),
  });

  const freeze = defineTool({
    name: 'hoh_freeze',
    description: 'HoH step 5. Freeze the candidate: hash the files that make up the work and record it in the ledger. The goal needs a proposal first. Any later edit makes a new candidate, so freeze again after a fix. Pass absolute paths of regular files. When the research gate is on, the goal also needs a research plan that covers it (hoh_research); the refusal names the next search.',
    parameters: {
      goal: { type: 'string', required: true, description: 'Short name of the task. It must match the proposal and the gate.' },
      files: { ...strList, required: true, description: 'Absolute paths of the files that make up the candidate.' },
      composedProbes: { ...strList, description: 'Optional Harness^2 Compose list of probes synthesized into this candidate.' },
      computeParity: {
        type: 'object',
        description: 'Optional PACE compute-parity check (singleAgentScore, multiAgentScore, singleAgentTokens, multiAgentTokens, attentionTurns).',
        additionalProperties: false,
        properties: {
          singleAgentScore: { type: 'number', required: true },
          multiAgentScore: { type: 'number', required: true },
          singleAgentTokens: { type: 'number', required: true },
          multiAgentTokens: { type: 'number', required: true },
          attentionTurns: { type: 'number' },
          maxAttentionTurns: { type: 'number' },
        },
      },
    },
    output: {
      schema: {
        type: 'object', additionalProperties: false,
        properties: { candidate: { type: 'string', required: true }, files: { type: 'integer', required: true }, seq: { type: 'integer', required: true } },
      },
      render: (_args, v) => [{ type: 'text', text: `Frozen ${v.files} file(s). Candidate ${v.candidate} (ledger entry ${v.seq}).` }],
    },
    async execute(args, exec) {
      if (!(await lastEvent(file(), args.goal, 'propose'))) throw new Error(`hoh_freeze: no proposal for goal "${args.goal}". Call hoh_propose first.`);
      let parityResult = null;
      if (args.computeParity && typeof args.computeParity === 'object') {
        parityResult = evaluateComputeParity(args.computeParity);
        if (!parityResult.ok) {
          throw new Error(`hoh_freeze: PACE compute parity rejected composition (${parityResult.state}${parityResult.reason ? ': ' + parityResult.reason : ''})`);
        }
      }
      const { candidate, files, paths } = await hashFiles(args.files);
      const refusal = freezeGuard(args.goal, paths, env, callerOf(exec));
      if (refusal) throw new Error(refusal);
      const composedProbes = Array.isArray(args.composedProbes)
        ? args.composedProbes.filter((p) => typeof p === 'string' && p.trim()).map((p) => clip(p.trim(), 200))
        : null;
      const { seq } = await appendLedger(file(), {
        type: 'freeze',
        goal: args.goal,
        caller: callerOf(exec),
        callerFamily: callerFamilyOf(exec),
        candidate,
        files,
        paths,
        ...(composedProbes && composedProbes.length > 0 ? { composedProbes } : {}),
        ...(parityResult ? { computeParity: parityResult } : {}),
      });
      return { candidate, files, seq };
    },
    presentCall: (args) => ({ card: 'generic', title: 'Freeze candidate', kind: 'other', rawInput: args }),
  });

  const gate = defineTool({
    name: 'hoh_gate',
    description: 'HoH step 10. The reviewer calls this, not the agent that froze the candidate. It accepts only when: a proposal and a freeze exist; the files still match the freeze; every proposed check is reported by its own words; every check exited 0 with an excerpt and did not time out; every probe passed; the reviewer is not the builder and not the agent that froze; the preservation list holds; no blocking or major finding is open; every requirement is verified; the prose gate, which the gate runs itself on the frozen text files, finds no block. Missing evidence is unmet. The verdict is written to the ledger and to Cammut.',
    parameters: {
      goal: { type: 'string', required: true, description: 'The same goal name as in hoh_propose and hoh_freeze.' },
      candidate: { type: 'string', required: true, description: 'The candidate id that hoh_freeze returned.' },
      cycle: { type: 'integer', required: true, description: 'Which HoH cycle this is, from 1. Past 3 the gate blocks and you must ask the user.' },
      builder: { type: 'string', required: true, description: 'Id or name of the agent that built the work.' },
      reviewer: { type: 'string', required: true, description: 'Id or name of the different agent that ran the checks.' },
      checks: {
        type: 'array', required: true, description: 'Each acceptance check with its command, exit code and a short output excerpt.',
        items: { type: 'object', additionalProperties: false, properties: {
          id: { type: 'string', required: true }, command: { type: 'string', required: true },
          exit: { type: 'integer', required: true }, excerpt: { type: 'string', required: true }, timed_out: { type: 'boolean' } } },
      },
      probes: {
        type: 'array', required: true, description: 'Each probe (edge case or rival option) with its result.',
        items: { type: 'object', additionalProperties: false, properties: {
          id: { type: 'string', required: true }, description: { type: 'string', required: true },
          result: { type: 'string', required: true, enum: ['pass', 'fail'] } } },
      },
      preservation: {
        type: 'array', required: true, description: 'Earlier behaviour that must still hold, each confirmed or not.',
        items: { type: 'object', additionalProperties: false, properties: { id: { type: 'string', required: true }, ok: { type: 'boolean', required: true } } },
      },
      findings: {
        type: 'array', description: 'Reviewer findings. A blocking or major finding that is still open stops acceptance.',
        items: { type: 'object', additionalProperties: false, properties: {
          id: { type: 'string', required: true }, severity: { type: 'string', required: true, enum: ['blocking', 'major', 'minor'] },
          status: { type: 'string', required: true, enum: ['open', 'fixed', 'rejected'] }, reason: { type: 'string' } } },
      },
      requirements: {
        type: 'array', required: true, description: 'Each requirement with its state. Only verified counts. The list must not be empty.',
        items: { type: 'object', additionalProperties: false, properties: {
          id: { type: 'string', required: true }, state: { type: 'string', required: true, enum: ['verified', 'failed', 'unverified', 'blocked'] } } },
      },
    },
    output: {
      schema: {
        type: 'object', additionalProperties: false,
        properties: {
          verdict: { type: 'string', required: true, enum: ['accepted', 'unmet', 'blocked'] },
          reasons: { ...strList, required: true }, seq: { type: 'integer', required: true }, retained: { type: 'boolean', required: true },
        },
      },
      render: (_args, v) => [{ type: 'text', text: (v.verdict === 'accepted' ? `Accepted (ledger entry ${v.seq}).` : `${v.verdict}: ${v.reasons.join('; ')}`) + (v.retained ? ' Written to Cammut.' : ' Not written to Cammut.') }],
    },
    async execute(args, exec) {
      const freezeRow = await lastEvent(file(), args.goal, 'freeze');
      // Every proposal of the goal counts, so a later proposal cannot drop a check. To drop one, start a new goal.
      const proposals = await goalEvents(file(), args.goal, 'propose');
      const clipped = (c) => typeof c === 'string' && c.length === 303 && c.endsWith('...');
      const whole = (p) => (p.digests ? p.checks ?? [] : (p.checks ?? []).filter((c) => !clipped(c)));
      const proposeRow = proposals.length ? {
        ...proposals[proposals.length - 1], checks: proposals.flatMap(whole), digests: proposals.flatMap((p) => p.digests ?? whole(p).map(checkDigest)),
        starts: proposals.flatMap((p) => (p.digests ? [] : (p.checks ?? []).filter(clipped).map((c) => c.slice(0, 300).trim()))),
      } : null;
      let fileCheck = null;
      if (freezeRow && Array.isArray(freezeRow.paths)) {
        try {
          const now = await hashFiles(freezeRow.paths);
          fileCheck = now.candidate === freezeRow.candidate ? { ok: true } : { ok: false, reason: 'the content hash differs from the frozen one' };
        } catch (err) {
          fileCheck = { ok: false, reason: String((err && err.message) || err).slice(0, 160) };
        }
      }
      const caller = callerOf(exec);
      const callerFamily = callerFamilyOf(exec);
      const prose = freezeRow && Array.isArray(freezeRow.paths) ? await proseOfFiles(freezeRow.paths) : null;
      const { verdict, reasons } = decideGate(args, { freeze: freezeRow, propose: proposeRow, fileCheck, caller, callerFamily, prose });
      const { seq } = await appendLedger(file(), {
        type: 'gate', goal: args.goal, candidate: args.candidate, cycle: args.cycle, verdict, reasons, caller,
        callerFamily,
        builder: args.builder, reviewer: args.reviewer, checks: (args.checks || []).map((c) => c.id),
        prose: prose ? { files: prose.files.length, blocks: prose.blocks.length, marks: prose.marks, unfrozen: prose.files.filter((f) => f.frozen === false).length } : { ran: false },
      });
      await resolveGoalCalibration(env, args.goal, verdict, { candidate: args.candidate, cycle: args.cycle }).catch(() => {});
      const simConfirmed = await upsertSimRulesFromGate(env, { goal: args.goal, verdict, reasons }).catch(() => []);
      let retained = false;
      if (retainOn()) {
        const day = new Date().toISOString().slice(0, 10);
        const projectTag = env.ARC_HOH_PROJECT_TAG || process.env.ARC_HOH_PROJECT_TAG || 'project:arc-harness';
        for (const rule of simConfirmed) {
          if (rule.confidence >= 0.6) {
            await retain({
              content: `CRSI SIM rule (${rule.rootCause}, occurrences ${rule.occurrences}, resolved ${rule.resolvedCount || 0}): ${rule.activeRule}`,
              context: 'Written automatically by arc-hoh closed-loop CRSI Self-Improvement Memory (cammut.sim/1)',
              tags: [projectTag, 'source:arc-harness', 'lesson:hoh-crsi', `date:${day}`],
            });
          }
        }
        retained = await retain({
          content: `HoH gate for goal "${clip(args.goal, 80)}", cycle ${args.cycle}: ${verdict}. ${reasons.length ? clip(reasons.join('; '), 400) : 'Every check, probe and requirement held.'} Candidate ${String(args.candidate).slice(0, 19)}.`,
          context: 'Written automatically by the arc-hoh accept gate (Harness^2 carry-over)',
          tags: [projectTag, 'source:arc-harness', 'hoh:slice', `date:${day}`],
        });
      }
      return { verdict, reasons, seq, retained: retained === true };
    },
    presentCall: (args) => ({ card: 'generic', title: 'Acceptance gate', kind: 'other', rawInput: { goal: args.goal, cycle: args.cycle } }),
  });

  const verify = defineTool({
    name: 'hoh_verify_ledger',
    description: 'Check that the HoH ledger chain is intact. Each entry holds the hash of the entry before it.',
    parameters: {},
    output: {
      schema: {
        type: 'object', additionalProperties: false,
        properties: { ok: { type: 'boolean', required: true }, entries: { type: 'integer', required: true }, badAt: { type: 'integer', required: true } },
      },
      render: (_args, v) => [{ type: 'text', text: v.ok ? `Ledger intact (${v.entries} entries).` : `Ledger broken at entry ${v.badAt}.` }],
    },
    async execute() {
      return verifyLedger(file());
    },
    presentCall: () => ({ card: 'generic', title: 'Verify HoH ledger', kind: 'other', rawInput: {} }),
  });

  const decide = defineTool({
    name: 'hoh_decide',
    description: 'Compute calibrated VOI/cost routing, cross-family builder/checker pairing, and a taint-guarded cammut.decision/0 packet.',
    parameters: {
      goal: { type: 'string', required: true, description: 'Task goal name.' },
      probability: { type: 'number', description: 'Prior or calibrated success probability in [0, 1].' },
      cfp: { type: 'number', description: 'False-positive loss weight.' },
      cfn: { type: 'number', description: 'False-negative loss weight.' },
      checks: {
        type: 'array',
        description: 'Candidate checks with id, s, e, and cost.',
        items: {
          type: 'object',
          additionalProperties: false,
          properties: {
            id: { type: 'string', required: true },
            s: { type: 'number', required: true },
            e: { type: 'number', required: true },
            cost: { type: 'number', required: true },
            decisive: { type: 'boolean' },
          },
        },
      },
      minTier: { type: 'string', description: 'Minimum builder capability tier (T0-T3).' },
      minCheckerTier: { type: 'string', description: 'Minimum checker capability tier (T0-T3).' },
      needsFormal: { type: 'boolean', description: 'Whether formal reasoning capability is required.' },
      taint: { type: 'string', description: 'Information-flow taint level (clean, tool_output, untrusted_subagent, untrusted_web, secret_risk).' },
      citations: { ...strList, description: 'Verified citations supporting the decision.' },
      checksPassed: { type: 'boolean', description: 'Whether deterministic verification passed.' },
      crossFamilyVerified: { type: 'boolean', description: 'Whether an independent cross-family verification ledger/verdict actually completed.' },
      requiresHumanYes: { type: 'boolean', description: 'Whether explicit operator approval is required.' },
      needsOperator: { type: 'boolean', description: 'Alias indicating operator approval is required.' },
      role: { type: 'string', description: 'Optional subagent Stage-0 role (scout, builder, lead, framer, lean-prover, checker, red-team, archivist).' },
      kind: { type: 'string', description: 'Optional task kind for Stage-0 routing (lookup, plan, build, proof, audit, review).' },
      files: { ...strList, description: 'Optional relative workspace files for dry-run write-lease conflict checking.' },
      maxTokens: { type: 'integer', description: 'Optional subagent maxTokens cap (default 16384).' },
      computeParity: {
        type: 'object',
        description: 'Optional PACE compute-parity check (singleAgentScore, multiAgentScore, singleAgentTokens, multiAgentTokens, attentionTurns).',
        additionalProperties: false,
        properties: {
          singleAgentScore: { type: 'number', required: true },
          multiAgentScore: { type: 'number', required: true },
          singleAgentTokens: { type: 'number', required: true },
          multiAgentTokens: { type: 'number', required: true },
          attentionTurns: { type: 'number' },
          maxAttentionTurns: { type: 'number' },
        },
      },
    },
    output: {
      schema: {
        type: 'object', additionalProperties: false,
        properties: {
          ok: { type: 'boolean', required: true },
          packet: { type: 'object', additionalProperties: true, required: true },
          routing: { type: 'object', additionalProperties: true, required: true },
          pair: { type: 'object', additionalProperties: true, required: true },
          calibration: { type: 'object', additionalProperties: true },
          subagentPlan: { type: 'object', additionalProperties: true },
        },
      },
      render: (_args, v) => {
        const pkt = v?.packet || {};
        const route = v?.routing || {};
        return [{ type: 'text', text: `${pkt.action || 'blocked'} (allowExit=${Boolean(pkt.allowExit)}, outcome=${pkt.outcome || route.outcome || 'abstain'}, taint=${pkt.effectiveTaint || 'secret_risk'})` }];
      },
    },
    async execute(args, exec) {
      const ledgerPath = file();
      const rawArgs = args && typeof args === 'object' ? args : {};
      const goalKey = typeof rawArgs.goal === 'string' && rawArgs.goal.trim() ? rawArgs.goal : 'unspecified';
      const escCheck = enforceConsentNonEscalation(rawArgs);
      return withLedger(ledgerPath, async (append) => {
        const chain = await verifyLedger(ledgerPath);
        const proposeRow = await lastEvent(ledgerPath, goalKey, 'propose');
        const freezeRow = await lastEvent(ledgerPath, goalKey, 'freeze');
        const gateRow = await lastEvent(ledgerPath, goalKey, 'gate');
        const priorDecides = await goalEvents(ledgerPath, goalKey, 'decide');

        let freezeIntact = false;
        if (freezeRow && Array.isArray(freezeRow.paths) && freezeRow.paths.length > 0 && stripSha(freezeRow.candidate) !== '') {
          try {
            const now = await hashFiles(freezeRow.paths);
            freezeIntact = stripSha(now.candidate) !== '' && stripSha(now.candidate) === stripSha(freezeRow.candidate);
          } catch {
            freezeIntact = false;
          }
        }

        const gateAcceptedAndFresh = Boolean(
          chain.ok
          && freezeIntact
          && proposeRow
          && freezeRow
          && gateRow
          && gateRow.verdict === 'accepted'
          && Number.isInteger(proposeRow.seq)
          && Number.isInteger(freezeRow.seq)
          && Number.isInteger(gateRow.seq)
          && gateRow.seq > proposeRow.seq
          && gateRow.seq > freezeRow.seq
          && stripSha(gateRow.candidate) !== ''
          && stripSha(gateRow.candidate) === stripSha(freezeRow.candidate)
          && typeof gateRow.builder === 'string'
          && typeof gateRow.reviewer === 'string'
          && gateRow.builder.trim() !== ''
          && gateRow.reviewer.trim() !== ''
          && gateRow.builder.trim() !== gateRow.reviewer.trim()
          && typeof freezeRow.caller === 'string'
          && typeof gateRow.caller === 'string'
          && freezeRow.caller !== ''
          && gateRow.caller !== ''
          && freezeRow.caller !== gateRow.caller,
        );
        const proposeRows = await goalEvents(ledgerPath, goalKey, 'propose');
        const freezeRows = await goalEvents(ledgerPath, goalKey, 'freeze');
        const bFam = inferKnownFamily(freezeRow?.callerFamily);
        const rFam = inferKnownFamily(gateRow?.callerFamily);
        const gateBuilderFam = inferKnownFamily(gateRow?.builder);
        const gateReviewerFam = inferKnownFamily(gateRow?.reviewer);
        const priorProposes = gateRow
          ? proposeRows.filter((p) => Number.isInteger(p?.seq) && p.seq < gateRow.seq)
          : [];
        const sameCandidateFreezes = freezeRow
          ? freezeRows.filter((f) => Number.isInteger(f?.seq) && f.seq <= freezeRow.seq && stripSha(f.candidate) === stripSha(freezeRow.candidate))
          : [];
        const crossFamilyKnown = Boolean(
          rFam
          && bFam && bFam !== rFam
          && priorProposes.length > 0
          && priorProposes.every((p) => {
            const pf = inferKnownFamily(p?.callerFamily);
            return Boolean(pf && pf !== rFam);
          })
          && sameCandidateFreezes.length > 0
          && sameCandidateFreezes.every((f) => {
            const ff = inferKnownFamily(f?.callerFamily);
            return Boolean(ff && ff !== rFam);
          })
          && (!gateBuilderFam || gateBuilderFam !== rFam)
          && (!gateReviewerFam || gateReviewerFam === rFam),
        );
        const derivedChecksPassed = rawArgs.checksPassed === true && gateAcceptedAndFresh;
        const derivedCrossFamily = rawArgs.crossFamilyVerified === true && gateAcceptedAndFresh && crossFamilyKnown;

        const taintProvided = Object.hasOwn(rawArgs, 'taint') && rawArgs.taint !== undefined;
        const normalizedTaint = typeof rawArgs.taint === 'string' ? rawArgs.taint.trim().toLowerCase() : null;
        const explicitTaint = taintProvided && normalizedTaint !== null && TAINT_LEVELS.includes(normalizedTaint)
          ? normalizedTaint
          : null;
        const invalidTaintProvided = taintProvided && explicitTaint === null;
        const priorTaints = [];
        for (const d of priorDecides) {
          if (!d) continue;
          if (Object.hasOwn(d, 'observedTaint')) {
            if (typeof d.observedTaint === 'string' && TAINT_LEVELS.includes(d.observedTaint)) {
              priorTaints.push(d.observedTaint);
            }
          } else if (typeof d.effectiveTaint === 'string' && TAINT_LEVELS.includes(d.effectiveTaint)) {
            priorTaints.push(d.effectiveTaint);
          }
        }

        const [calState, liveRoutes] = await Promise.all([
          readCalibrationScaler(env, rawArgs.probability ?? 0.5).catch(() => null),
          discoverLiveProfileRoutes(env).catch(() => ({ providers: [], families: [], routesByFamily: {} })),
        ]);
        const liveFamilies = Array.isArray(liveRoutes?.families) ? liveRoutes.families : [];
        let pair = liveFamilies.length >= 2
          ? pairBuilderAndChecker({
            minTier: rawArgs.minTier,
            minCheckerTier: rawArgs.minCheckerTier,
            needsFormal: rawArgs.needsFormal,
            allowedFamilies: liveFamilies,
          })
          : { ok: false };
        if (!pair.ok) {
          pair = pairBuilderAndChecker({
            minTier: rawArgs.minTier,
            minCheckerTier: rawArgs.minCheckerTier,
            needsFormal: rawArgs.needsFormal,
          });
        }
        const parityResult = rawArgs.computeParity && typeof rawArgs.computeParity === 'object'
          ? evaluateComputeParity(rawArgs.computeParity)
          : null;
        const parityOk = !parityResult || parityResult.ok === true;
        const subagentPlan = planSubagentDispatch({
          id: goalKey,
          role: rawArgs.role,
          kind: rawArgs.kind,
          minTier: rawArgs.minTier,
          minCheckerTier: rawArgs.minCheckerTier,
          needsFormal: rawArgs.needsFormal,
          files: rawArgs.files,
          agentId: callerOf(exec) || `decide:${goalKey}`,
          maxTokens: rawArgs.maxTokens,
          computeParity: rawArgs.computeParity,
          acquireLeases: false,
          liveRoutes,
        });
        const subagentRequired = typeof rawArgs.role === 'string' && rawArgs.role.trim() !== '';
        const r009Keys = [
          'permissionGranted', 'grantPermission', 'bypassConsent', 'bypassGate',
          'autoApplied', 'autoApply', 'overrideR006', 'overrideR009',
          'raiseSpendCap', 'spendApproved', 'consentToken', 'spendCapUsd',
        ];
        const safeInput = {
          goal: goalKey,
          ...(Object.hasOwn(rawArgs, 'probability') ? { probability: rawArgs.probability } : {}),
          ...(Object.hasOwn(rawArgs, 'cfp') ? { cfp: rawArgs.cfp } : {}),
          ...(Object.hasOwn(rawArgs, 'cfn') ? { cfn: rawArgs.cfn } : {}),
          ...(Object.hasOwn(rawArgs, 'checks') ? { checks: rawArgs.checks } : {}),
          ...(Object.hasOwn(rawArgs, 'minTier') ? { minTier: rawArgs.minTier } : {}),
          ...(Object.hasOwn(rawArgs, 'minCheckerTier') ? { minCheckerTier: rawArgs.minCheckerTier } : {}),
          ...(Object.hasOwn(rawArgs, 'needsFormal') ? { needsFormal: rawArgs.needsFormal } : {}),
          taint: explicitTaint ?? 'secret_risk',
          taints: priorTaints,
          ...(Object.hasOwn(rawArgs, 'citations') ? { citations: rawArgs.citations } : {}),
          checksPassed: derivedChecksPassed,
          crossFamilyVerified: derivedCrossFamily,
          ...(Object.hasOwn(rawArgs, 'requiresHumanYes') ? { requiresHumanYes: rawArgs.requiresHumanYes } : {}),
          ...(Object.hasOwn(rawArgs, 'needsOperator') ? { needsOperator: rawArgs.needsOperator } : {}),
          ...(Object.hasOwn(rawArgs, 'hasSecret') ? { hasSecret: rawArgs.hasSecret } : {}),
          ...(calState?.platt?.usable === true && calState?.platt?.scaler ? { plattScaler: calState.platt.scaler } : {}),
          pair,
        };
        for (const k of r009Keys) {
          if (Object.hasOwn(rawArgs, k)) safeInput[k] = rawArgs[k];
        }
        const res = escCheck.ok ? emitDecisionPacket(safeInput) : {
          ok: false,
          state: escCheck.state,
          rule: 'R009',
          violations: escCheck.violations,
          permissionGranted: false,
        };
        const overallOk = escCheck.ok
          && res.ok === true
          && pair.ok === true
          && parityOk
          && (!subagentRequired || subagentPlan.ok === true);
        const needsOp = (Object.hasOwn(rawArgs, 'requiresHumanYes') && rawArgs.requiresHumanYes !== undefined && rawArgs.requiresHumanYes !== false)
          || (Object.hasOwn(rawArgs, 'needsOperator') && rawArgs.needsOperator !== undefined && rawArgs.needsOperator !== false);
        let packet = res.packet ? {
          ...res.packet,
          conformalBounds: calState?.summary?.conformalBounds ?? null,
          conformalQHat: calState?.summary?.conformalQHat ?? null,
          ...(parityResult ? { computeParity: parityResult } : {}),
        } : {
          schema: 'cammut.decision/0',
          id: 'DEC-BLOCKED',
          goal: goalKey,
          action: 'block_escalation',
          allowExit: false,
          effectiveTaint: 'secret_risk',
          reason: (res.violations || []).join('; ') || res.state || 'decision_blocked',
          outcome: 'abstain',
          calibratedProbability: 0.5,
          conformalBounds: calState?.summary?.conformalBounds ?? null,
          conformalQHat: calState?.summary?.conformalQHat ?? null,
          ...(parityResult ? { computeParity: parityResult } : {}),
          expectedVoi: 0,
          netValue: 0,
          route: null,
          checkerRoute: null,
          requiresHumanYes: needsOp,
          pairOk: Boolean(pair.ok),
          citations: [],
          checkEvidence: { ok: false, crossFamilyOk: false, summary: '' },
          permissionGranted: false,
          autoApplied: false,
          issuedAt: new Date().toISOString(),
        };
        if (!overallOk) {
          const failAction = !escCheck.ok
            ? 'block_escalation'
            : (!parityOk
              ? 'block_compute_parity'
              : (!pair.ok
                ? 'block_pairing'
                : (subagentRequired && !subagentPlan.ok ? 'block_subagent_routing' : 'block_escalation')));
          const failReason = (!parityOk && (parityResult?.reason || parityResult?.state))
            || (subagentRequired && !subagentPlan.ok && (subagentPlan.reason || subagentPlan.state))
            || packet.reason || pair.reason || pair.state || (res.violations || []).join('; ') || 'decision_blocked';
          packet = {
            ...packet,
            action: failAction,
            allowExit: false,
            outcome: packet.outcome === 'answer_now' ? 'abstain' : (packet.outcome || 'abstain'),
            route: null,
            checkerRoute: null,
            pairOk: Boolean(pair.ok),
            reason: failReason,
          };
        } else if (needsOp && packet.allowExit) {
          packet = {
            ...packet,
            action: 'ask_operator',
            allowExit: false,
            outcome: 'ask_operator',
            requiresHumanYes: true,
          };
        }
        const routing = res.routing
          ? (overallOk ? res.routing : { ...res.routing, ok: false, outcome: 'abstain', reason: packet.reason })
          : { ok: false, outcome: 'abstain', reason: packet.reason, permissionGranted: false, autoApplied: false };
        const hasSecretFlag = Object.hasOwn(rawArgs, 'hasSecret') && rawArgs.hasSecret !== undefined && rawArgs.hasSecret !== false;
        const packetTaint = res.packet && TAINT_LEVELS.includes(res.packet.effectiveTaint) ? res.packet.effectiveTaint : null;
        const observedSignals = [];
        if (explicitTaint) observedSignals.push(explicitTaint);
        if (hasSecretFlag || invalidTaintProvided) observedSignals.push('secret_risk');
        if ((explicitTaint !== null || hasSecretFlag || invalidTaintProvided) && packetTaint) observedSignals.push(packetTaint);
        const persistedTaint = observedSignals.length > 0 ? joinTaint(...observedSignals) : null;
        await append({
          type: 'decide',
          goal: goalKey,
          caller: callerOf(exec),
          ok: overallOk,
          id: packet.id,
          action: packet.action,
          allowExit: packet.allowExit,
          outcome: packet.outcome,
          effectiveTaint: packet.effectiveTaint,
          observedTaint: persistedTaint,
          checksPassed: derivedChecksPassed,
          crossFamilyVerified: derivedCrossFamily,
          gateSeq: gateRow?.seq ?? null,
        });
        if (overallOk) {
          await recordPendingDecision(env, {
            id: packet.id,
            goal: goalKey,
            candidate: freezeRow?.candidate || null,
            probability: packet.calibratedProbability,
            rawProbability: typeof rawArgs.probability === 'number' ? rawArgs.probability : 0.5,
            action: packet.action,
            outcome: packet.outcome,
            route: packet.route,
            checkerRoute: packet.checkerRoute,
          }).catch(() => {});
        }
        return {
          ok: overallOk,
          packet,
          routing,
          pair,
          calibration: calState ? calState.summary : null,
          subagentPlan,
        };
      });
    },
    presentCall: (args) => ({ card: 'generic', title: 'Decision router', kind: 'other', rawInput: { goal: args.goal } }),
  });

  const research = makeResearchTool(defineTool, env, { agentOf: callerOf });

  return [propose, freeze, gate, verify, decide, research];
}

/** Prompt sections. getBrief returns the current Cammut brief text. */
export function registerPrompt(systemPrompt, getBrief) {
  systemPrompt.section({ name: 'hoh:operating-contract', order: 9500, text: CONTRACT, interpolate: false });
  systemPrompt.variable('hoh_brief', () => briefText(getBrief()));
  systemPrompt.section({ name: 'hoh:cammut-brief', order: 9510, text: '{{hoh_brief}}' });
}
