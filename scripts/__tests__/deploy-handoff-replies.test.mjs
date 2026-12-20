import test from "node:test";
import assert from "node:assert/strict";

import {
  ABSENT_PREFIX,
  ANSWER_FORMAT_EPOCH,
  ANSWER_STATES,
  CONTAINMENT_VERDICTS,
  DELIVERY_ABSENCE_CODES,
  FREEZE_ABSENCE_CODES,
  FREEZE_ABSENCE_EVIDENCE_KEY,
  FREEZE_KEYS,
  FREEZE_TTL_S,
  MEASURED_FIGURES,
  TARGET_PREDICATE_EPOCH,
  checkAnswerRecord,
  checkDeliveryComparison,
  checkMeasuredFigures,
  checkTargetShape,
  classifyRecord,
  parseFreezeField,
  parseHeader,
  parseTargetSha,
  scanChannelFiles,
  splitRecords,
} from "../lib/deploy-handoff-record.mjs";

/*
 * FNXC:DeployHandoffReply 2026-11-29-15:35:
 * Fixtures here are byte-shapes copied from the live channel, not invented ideals: the CLOSED row is
 * `D-0014K2` (the answer that really closed a deploy and hid its figures in `notes:`), the short
 * STAGED-WAITING row is the guard shape, and the open-window `freeze:` row is the shape the freeze
 * owner's `cleared NONE - poistka ticku` arm implies. A fixture that never existed would prove the
 * parser agrees with itself, which is worth nothing.
 */

/** Post-epoch instant used by fixtures that must be judged rather than filed as history. */
const RECENT = "2027-01-05T10:00:00Z";
const RECENT_CLEAR = "2027-01-05T10:12:30Z";

const FIGURES_BLOCK = [
  "  - prod HEAD: 239e9a431bfd690455d983e3c0bbb320a14a6095 (obsahuje target: 239e9a431bfd690455d983e3c0bbb320a14a6095 ANO, lag 0)",
  "  - build: packages/cli/dist/bin.js mtime 2027-01-05T09:58:11",
  "  - engine: MainPID 536126 start 2027-01-05T10:11:02",
  "  - board: :4040 pid 412993, etime 00:00:41, /api/health status ok, engine available true",
  "  - oproti procesu: cerstvy (build mtima je starsia ako start procesu)",
  "  - cas merania: 2027-01-05T10:12:29Z",
].join("\n");

const COMPLIANT_DEPLOY = `## D-0099R - ${RECENT} - DEPLOYER -> CEO - DEPLOYED
- state: CLOSED
- action: DEPLOY
- target: main@239e9a431bfd690455d983e3c0bbb320a14a6095 - fix something
- freeze: written=${RECENT} cleared=${RECENT_CLEAR} duration=750 age=- stale=no via=enginePaused-settings
- measured:
${FIGURES_BLOCK}
- notes: nasadene
`;

const D0014K2_PROSE_ONLY = `## D-0014K2R - ${RECENT} - DEPLOYER -> CEO - DEPLOYED
- state: CLOSED
- action: DEPLOY
- target: main@239e9a431bfd690455d983e3c0bbb320a14a6095 - feat: surface merge-claim lapsed verdict
- notes: PREDMET NASADENY je v produkcii. Merane po dokonceni: prod=239e9a431bfd690455d983e3c0bbb320a14a6095 engine=536126 board=<empty>.
- kto to nasadil: deployer pi agent
`;

const STAGED_WAITING_SHORT = `## D-0100R - ${RECENT} - DEPLOYER -> CEO - STAGED-WAITING
- state: STAGED-WAITING
- action: DEPLOY
- target: main@239e9a431bfd690455d983e3c0bbb320a14a6095
- freeze: written=${RECENT} cleared=NONE duration=- age=640 stale=no via=enginePaused-settings
- measured:
  - prod HEAD: 239e9a431bfd690455d983e3c0bbb320a14a6095 (obsahuje target: 239e9a431bfd690455d983e3c0bbb320a14a6095 ANO, lag 0)
  - build: packages/cli/dist/bin.js mtime 2027-01-05T09:58:11
  - engine: MainPID 536126 start 2027-01-05T10:11:02
  - board: :4040 pid 412993, /api/health status ok
  - cas merania: 2027-01-05T10:12:29Z
- notes: stavba caka na aktvacne okno
`;

const MEASURE_ONLY = `## D-0101R - ${RECENT} - DEPLOYER -> CEO - MEASURED
- state: MEASURED
- action: MEASURE-ONLY
- measured:
${FIGURES_BLOCK}
`;

function onlyRecord(text) {
  const records = splitRecords(text);
  assert.equal(records.length, 1, "fixture must hold exactly one record");
  return records[0];
}

function findingsOf(text) {
  return checkAnswerRecord(onlyRecord(text)).findings;
}

function rulesOf(text) {
  return findingsOf(text).map((f) => f.rule);
}

function freezeOk(line) {
  const parsed = parseFreezeField(`- freeze: ${line}`);
  return parsed;
}

test("a compliant DEPLOY answer satisfies the guide", () => {
  assert.deepEqual(findingsOf(COMPLIANT_DEPLOY), []);
  const classification = classifyRecord(onlyRecord(COMPLIANT_DEPLOY));
  assert.equal(classification.kind, "answer");
  assert.equal(classification.state, "CLOSED");
  assert.equal(classification.requiresFreeze, true);
});

test("the prose-only CLOSED row that closed a real deploy is reported for both missing fields", () => {
  const findings = findingsOf(D0014K2_PROSE_ONLY);
  const rules = findings.map((f) => f.rule);
  assert.ok(rules.includes("missing measured block"), `missing measured block in ${rules.join(", ")}`);
  assert.ok(rules.includes("missing freeze"), `missing freeze in ${rules.join(", ")}`);
  // The figures hidden inside `notes:` must not be credited: `prod=` inside prose is not a field.
  assert.ok(!rules.some((r) => r === "measured figure"), "notes prose is not a measured figure");
});

test("the short STAGED-WAITING shape is reported for the missing figure only", () => {
  const findings = findingsOf(STAGED_WAITING_SHORT);
  assert.equal(findings.length, 1, JSON.stringify(findings));
  assert.match(findings[0].detail, /oproti procesu:/);
});

test("a MEASURE-ONLY answer needs measured figures but never a freeze window", () => {
  assert.deepEqual(findingsOf(MEASURE_ONLY), []);
  assert.equal(classifyRecord(onlyRecord(MEASURE_ONLY)).requiresFreeze, false);
});

test("CLAIMED, VOID, a state-less row and a foreign direction are never answers", () => {
  const cases = [
    [`## D-0017K - ${RECENT} - DEPLOYER -> CEO - CLAIMED\n- state: CLAIMED\n- measured-at-claim: 2027-01-05T09:00:00Z\n`, "lock"],
    [`## D-0018V - ${RECENT} - DEPLOYER -> CEO - VOID\n- state: VOID\n`, "retraction"],
    [`## D-ROT-001 - ${RECENT} - DEPLOYER -> CEO - ROTATION\n- moved: 12 records\n`, "bookkeeping"],
    [`## D-0047V - ${RECENT} - CEO -> DEPLOYER - CLOSED-VERIFIED\n- state: CLOSED\n`, "direction"],
    [`## D-0048T - ${RECENT} - TICK -> DEPLOYER - REQUEST\n- state: OPEN\n- action: DEPLOY\n`, "direction"],
  ];
  for (const [text, why] of cases) {
    const classification = classifyRecord(onlyRecord(text));
    assert.equal(classification.kind, "other", `${why}: ${classification.kind}`);
  }
  assert.equal(rulesOf(`## D-0017K - ${RECENT} - DEPLOYER -> CEO - CLAIMED\n- state: CLAIMED\n`).length, 0, "a CLAIMED row reports nothing");
});

test("the closed answer population is an allowlist, not a negation", () => {
  for (const state of ANSWER_STATES) {
    const text = `## D-0102R - ${RECENT} - DEPLOYER -> CEO - X\n- state: ${state}\n- action: MEASURE-ONLY\n`;
    assert.equal(classifyRecord(onlyRecord(text)).kind, "answer", state);
  }
  const unknown = classifyRecord(onlyRecord(`## D-0103R - ${RECENT} - DEPLOYER -> CEO - X\n- state: WITNESS\n`));
  assert.equal(unknown.kind, "other");
});

test("every documented absence code parses in every boundary slot", () => {
  assert.deepEqual(
    [...FREEZE_ABSENCE_CODES].sort(),
    [
      "claim-epoch-missing",
      "claim-expired",
      "cleared-before-reply",
      "marker-field-missing",
      "marker-missing",
      "marker-unreadable",
      "not-this-writer",
      "record-not-found",
    ],
  );
  for (const code of FREEZE_ABSENCE_CODES) {
    const parsed = freezeOk(
      `written=${ABSENT_PREFIX}${code} cleared=${ABSENT_PREFIX}${code} duration=- age=- stale=no via=${ABSENT_PREFIX}${code}`,
    );
    assert.deepEqual(parsed.violations, [], code);
    assert.equal(parsed.ok, true, code);
  }
  const invented = freezeOk(
    "written=ABSENT:i-forgotten cleared=ABSENT:i-forgotten duration=- age=- stale=no via=ABSENT:i-forgotten",
  );
  assert.ok(invented.violations.length > 0, "an undocumented code is a violation, never a pass");
});

/*
 * FNXC:DeployHandoffReply 2026-12-20-13:14:
 * The delivery-predicate vocabulary (RUFU-1306). The writer's refusal fallbacks name these absence
 * codes, so the checker must accept them in every boundary slot — a refusal that the checker reports
 * as an invented code would make the honest fallback un-writable.
 */
test("the delivery-predicate absence codes parse in every boundary slot", () => {
  assert.deepEqual(
    [...DELIVERY_ABSENCE_CODES].sort(),
    ["git-unavailable", "predicate-unavailable", "prod-repo-missing", "target-unresolvable"],
  );
  for (const code of DELIVERY_ABSENCE_CODES) {
    const parsed = freezeOk(
      `written=${ABSENT_PREFIX}${code} cleared=${ABSENT_PREFIX}${code} duration=- age=- stale=no via=${ABSENT_PREFIX}${code}`,
    );
    assert.deepEqual(parsed.violations, [], code);
    assert.equal(parsed.ok, true, code);
    const figure = onlyRecord(`## D-0110R - ${RECENT} - DEPLOYER -> CEO - HELD
- state: HELD
- action: MEASURE-ONLY
- measured:
${MEASURED_FIGURES.map((f) => `  - ${f.token.replace(/:$/, "")}: ${ABSENT_PREFIX}${code}`).join("\n")}
`);
    assert.deepEqual(checkMeasuredFigures(figure), [], code);
  }
});

test("the containment verdict vocabulary is the closed ANO/NE pair", () => {
  assert.deepEqual([...CONTAINMENT_VERDICTS], ["ANO", "NE"]);
});

test("parseTargetSha accepts the observed spellings and refuses everything else", () => {
  const sha = "239e9a431bfd690455d983e3c0bbb320a14a6095";
  assert.deepEqual(parseTargetSha(sha), { candidate: sha, ok: true });
  assert.deepEqual(parseTargetSha(`main@${sha} - fix something`), { candidate: sha, ok: true });
  assert.deepEqual(parseTargetSha(`${sha} extra words`), { candidate: sha, ok: true });
  assert.deepEqual(parseTargetSha(`  main@${sha}  `), { candidate: sha, ok: true });
  assert.equal(parseTargetSha("main@239e9a431bfd - fix something").ok, false, "a 12-character abbreviation is a name, not a SHA");
  assert.equal(parseTargetSha("main tip").ok, false);
  assert.equal(parseTargetSha("").ok, false);
  assert.equal(parseTargetSha("main@").ok, false);
  assert.equal(parseTargetSha(sha.toUpperCase()).ok, false, "only lowercase hex is a target");
});

test("a writer-refused answer stays checker-valid, because a refusal is not a silence", () => {
  // Mirrors the refusal shape documented in docs/deploy-handoff.md and pasted from the block's own
  // instruction block. If a refusal code ever leaves FREEZE_ABSENCE_CODES, the protocol would be
  // telling writers to answer with a record the auditor rejects, and this test is where that shows up.
  const code = "claim-expired";
  const absent = `ABSENT:${code}`;
  const findings = findingsOf(`## D-0199R - ${RECENT} - DEPLOYER -> CEO - DEPLOYED
- state: CLOSED
- action: DEPLOY
- target: 0123456789abcdef0123456789abcdef01234567
- freeze: written=${absent} cleared=${absent} duration=- age=- stale=no via=enginePaused-settings
- freeze-absence-evidence: ${RECENT} writer=redeploy-on-landing S1=refused:${code} S2=refused:${code} S3=refused:${code}
- measured:
${MEASURED_FIGURES.map((f) => `  - ${f.token.replace(/:$/, "")}: ${f.token === "cas merania:" ? RECENT : absent}`).join("\n")}
`);
  assert.deepEqual(findings, [], "a refusal names every slot instead of leaving any of them blank");
});

test("NONE, already-unfrozen and ABSENT:cleared-before-reply stay three distinct observations", () => {
  const none = freezeOk(`written=${RECENT} cleared=NONE duration=- age=${FREEZE_TTL_S - 60} stale=no via=enginePaused-settings`);
  const unfrozen = freezeOk(`written=${RECENT} cleared=already-unfrozen duration=- age=180 stale=no via=enginePaused-settings`);
  const clearedBeforeReply = freezeOk(
    `written=${RECENT} cleared=${ABSENT_PREFIX}cleared-before-reply duration=- age=900 stale=no via=enginePaused-settings`,
  );
  for (const parsed of [none, unfrozen, clearedBeforeReply]) {
    assert.deepEqual(parsed.violations, [], JSON.stringify(parsed.violations));
  }
  assert.equal(none.fields.cleared, "NONE");
  assert.equal(unfrozen.fields.cleared, "already-unfrozen");
  assert.equal(clearedBeforeReply.fields.cleared, `${ABSENT_PREFIX}cleared-before-reply`);
});

test("an open window past the insurance bound must say stale=yes", () => {
  const overBound = freezeOk(
    `written=${RECENT} cleared=NONE duration=- age=${FREEZE_TTL_S + 60} stale=yes via=expiry-tick`,
  );
  assert.deepEqual(overBound.violations, []);
  const lying = freezeOk(`written=${RECENT} cleared=NONE duration=- age=${FREEZE_TTL_S + 60} stale=no via=expiry-tick`);
  assert.ok(lying.violations.some((v) => v.includes("stale")));
});

test("a duration that disagrees with its own boundaries fails", () => {
  const bad = freezeOk(`written=${RECENT} cleared=${RECENT_CLEAR} duration=99999 age=- stale=no via=enginePaused-settings`);
  assert.ok(bad.violations.some((v) => v.includes("duration")));
  const good = freezeOk(`written=${RECENT} cleared=${RECENT_CLEAR} duration=750 age=- stale=no via=enginePaused-settings`);
  assert.deepEqual(good.violations, []);
});

test("written=ABSENT:marker-missing passes with an empty duration and age", () => {
  const parsed = freezeOk(
    `written=${ABSENT_PREFIX}marker-missing cleared=${ABSENT_PREFIX}not-this-writer duration=- age=- stale=no via=enginePaused-settings`,
  );
  assert.deepEqual(parsed.violations, []);
  const withNumbers = freezeOk(
    `written=${ABSENT_PREFIX}marker-missing cleared=${ABSENT_PREFIX}not-this-writer duration=60 age=60 stale=no via=enginePaused-settings`,
  );
  assert.ok(withNumbers.violations.length > 0, "an unobserved window cannot carry numbers");
});

test("an unknown key, a missing key and an unparseable instant are violations, never silent passes", () => {
  const unknownKey = freezeOk(`written=${RECENT} cleared=${RECENT_CLEAR} duration=750 age=- stale=no via=enginePaused-settings mechanism=settings`);
  assert.ok(unknownKey.violations.some((v) => v.includes("mechanism")));
  const missing = freezeOk(`written=${RECENT} cleared=${RECENT_CLEAR} duration=750 stale=no via=enginePaused-settings`);
  assert.ok(missing.violations.some((v) => v.includes("'age'")));
  const slovencina = freezeOk(
    "written=ZIADNY · cleared=ZIADNY · dovod: mechanizmus este neexistuje",
  );
  assert.ok(slovencina.violations.length > 0, "the pre-change middle-dot shape is not the documented grammar");
  const commaShape = freezeOk("written 2027-01-05T10:00:00Z, cleared 2027-01-05T10:12:00Z, duration 720, via PUT /api/settings enginePaused");
  assert.ok(commaShape.violations.length > 0, "the pre-change comma shape is not the documented grammar");
});

test("three header spellings parse, and neither degenerate one is dropped", () => {
  const classic = parseHeader("## D-0007R - 2026-11-23T10:31:00Z - DEPLOYER -> CEO - DEPLOYED");
  assert.equal(classic.id, "D-0007R");
  assert.equal(classic.instant, "2026-11-23T10:31:00Z");
  assert.deepEqual(classic.direction, { from: "DEPLOYER", to: "CEO" });
  assert.equal(classic.verb, "DEPLOYED");

  const rotated = parseHeader("## D-ROT-001 - 2026-11-27T00:00:00Z - DEPLOYER -> CEO - ROTATION");
  assert.equal(rotated.id, "D-ROT-001");

  const emDash = parseHeader("## D-0047V - CLOSED-VERIFIED, RUFU-1222 (03:53:14Z)");
  assert.equal(emDash.id, "D-0047V");
  assert.equal(emDash.direction, null);
  assert.equal(emDash.instant, null);

  const noInstant = parseHeader("## D-0049R - DEPLOYER -> CEO - DEPLOYED");
  assert.equal(noInstant.direction && noInstant.direction.from, "DEPLOYER");
  assert.equal(noInstant.instant, null);
});

test("a header this grammar cannot read is proven history by the append-only order, not skipped", () => {
  const text = `## D-0047V - CLOSED-VERIFIED, RUFU-1222 (03:53:14Z)\n- state: CLOSED\n## D-0050 - 2026-02-01T00:00:00Z - CEO -> TICK - ACK\n- state: ACK\n`;
  const scan = scanChannelFiles(() => text, ["HANDOFF.md"], { since: "2026-06-01T00:00:00Z" });
  assert.equal(scan.files[0].headerUnparseable, 1);
  assert.equal(scan.files[0].answers, 0);
  // Protocol rule 1 (append-only) bounds this record by the dated record that follows it, so it is
  // provably older than the epoch and stays silent.
  assert.equal(scan.files[0].legacyByOrder, 1, "the ordering bound is what made it history");
  assert.equal(scan.files[0].errors, 0);
});

test("an unreadable header with nothing after it to date it is reported, not waved through", () => {
  // The dangerous position is exactly the one an append-only log puts new work in: at the end, with no
  // later record to bound it. A checker that counted this as history would agree that a channel whose
  // newest records are unreadable is a clean one.
  const text = `## D-0047V - CLOSED-VERIFIED, RUFU-1222 (03:53:14Z)\n- state: CLOSED\n`;
  const scan = scanChannelFiles(() => text, ["HANDOFF.md"], { since: "2026-06-01T00:00:00Z" });
  assert.equal(scan.files[0].headerUnparseable, 1);
  assert.equal(scan.files[0].legacyByOrder, 0);
  assert.equal(scan.files[0].errors, 1);
  assert.match(scan.findings[0].detail, /no `FROM -> TO` direction/);
  assert.match(scan.findings[0].detail, /cannot be shown to be history/);
});

test("a record with no header instant is dated by its own body when the body carries one", () => {
  const text = `## D-0049R - DEPLOYER -> CEO - DEPLOYED\n- state: CLOSED\n- action: DEPLOY\n- cas merania: 2026-03-04T05:06:07Z\n`;
  const scan = scanChannelFiles(() => text, ["HANDOFF.md"], { since: "2026-06-01T00:00:00Z" });
  assert.equal(scan.files[0].undated, 1);
  assert.equal(scan.files[0].legacyByOrder, 1, "the body's own instant is older than the epoch");
  assert.equal(scan.files[0].errors, 0);
});

test("a record with no instant anywhere is undated and reported", () => {
  const text = `## D-0049R - DEPLOYER -> CEO - DEPLOYED\n- state: CLOSED\n- action: DEPLOY\n`;
  const scan = scanChannelFiles(() => text, ["HANDOFF.md"], { since: "2026-01-01T00:00:00Z" });
  assert.equal(scan.files[0].undated, 1);
  assert.equal(scan.files[0].errors, 1);
  assert.match(scan.findings[0].rule, /undated/);
});

test("a record written before the epoch is legacy history, not drift", () => {
  const legacy = `## D-0014K2R - 2026-11-27T12:00:00Z - DEPLOYER -> CEO - DEPLOYED
- state: CLOSED
- action: DEPLOY
- notes: Merane po dokonceni: prod=239e9a431bfd690455d983e3c0bbb320a14a6095
`;
  const asLegacy = scanChannelFiles(() => legacy, ["HANDOFF.md"]);
  assert.equal(asLegacy.files[0].legacy, 1);
  assert.equal(asLegacy.files[0].answers, 1);
  assert.equal(asLegacy.files[0].withFreeze, 0);
  assert.equal(asLegacy.files[0].errors, 0);
  assert.equal(asLegacy.epoch, ANSWER_FORMAT_EPOCH);

  const asDrift = scanChannelFiles(() => legacy, ["HANDOFF.md"], { since: "2026-11-23T00:00:00Z" });
  assert.equal(asDrift.files[0].legacy, 0);
  assert.equal(asDrift.files[0].errors, 2, "the same row is two violations once the rule applies to it");
  assert.deepEqual(
    asDrift.findings.map((f) => f.rule).sort(),
    ["missing freeze", "missing measured block"],
  );
});

test("no record is dropped: every header in the file is counted", () => {
  const text = [
    "protocol preamble, not a record",
    "",
    COMPLIANT_DEPLOY,
    D0014K2_PROSE_ONLY,
    MEASURE_ONLY,
    "## D-0047V - CLOSED-VERIFIED, RUFU-1222 (03:53:14Z)",
    "## D-0049R - DEPLOYER -> CEO - DEPLOYED",
  ].join("\n");
  const scan = scanChannelFiles(() => text, ["HANDOFF.md"], { since: "2026-01-01T00:00:00Z" });
  const counts = scan.files[0];
  assert.equal(counts.records, 5);
  assert.equal(counts.answers + counts.other + counts.undated + counts.headerUnparseable, counts.records);
  assert.equal(counts.answers, 3);
});

/* -----------------------------------------------------------------------------------------------
 * FNXC:DeployHandoffReply 2026-12-20-13:14:
 * The target rules (RUFU-1306). They carry their own epoch floor — the later of --since and
 * TARGET_PREDICATE_EPOCH — so pre-epoch history is never re-judged by a rule that did not exist when
 * it was written. The chain fixture reconstructs the real D-0114 shape: a request whose target is a
 * 12-character abbreviation, an answer still stating delivery with the equality vocabulary, an answer
 * asserting containment, and a later re-open of the same resolved target.
 * ----------------------------------------------------------------------------------------------- */

const TARGET_SHA = "239e9a431bfd690455d983e3c0bbb320a14a6095";
const ABSENT_FREEZE = `written=${ABSENT_PREFIX}claim-expired cleared=${ABSENT_PREFIX}claim-expired duration=- age=- stale=no via=enginePaused-settings`;

function deployAnswer({ id, instant, target, prodHead }) {
  return `## ${id} - ${instant} - DEPLOYER -> CEO - DEPLOYED
- state: CLOSED
- action: DEPLOY
- target: ${target}
- freeze: ${ABSENT_FREEZE}
- measured:
  - prod HEAD: ${prodHead}
  - build: packages/cli/dist/bin.js mtime 2027-01-05T09:58:11
  - engine: MainPID 536126 start 2027-01-05T10:11:02
  - board: :4040 pid 412993, etime 00:00:41, /api/health status ok, engine available true
  - oproti procesu: cerstvy (build mtima je starsia ako start procesu)
  - cas merania: 2027-01-05T10:12:29Z
`;
}

function requestRecord({ id, instant, target, state = "OPEN" }) {
  return `## ${id} - ${instant} - CEO -> DEPLOYER - REQUEST
- state: ${state}
- action: DEPLOY
- target: ${target}
`;
}

test("a post-epoch DEPLOY answer still stating the equality vocabulary is target-comparison-equality", () => {
  const text = deployAnswer({
    id: "D-9001R",
    instant: RECENT,
    target: `main@${TARGET_SHA}`,
    prodHead: `${TARGET_SHA} (zhoda s targetom: ANO)`,
  });
  const scan = scanChannelFiles(() => text, ["HANDOFF.md"]);
  assert.deepEqual(scan.findings.map((f) => f.rule), ["target-comparison-equality"]);
  assert.equal(scan.ruleCounts["target-comparison-equality"], 1);
});

test("a prod HEAD figure with no verdict and no named absence is target-comparison-missing", () => {
  const text = deployAnswer({ id: "D-9002R", instant: RECENT, target: `main@${TARGET_SHA}`, prodHead: TARGET_SHA });
  const scan = scanChannelFiles(() => text, ["HANDOFF.md"]);
  assert.deepEqual(scan.findings.map((f) => f.rule), ["target-comparison-missing"]);
});

test("a containment verdict or a named absence satisfies the comparison rule", () => {
  const verdict = deployAnswer({
    id: "D-9003R",
    instant: RECENT,
    target: `main@${TARGET_SHA}`,
    prodHead: `${TARGET_SHA} (obsahuje target: ${TARGET_SHA} ANO, lag 0)`,
  });
  const absent = deployAnswer({
    id: "D-9004R",
    instant: RECENT,
    target: `main@${TARGET_SHA}`,
    prodHead: `ABSENT:prod-repo-missing`,
  });
  for (const text of [verdict, absent]) {
    const scan = scanChannelFiles(() => text, ["HANDOFF.md"]);
    assert.deepEqual(scan.findings, [], scan.findings.map((f) => f.detail).join("; "));
    assert.deepEqual(scan.ruleCounts, {
      "target-sha-not-40": 0,
      "target-comparison-equality": 0,
      "target-comparison-missing": 0,
      "re-request-after-contained": 0,
    });
  }
});

test("the same record body is legacy before the target epoch and judged after it", () => {
  const before = scanChannelFiles(() => requestRecord({ id: "D-9100", instant: "2026-12-01T00:00:00Z", target: "main@239e9a431bfd - fix something" }), ["HANDOFF.md"]);
  assert.equal(before.files[0].errors, 0, "pre-epoch history is never re-judged by a rule that did not exist");
  assert.equal(before.ruleCounts["target-sha-not-40"], 0);
  assert.equal(Date.parse(before.ruleEpoch), Date.parse(TARGET_PREDICATE_EPOCH));

  const after = scanChannelFiles(() => requestRecord({ id: "D-9100", instant: RECENT, target: "main@239e9a431bfd - fix something" }), ["HANDOFF.md"]);
  assert.deepEqual(after.findings.map((f) => f.rule), ["target-sha-not-40"]);
  assert.equal(after.ruleCounts["target-sha-not-40"], 1);

  const laterSince = scanChannelFiles(
    () => requestRecord({ id: "D-9100", instant: RECENT, target: "main@239e9a431bfd - fix something" }),
    ["HANDOFF.md"],
    { since: "2027-06-01T00:00:00Z" },
  );
  assert.equal(laterSince.files[0].errors, 0, "a --since later than the rule epoch moves the floor");
  assert.equal(Date.parse(laterSince.ruleEpoch), Date.parse("2027-06-01T00:00:00Z"));
});

test("the containment-then-re-open chain yields all three target rules", () => {
  const records = [
    requestRecord({ id: "D-9001", instant: RECENT, target: "main@239e9a431bfd - fix something" }),
    deployAnswer({ id: "D-9001R", instant: RECENT, target: `main@${TARGET_SHA}`, prodHead: `${TARGET_SHA} (zhoda s targetom: ANO)` }),
    deployAnswer({ id: "D-9002R", instant: RECENT_CLEAR, target: `main@${TARGET_SHA}`, prodHead: `${TARGET_SHA} (obsahuje target: ${TARGET_SHA} ANO, lag 1)` }),
    requestRecord({ id: "D-9003", instant: "2027-01-05T10:20:00Z", target: `main@${TARGET_SHA}` }),
  ];
  const scan = scanChannelFiles(() => records.join("\n"), ["HANDOFF.md"]);
  const rules = scan.findings.map((f) => f.rule);
  assert.ok(rules.includes("target-sha-not-40"), "the request's 12-character target is rule 1");
  assert.ok(rules.includes("target-comparison-equality"), "the equality answer is rule 2");
  assert.ok(rules.includes("re-request-after-contained"), "the later re-open of the contained target is rule 3");
});

test("rule 3 keys on the resolved target and only a later record can re-open it", () => {
  const assertion = deployAnswer({
    id: "D-9201R",
    instant: RECENT,
    target: `main@${TARGET_SHA}`,
    prodHead: `${TARGET_SHA} (obsahuje target: ${TARGET_SHA} ANO, lag 1)`,
  });
  const otherTarget = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
  const different = requestRecord({ id: "D-9202", instant: RECENT_CLEAR, target: `main@${otherTarget}` });
  const scan = scanChannelFiles(() => [assertion, different].join("\n"), ["HANDOFF.md"]);
  assert.equal(scan.findings.filter((f) => f.rule === "re-request-after-contained").length, 0, "a different target is not a contradiction");

  const reordered = requestRecord({ id: "D-9203", instant: RECENT_CLEAR, target: `main@${TARGET_SHA}` });
  const beforeAssertion = scanChannelFiles(() => [reordered, assertion].join("\n"), ["HANDOFF.md"]);
  assert.equal(beforeAssertion.findings.filter((f) => f.rule === "re-request-after-contained").length, 0, "order matters: no assertion yet");

  const malformed = requestRecord({ id: "D-9204", instant: "2027-01-05T10:30:00Z", target: "main@239e9a431bfd" });
  const malformedScan = scanChannelFiles(() => [assertion, malformed].join("\n"), ["HANDOFF.md"]);
  assert.deepEqual(
    malformedScan.findings.map((f) => f.rule),
    ["target-sha-not-40"],
    "a malformed target is the rule-1 case, never a rule-3 key",
  );
});

test("figures may be nested under measured: or emitted as record fields, and a bare ABSENT satisfies them", () => {
  const nested = onlyRecord(`## D-0104R - ${RECENT} - DEPLOYER -> CEO - HELD
- state: HELD
- action: MEASURE-ONLY
- measured:
${FIGURES_BLOCK}
`);
  assert.deepEqual(checkMeasuredFigures(nested), []);

  const absent = onlyRecord(`## D-0105R - ${RECENT} - DEPLOYER -> CEO - HELD
- state: HELD
- action: MEASURE-ONLY
- measured:
${MEASURED_FIGURES.map((f) => `  - ${f.token.replace(/:$/, "")}: ${ABSENT_PREFIX}not-this-writer`).join("\n")}
`);
  assert.deepEqual(checkMeasuredFigures(absent), [], "an absent figure is a stated figure");

  const empty = onlyRecord(`## D-0106R - ${RECENT} - DEPLOYER -> CEO - HELD
- state: HELD
- action: MEASURE-ONLY
- measured:
  - prod HEAD:
  - build: packages/cli/dist/bin.js
  - engine: MainPID 1
  - board: :4040 pid 1
  - oproti procesu: neviem
  - cas merania: vcera
`);
  assert.equal(checkMeasuredFigures(empty).length, MEASURED_FIGURES.length - 1);
});

/* -----------------------------------------------------------------------------------------------
 * The port the board figure must name. :4040 is the reserved production port and the default, but the
 * only way to test the board figure at all is against a stub on a system-assigned port — nothing in a
 * harness may bind, probe or kill :4040. So the port is a parameter of the check, not a literal baked
 * into the matcher: production keeps the strict default while a harness names its own listener.
 * (port-4040-allowlist: this file states the rule and asserts the parameter; it never binds, probes,
 * or signals a port — every listener it starts uses port 0.)
 * ----------------------------------------------------------------------------------------------- */

test("the board figure must name the configured port, and a harness may name its own", () => {
  const record = (boardLine) =>
    onlyRecord(`## D-0108R - ${RECENT} - DEPLOYER -> CEO - HELD
- state: HELD
- action: MEASURE-ONLY
- measured:
  - prod HEAD: 239e9a431bfd690455d983e3c0bbb320a14a6095
  - build: packages/cli/dist/bin.js mtime 2027-01-05T09:58:11
  - engine: MainPID 536126
${boardLine}
  - oproti procesu: cerstvy
  - cas merania: 2027-01-05T10:12:29Z
`);
  const otherPort = "  - board: :4140 pid 412993, /api/health status ok";
  assert.equal(checkMeasuredFigures(record(otherPort)).length, 1, "a listener on a port nobody configured is not the production board");
  assert.deepEqual(
    checkMeasuredFigures(record(otherPort), { boardPort: 4140 }),
    [],
    "the same bytes are honest once the check is told which port the writer measured",
  );
  assert.equal(checkMeasuredFigures(record(otherPort), { boardPort: 4141 }).length, 1, "the override is a port, not a wildcard");
  assert.deepEqual(
    checkMeasuredFigures(record(`  - board: ${ABSENT_PREFIX}listener-unreadable`), { boardPort: 4140 }),
    [],
    "a named absence satisfies any port, because it claims no listener at all",
  );
});

test("the accented verdict value and the STALE value both satisfy M5", () => {
  const value = (verdict) =>
    checkMeasuredFigures(onlyRecord(`## D-0107R - ${RECENT} - DEPLOYER -> CEO - X
- state: HELD
- action: MEASURE-ONLY
- measured:
  - prod HEAD: 239e9a431bfd690455d983e3c0bbb320a14a6095
  - build: packages/cli/dist/bin.js mtime 2027-01-05T09:58:11
  - engine: MainPID 536126
  - board: :4040 pid 412993, /api/health status ok
  - oproti procesu: ${verdict}
  - cas merania: 2027-01-05T10:12:29Z
`));
  assert.deepEqual(value("čerstvý"), []);
  assert.deepEqual(value("STALE o 4123 s"), []);
  assert.equal(value("cerstvy").length, 0, "the folded form matches too, so no matcher depends on byte-exact accent");
  assert.equal(value("").length, 1);
});

/* -----------------------------------------------------------------------------------------------
 * The CLI. These spawn the real script against a temp fixture because the report's contract IS the
 * exit code and the printed counts: a unit test over the scan function cannot catch a tool that exits
 * 0 over an empty selection, which is the one lie this guard must make impossible.
 * ----------------------------------------------------------------------------------------------- */

import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join as pathJoin } from "node:path";
import { fileURLToPath, URL } from "node:url";

const CLI = fileURLToPath(new URL("../check-deploy-handoff-replies.mjs", import.meta.url));

function fixtureDir(files) {
  const dir = mkdtempSync(pathJoin(tmpdir(), "deploy-handoff-cli-"));
  for (const [name, content] of Object.entries(files)) {
    writeFileSync(pathJoin(dir, name), content);
  }
  return dir;
}

const LEGACY_PROSE_ONLY = `## D-0014K2R - 2026-11-27T12:00:00Z - DEPLOYER -> CEO - DEPLOYED
- state: CLOSED
- action: DEPLOY
- target: main@239e9a431bfd
- notes: Merane po dokonceni: prod=239e9a431bfd690455d983e3c0bbb320a14a6095 engine=536126 board=<empty>.
`;

const COMPLIANT_RECENT = COMPLIANT_DEPLOY.replaceAll(RECENT, "2099-01-05T10:00:00Z").replaceAll(
  RECENT_CLEAR,
  "2099-01-05T10:12:30Z",
);

function runCli(args) {
  const run = spawnSync(process.execPath, [CLI, ...args], { encoding: "utf8" });
  return { code: run.status, out: `${run.stdout}${run.stderr}` };
}

test("the CLI reports a violation for the prose-only shape once the rule applies to it", () => {
  const dir = fixtureDir({ "HANDOFF.md": LEGACY_PROSE_ONLY });
  const { code, out } = runCli([dir, "--since", "2026-11-23T00:00:00Z"]);
  assert.equal(code, 1, out);
  assert.match(out, /missing freeze/);
  assert.match(out, /missing measured block/);
  assert.match(out, /HANDOFF\.md#D-0014K2R/);
  assert.match(out, /epoch applied: 2026-11-23T00:00:00Z \(--since override\)/);
});

test("the CLI exits 0 on a compliant answer and files the pre-epoch row as legacy", () => {
  const dir = fixtureDir({
    "HANDOFF.md": `${COMPLIANT_RECENT}\n${LEGACY_PROSE_ONLY}`,
    "HANDOFF-archive-202511.md": LEGACY_PROSE_ONLY,
  });
  const { code, out } = runCli([dir]);
  assert.equal(code, 0, out);
  assert.match(out, /epoch applied: .*ANSWER_FORMAT_EPOCH/);
  assert.match(out, /files scanned: 2/);
  assert.match(out, /TOTAL: 3 \/ 1 \/ 0 \/ 2 \/ 0 \/ 0/);
});

test("the CLI exits 2 on a nonexistent path and on a selection that matched no file", () => {
  const empty = mkdtempSync(pathJoin(tmpdir(), "deploy-handoff-empty-"));
  const missing = runCli([pathJoin(empty, "nope", "HANDOFF.md")]);
  assert.equal(missing.code, 2, missing.out);
  assert.match(missing.out, /no such path/);
  const nothingSelected = runCli([empty]);
  assert.equal(nothingSelected.code, 2, nothingSelected.out);
  assert.match(nothingSelected.out, /no HANDOFF.*\.md file in/);
  const badSince = runCli([empty, "--since", "vcera"]);
  assert.equal(badSince.code, 2, badSince.out);
  assert.match(badSince.out, /ISO instant/);
});

test("--json carries the asserted counts and the files scanned", () => {
  const dir = fixtureDir({
    "HANDOFF.md": `${COMPLIANT_RECENT}\n${LEGACY_PROSE_ONLY}\n## D-0047V - CLOSED-VERIFIED, RUFU-1222 (03:53:14Z)\n- state: CLOSED\n## D-0049R - DEPLOYER -> CEO - DEPLOYED\n- state: CLOSED\n- action: DEPLOY\n## D-0050 - 2026-01-02T00:00:00Z - CEO -> TICK - ACK\n- state: ACK\n`,
  });
  const { code, out } = runCli([dir, "--json"]);
  assert.equal(code, 0, out);
  const report = JSON.parse(out);
  assert.equal(report.epoch, ANSWER_FORMAT_EPOCH);
  assert.equal(report.scannedFiles.length, 1);
  assert.equal(report.total.answers, 2);
  assert.equal(report.total.legacy, 1);
  assert.equal(report.total.withFreeze, 1);
  assert.equal(report.total.errors, 0);
  assert.equal(report.total.headerUnparseable, 1);
  assert.equal(report.total.undated, 1);
  assert.equal(report.total.legacyByOrder, 2, "both unreadable records are older than the dated record that follows them");
});

test("a green over an empty post-epoch population says nothing was judged", () => {
  const dir = fixtureDir({ "HANDOFF.md": LEGACY_PROSE_ONLY });
  const { code, out } = runCli([dir]);
  assert.equal(code, 0, out);
  assert.match(out, /nothing was judged/);
  assert.doesNotMatch(out, /carry the fields the guide requires/, "an empty population is not a verdict about the writers");
});

test("a recent answer that carries the fields is a real green and says how many were judged", () => {
  const dir = fixtureDir({ "HANDOFF.md": COMPLIANT_RECENT });
  const { code, out } = runCli([dir]);
  assert.equal(code, 0, out);
  assert.match(out, /1 answer\(s\) since .* carry the fields the guide requires/);
  assert.doesNotMatch(out, /nothing was judged/);
});

/*
 * FNXC:DeployHandoffReply 2026-11-29-15:44:
 * The shapes below are copied from the live channel's own bytes — `D-0014K2R` at
 * `HANDOFF-2026-11.md:447` (the short STAGED-WAITING answer, with the wrapper's `prod HEAD pred:` /
 * `prod HEAD po:` spelling and its health sample as its own `health:` field) and `D-0019V` at
 * `HANDOFF.md:200` (the one improvised freeze line in the whole channel). A fixture invented here
 * would only prove the parser agrees with itself; these prove it reads what the writers really emit.
 */

const LIVE_STAGED_WAITING = `## D-0014K2R - 2026-11-23T15:09:04Z - DEPLOYER -> CEO - STAGED-WAITING
- state: STAGED-WAITING
- action: DEPLOY
- target: main tip
- measured:
  - prod HEAD pred: bd2fcf52cfc73e68f7033afc49e626ff04d97bd2
  - prod HEAD po: 7fd3731b0d54e8f193afa0b36223457728fc401f (zhoda s targetom: ANO)
  - build: 23912019 bajtov, mtime 2026-11-23T16:08:59
  - engine: 1095772 Mon 2026-11-23 10:34:47 CET
  - board: :4040 pid 951389, etime 05:49:25
  - health: {"status":"ok","database":{"healthy":true},"uptime":20946,"engine":{"available":true}}
  - cas merania: 2026-11-23T15:09:04Z
- notes: STAGED-WAITING bez cakania na agentovy turn
`;

test("the live record's own field spellings satisfy the figure matchers", () => {
  const violations = checkMeasuredFigures(onlyRecord(LIVE_STAGED_WAITING));
  // M1 through the wrapper's prefixed spelling, M3 through a bare pid, M4 through the separate
  // `health:` field, M6 through its instant. What the real row genuinely lacks stays reported.
  assert.deepEqual(violations, [
    "measured figure build: carries no value and names no absence",
    "missing measured figure oproti procesu:",
  ]);
});

test("the same row satisfies every figure once the two missing ones are written as the guide declares", () => {
  const completed = LIVE_STAGED_WAITING.replace(
    "  - build: 23912019 bajtov, mtime 2026-11-23T16:08:59",
    "  - build: packages/cli/dist/bin.js 23912019 bajtov, mtime 2026-11-23T16:08:59",
  ).replace(
    "  - cas merania: 2026-11-23T15:09:04Z",
    "  - oproti procesu: cerstvy (build mtima je starsia ako start procesu)\n  - cas merania: 2026-11-23T15:09:04Z",
  );
  assert.deepEqual(checkMeasuredFigures(onlyRecord(completed)), []);
});

test("the one improvised live freeze line is rejected, and its documented equivalent parses", () => {
  const improvised = freezeOk(
    "written=2026-11-23T15:47:50Z · cleared=2026-11-23T16:05:12Z · duration=1042s · age=NA · stale=no · via=mechanizmus neexistuje",
  );
  assert.ok(improvised.violations.length > 0, "the middle-dot separator is not the documented grammar");
  const documented = freezeOk(
    "written=2026-11-23T15:47:50Z cleared=2026-11-23T16:05:12Z duration=1042 age=NA stale=no via=ABSENT:not-this-writer",
  );
  assert.deepEqual(documented.violations, [], JSON.stringify(documented.violations));
  const unobservedAgeClaimingStale = freezeOk(
    "written=2026-11-23T15:47:50Z cleared=NONE duration=- age=NA stale=yes via=expiry-tick",
  );
  assert.ok(
    unobservedAgeClaimingStale.violations.some((v) => v.includes("age")),
    "an age nobody observed cannot also claim the bound was crossed",
  );
});

test("the CLI names the board port it demanded and refuses a port that is not a port", () => {
  const dir = fixtureDir({ "HANDOFF.md": COMPLIANT_RECENT });
  const strict = runCli([dir]);
  assert.equal(strict.code, 0, "the record names the reserved production listener");

  const moved = runCli([dir, "--board-port", "4140"]);
  assert.equal(moved.code, 1, "the same bytes describe a different daemon once the board moved");
  assert.match(moved.out, new RegExp("board port required of the board figure: :4140 \\(--board-port override\\)"));

  const nonsense = runCli([dir, "--board-port", "vcera"]);
  assert.equal(nonsense.code, 2, "an unusable port is a usage error, never a silent default");
});

/* -----------------------------------------------------------------------------------------------
 * The guide is the contract and this module is its enforcement, so the two cannot be allowed to drift.
 * A rule that lives only in prose is exactly how docs/deploy-handoff.md came to declare two mandatory
 * fields that no writer on the live channel ever produced (measured 2026-11-29: 0 freeze lines across
 * 68 answers), so the assertions below walk the guide token by token and then run the guide's own
 * examples through the parser. Renaming a key, an absence code or a figure in one place and not the
 * other is a red test, not a silent disagreement.
 * ----------------------------------------------------------------------------------------------- */

const GUIDE_PATH = new URL("../../docs/deploy-handoff.md", import.meta.url);
const INSTALL_MAP_PATH = new URL("../../docs/deploy/INSTALL-RUFU-1204.md", import.meta.url);

function guideFencedBlocks(markdown) {
  const blocks = [];
  let current = null;
  for (const line of markdown.split("\n")) {
    if (/^```/.test(line)) {
      if (current) {
        blocks.push(current.join("\n"));
      }
      current = line === "```" || line.startsWith("```text") || line.startsWith("```bash") ? [] : null;
      continue;
    }
    if (current) {
      current.push(line);
    }
  }
  return blocks;
}

test("the guide states the grammar the parser enforces, and names both of its halves", () => {
  const guide = readFileSync(GUIDE_PATH, "utf8");
  const blocks = guideFencedBlocks(guide);

  const canonical = blocks.find((b) => b.includes("- freeze: written=<ISO"));
  assert.ok(canonical, "the guide must show the freeze grammar with its placeholders");
  const keyOrder = (canonical.match(/- freeze: (.+)/)[1].match(/(\w+)=/g) || []).map((token) => token.slice(0, -1));
  assert.deepEqual(keyOrder, [...FREEZE_KEYS], "the guide lists the freeze keys in the order the parser requires");

  for (const code of FREEZE_ABSENCE_CODES) {
    assert.ok(guide.includes(code), `absence code ${code} must be documented where a writer reads it`);
  }
  for (const code of DELIVERY_ABSENCE_CODES) {
    assert.ok(guide.includes(code), `delivery absence code ${code} must be documented where a writer reads it`);
  }
  for (const verdict of CONTAINMENT_VERDICTS) {
    assert.ok(guide.includes(verdict), `containment verdict ${verdict} must be documented`);
  }
  for (const rule of ["target-sha-not-40", "target-comparison-equality", "target-comparison-missing", "re-request-after-contained"]) {
    assert.ok(guide.includes(rule), `target rule ${rule} must be documented where a writer reads it`);
  }
  for (const figure of MEASURED_FIGURES) {
    assert.ok(guide.includes(figure.token), `measured figure ${figure.token} must be named in the guide`);
  }
  assert.ok(guide.includes(FREEZE_ABSENCE_EVIDENCE_KEY), "the companion line must be documented");
  assert.ok(guide.includes(ANSWER_FORMAT_EPOCH), "the guide must name the epoch the checker applies");
  assert.ok(guide.includes(TARGET_PREDICATE_EPOCH), "the guide must name the target-rule epoch");
  assert.ok(
    /TARGET_PREDICATE_EPOCH/.test(guide),
    "the guide must point at the constant that owns the target-rule epoch",
  );
  assert.ok(
    /ANSWER_FORMAT_EPOCH/.test(guide),
    "the guide must point at the constant that owns the epoch, so a reader can find its single source",
  );
  assert.ok(/check-deploy-handoff-replies\.mjs/.test(guide), "the guide must name the tool that enforces it");
  assert.ok(
    /fusion-handoff-reply-fields-block\.sh/.test(guide),
    "the guide must name the writer block that produces the fields",
  );
  assert.ok(
    /INSTALL-RUFU-1204\.md/.test(guide),
    "the guide points at the install map for host anchors, so a reader is not left with a block and no host",
  );
  assert.ok(
    /INSTALL-RUFU-1306\.md/.test(guide),
    "the guide points at the RUFU-1306 install map for the predicate leaf and the two host seams",
  );

  // The install map is the other half of the same contract: it holds the host anchors the guide
  // deliberately does not, and it must point back at the artifacts it installs.
  const map = readFileSync(INSTALL_MAP_PATH, "utf8");
  assert.ok(
    /fusion-handoff-reply-fields-block\.sh/.test(map),
    "the install map must name the block it tells the operator to source",
  );
  assert.ok(/check-deploy-handoff-replies\.mjs/.test(map), "the install map must carry the verification command");
  for (const ref of ["dhr_record_freeze_instant", "dhr_compose_reply_fields"]) {
    assert.ok(map.includes(ref), `the install map must show the real call line ${ref}`);
  }

  // The RUFU-1306 map is the other half of the containment contract: it holds the predicate leaf's
  // canonical source, its host destination and the missing-leaf refusal, so a block without its leaf
  // is a documented state, not a mystery.
  const predicateMap = readFileSync(new URL("../../docs/deploy/INSTALL-RUFU-1306.md", import.meta.url), "utf8");
  assert.ok(
    predicateMap.includes("docs/deploy/fusion-delivery-predicate.sh"),
    "the predicate map must name the canonical leaf source",
  );
  assert.ok(
    predicateMap.includes("/home/schindler/bin/fusion-delivery-predicate.sh"),
    "the predicate map must name the host destination next to the block",
  );
  assert.ok(predicateMap.includes("check-deploy-handoff-replies.mjs"), "the predicate map must carry the verification command");
  assert.ok(predicateMap.includes("predicate-unavailable"), "the predicate map must state the missing-leaf refusal");
  // The map must also deliver the two host seams the containment contract depends on: the request
  // side (the debt detector that writes REQUEST records) and the closing side (the redeploy wrapper
  // that decides close-vs-retry). Both live outside the agent's worktree, so the map must quote the
  // measured host-read refusal instead of claiming anchors it could not read.
  for (const seam of ["fusion-deploy-debt-tick.sh", "fusion-prod-redeploy-on-landing.sh"]) {
    assert.ok(predicateMap.includes(seam), `the predicate map must deliver the host seam ${seam}`);
  }
  assert.ok(
    predicateMap.includes("Command targets a path outside the worktree boundary"),
    "the predicate map must quote the measured host-read refusal for the seams",
  );
  assert.ok(
    predicateMap.includes("fdp_contains") && predicateMap.includes("target-unresolvable"),
    "the closing seam must name the containment predicate and the unresolvable-target park code",
  );
});

test("every concrete example the guide prints is accepted by the parser it describes", () => {
  const guide = readFileSync(GUIDE_PATH, "utf8");
  let checkedRecords = 0;
  let checkedFreezeLines = 0;
  for (const block of guideFencedBlocks(guide)) {
    for (const line of block.split("\n")) {
      if (!/^\s*-\s*freeze\s*:/.test(line) || line.includes("<")) {
        continue;
      }
      const parsed = parseFreezeField(line);
      assert.deepEqual(parsed.violations, [], `the guide's own freeze example is refused: ${line}`);
      checkedFreezeLines += 1;
    }
    if (!/^## D-.* -> CEO/m.test(block)) {
      continue;
    }
    const [record] = splitRecords(block);
    assert.ok(record, "an answer example must parse as a record");
    const { classification, findings } = checkAnswerRecord(record);
    assert.equal(classification.kind, "answer", `the example is an answer: ${record.id}`);
    assert.deepEqual(
      findings,
      [],
      `the guide's example answer would be reported by its own checker: ${findings.map((f) => f.detail).join("; ")}`,
    );
    checkedRecords += 1;
    // The same example must also survive the target rules: the guide may not print a target or a
    // prod HEAD figure its own checker would refuse once the rule's epoch has passed.
    const scan = scanChannelFiles(() => block, ["guide-example"]);
    assert.deepEqual(
      scan.findings.filter((f) => f.rule in scan.ruleCounts),
      [],
      `the guide's example would be reported by the target rules: ${scan.findings.map((f) => f.rule).join(", ")}`,
    );
  }
  assert.ok(checkedRecords >= 1, "the guide must print at least one complete answer example");
  assert.ok(checkedFreezeLines >= 1, "the guide must print at least one concrete freeze line");

  // The request example is a target author too: rule 1 binds both directions, so its target may not
  // be a placeholder either.
  const requestBlock = guideFencedBlocks(guide).find((b) => /^## D-.*CEO -> DEPLOYER/m.test(b));
  assert.ok(requestBlock, "the guide must print a request example");
  const [request] = splitRecords(requestBlock);
  const targetField = request.fields.find((f) => !f.nested && f.key === "target");
  assert.ok(
    targetField && parseTargetSha(targetField.value).ok,
    "the guide's request example must carry a resolvable 40-hex target, not a placeholder",
  );
});

test("the epoch is a real clock reading, not a placeholder, and it is not in the future", () => {
  assert.match(ANSWER_FORMAT_EPOCH, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/);
  assert.ok(Date.parse(ANSWER_FORMAT_EPOCH) <= Date.now(), "an epoch in the future would declare every record legacy");
  assert.notEqual(ANSWER_FORMAT_EPOCH, "2000-01-01T00:00:00Z", "the epoch names the moment the rule shipped, not a floor");
  assert.match(TARGET_PREDICATE_EPOCH, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/);
  assert.ok(Date.parse(TARGET_PREDICATE_EPOCH) <= Date.now(), "the target-rule epoch must be a real past reading");
  assert.ok(
    Date.parse(TARGET_PREDICATE_EPOCH) > Date.parse(ANSWER_FORMAT_EPOCH),
    "the target rules are newer than the answer-field rules they complement",
  );
});

/* -----------------------------------------------------------------------------------------------
 * The writer block's own bytes, judged by the checker. This runs the tracked shell block for real, in a
 * fixture where nothing measurable exists — no repository, no engine unit, no board listener, no freeze
 * marker — which is the hostile case the honest-absence contract exists for. Every figure and both
 * boundaries must then come back as a NAMED absence, and the composed record must still satisfy the
 * checker: a writer that can only produce a valid answer when the world is healthy has not fixed the
 * symptom, it has moved it. The bash harness under docs/deploy/tests covers the measured side of the
 * same block; this is the half that can run in the repo's own test lane.
 * ----------------------------------------------------------------------------------------------- */

const BLOCK_PATH = fileURLToPath(new URL("../../docs/deploy/fusion-handoff-reply-fields-block.sh", import.meta.url));

test("the writer block composes a record the checker accepts even when nothing can be measured", () => {
  const dir = mkdtempSync(pathJoin(tmpdir(), "reply-fields-block-"));
  const channel = pathJoin(dir, "channel");
  const state = pathJoin(dir, "state");
  const claimInstant = new Date().toISOString().replace(/\.\d{3}Z$/, "Z");
  mkdirSync(channel, { recursive: true });
  writeFileSync(
    pathJoin(channel, "HANDOFF.md"),
    `## D-0500 - ${claimInstant} - TICK -> DEPLOYER - REQUEST\n- state: OPEN\n- action: DEPLOY\n- target: 0123456789abcdef0123456789abcdef01234567\n- measured-at-claim: ${claimInstant}\n`,
  );

  const script = [
    'set -euo pipefail',
    `source "${BLOCK_PATH}"`,
    'dhr_compose_reply_fields D-0500 D-0500 >/dev/null',
    'printf "%s\\n" "## D-0500R - 2099-01-05T10:00:00Z - DEPLOYER -> CEO - DEPLOYED"',
    'printf "%s\\n" "- state: CLOSED"',
    'printf "%s\\n" "- action: DEPLOY"',
    'printf "%s\\n" "$DHR_FREEZE_LINE"',
    'if [ -n "$DHR_FREEZE_EVIDENCE_LINE" ]; then printf "%s\\n" "$DHR_FREEZE_EVIDENCE_LINE"; fi',
    'printf "%s\\n" "$DHR_MEASURED_BLOCK"',
  ].join("\n");
  const run = spawnSync("bash", ["-c", script], {
    encoding: "utf8",
    env: {
      ...process.env,
      DHT_HANDOFF_CHANNEL: channel,
      DHT_HANDOFF_STATE_DIR: state,
      DEPLOY_MAIN_REPO: pathJoin(dir, "not-a-repo"),
      DHT_ENGINE_UNIT: "definitely-not-a-real-unit.service",
      // A port nothing listens on: the board figure has to report its own absence honestly.
      DHT_BOARD_PORT: "1",
      DEPLOY_FREEZE_STATE: pathJoin(dir, "no-marker", "state"),
      DHT_FREEZE_EVIDENCE: pathJoin(dir, "no-evidence.log"),
      DHT_FREEZE_JOURNAL_UNIT: "",
      DEPLOY_FREEZE_CURL_MAX_TIME: "2",
    },
  });
  assert.equal(run.status, 0, `the block itself failed: ${run.stderr}`);

  const record = onlyRecord(run.stdout);
  assert.match(run.stdout, /- freeze: written=ABSENT:/, "an unobservable boundary must be named, not left out");
  for (const figure of MEASURED_FIGURES) {
    assert.ok(run.stdout.includes(figure.token), `the block omitted the ${figure.token} figure entirely`);
  }
  const { classification, findings } = checkAnswerRecord(record);
  assert.equal(classification.kind, "answer");
  assert.equal(
    classification.requiresFreeze,
    true,
    "a DEPLOY answer is exactly the population the freeze rule binds",
  );
  assert.deepEqual(
    findings,
    [],
    `the block's own bytes would be reported by the card's own checker: ${findings.map((f) => f.detail).join("; ")}`,
  );
});

/*
 * FNXC:DeployHandoffReply 2026-12-20-13:14:
 * The CLI contract for the target rules (RUFU-1306): the report names the rule epoch and one count
 * per rule additively, and a post-epoch equality verdict exits 1 naming its rule.
 */
test("the CLI report names the rule epoch and one count per target rule", () => {
  const dir = fixtureDir({ "HANDOFF.md": COMPLIANT_RECENT });
  const { code, out } = runCli([dir, "--json"]);
  assert.equal(code, 0, out);
  const report = JSON.parse(out);
  assert.equal(Date.parse(report.ruleEpoch), Date.parse(TARGET_PREDICATE_EPOCH));
  assert.equal(report.targetPredicateEpoch, TARGET_PREDICATE_EPOCH);
  assert.deepEqual(report.ruleCounts, {
    "target-sha-not-40": 0,
    "target-comparison-equality": 0,
    "target-comparison-missing": 0,
    "re-request-after-contained": 0,
  });
});

test("the CLI reports a post-epoch equality verdict as target-comparison-equality", () => {
  const dir = fixtureDir({
    "HANDOFF.md": deployAnswer({
      id: "D-9301R",
      instant: RECENT,
      target: `main@${TARGET_SHA}`,
      prodHead: `${TARGET_SHA} (zhoda s targetom: ANO)`,
    }),
  });
  const { code, out } = runCli([dir]);
  assert.equal(code, 1, out);
  assert.match(out, /target-comparison-equality/);
  assert.match(out, /target-rule counts: .*target-comparison-equality=1/);
  assert.match(out, /rule epoch applied: .*TARGET_PREDICATE_EPOCH/);
});

