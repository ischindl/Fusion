/**
 * Regression coverage for the bearer-token sink guard.
 *
 * FNXC:BearerTokenSink 2026-11-23-10:45 (RUFU-687):
 * The guard exists because the credential that authenticates every dashboard route reached a `/tmp`
 * watchdog log 175 times and one occurrence was replayed successfully against an operator-only route.
 * A guard that only passes today proves nothing, so every assertion here names which side of the
 * invariant it describes: the refusal fixtures are the real pre-fix producer shapes (pasted as source,
 * never mocked), and the acceptance fixtures are the real post-fix banner sites. If a future edit makes
 * a refusal fixture pass, the rule has been widened past the defect it was written for.
 *
 * The repository-wide scan is asserted on the checked-out tree, so a new producer cannot pass this
 * file by editing a fixture.
 */

import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { ALLOWLIST, isAllowlisted, scanRepository, scanSource } from "../check-bearer-token-sink.mjs";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../..");

/** Rule ids reported for a fixture. */
function rules(file, source) {
  return scanSource(file, source).map((violation) => violation.rule);
}

// ── Refusals: the pre-fix producer shapes ────────────────────────────────────

test("R3 refuses the 5xx boundary producer that caused the leak", () => {
  // The exact pre-fix argument object from packages/dashboard/src/api-error.ts.
  const source = [
    "export function sendErrorResponse(res, statusCode, message, options) {",
    "  const request = res.req;",
    '  logger.error("Request failed", {',
    "    method: request?.method,",
    "    path: request?.originalUrl ?? request?.path,",
    "    statusCode,",
    "  });",
    "}",
    "",
  ].join("\n");

  const violations = scanSource("packages/dashboard/src/api-error.ts", source);
  assert.equal(violations.length, 1, `expected one R3 refusal, got ${rules("x", source).join(",")}`);
  assert.equal(violations[0].rule, "R3");
  assert.match(violations[0].why, /originalUrl/);
});

test("R3 refuses originalUrl inside an object literal several lines below the call", () => {
  // The reported leak was an argument object, not a one-line message: the region, not the line, is
  // the unit of analysis.
  const source = [
    "  runtimeLogger.warn(`Planning subtask request failed`, {",
    "    method: req.method,",
    "    url: req.originalUrl,",
    "  });",
    "",
  ].join("\n");
  assert.deepEqual(rules("packages/dashboard/src/server.ts", source), ["R3"]);
});

test("R3 refuses a request URL interpolated into the message", () => {
  assert.deepEqual(rules("packages/dashboard/src/index.ts", "  console.error(`Unhandled error at ${req.url}`);\n"), ["R3"]);
});

test("R3 refuses req?.url with optional chaining, not only req.url", () => {
  assert.deepEqual(rules("packages/dashboard/src/server.ts", "  log.error(`route failed`, { where: request?.url });\n"), ["R3"]);
});

test("R1 refuses the raw banner line the watchdog logged 175 times", () => {
  // Pre-fix shape from packages/cli/src/commands/serve.ts: the launch URL assembled by hand.
  const source = "    console.log(`  → ${baseUrl}/?token=${encodeURIComponent(daemonToken)}`);\n";
  assert.ok(rules("packages/cli/src/commands/serve.ts", source).includes("R1"));
});

test("R1 refuses the pre-fix token and node-connect banner lines", () => {
  const source = [
    "    console.log(`  Token: fn_${daemonToken}`);",
    "    console.log(`    fn node connect <name> --api-key ${daemonToken}`);",
    "",
  ].join("\n");
  assert.equal(rules("packages/cli/src/commands/serve.ts", source).length, 2);
});

test("R1 refuses the TUI launch link built without the helper", () => {
  // The site violates two rules at once: the credential identifier and the `?token=` value reach a sink
  // (R1), and the query string is assembled by hand (R2). Both are reported, because the fixes are
  // different -- one prints through the helper, the other stops assembling the URL at all.
  const source = "      console.log(`  Open:    ${baseUrl}/?token=${encodeURIComponent(dashboardAuthToken)}`);\n";
  assert.deepEqual(rules("packages/cli/src/commands/dashboard.ts", source), ["R1", "R1", "R2"]);
});

test("R1 refuses a credential property access passed as log context", () => {
  assert.deepEqual(rules("packages/dashboard/src/auth-middleware.ts", '  logger.info("auth check", { supplied: auth.token });\n'), ["R1"]);
});

test("R1 refuses an Authorization value assembled in a sink region", () => {
  assert.deepEqual(rules("packages/engine/src/remote/node-client.ts", '  runtimeLogger.warn(`retry with Authorization: Bearer ${apiKey}`);\n'), ["R1"]);
});

test("R2 refuses a hand-built token query outside the two sanctioned producers", () => {
  // The dev-tunnel banner's pre-fix raw branch, asserted at a path that carries no exemption. R1 does
  // not apply here because the string is pushed into a buffer rather than passed to a sink call; R2 is
  // the rule that owns an assembled token query wherever it is built.
  const source = "      lines.push(`  ready-to-open: ${url}/?token=${encodeURIComponent(auth.token)}`);\n";
  assert.deepEqual(rules("scripts/lib/some-other-banner.mjs", source), ["R2"]);
});

test("R1 refuses a hand-built token query once that buffer is printed through a sink", () => {
  const source = "      console.log(`  ready-to-open: ${url}/?token=${encodeURIComponent(auth.token)}`);\n";
  assert.deepEqual(rules("scripts/lib/some-other-banner.mjs", source), ["R1", "R1", "R2"]);
});

test("R3 cannot be waived by an allowlist entry", () => {
  // daemon.ts IS allowlisted for its retrieval branch; that exemption must not reach R3.
  const violations = scanSource("packages/cli/src/commands/daemon.ts", '  console.error(`failed at ${request.originalUrl}`);\n');
  assert.equal(violations.length, 1);
  assert.equal(violations[0].rule, "R3");
  assert.ok(isAllowlisted("packages/cli/src/commands/daemon.ts", "console.log(token)"));
});

// ── Acceptances: the sanctioned sites ───────────────────────────────────────

test("the masked banner lines pass: every raw value goes through a sanctioned redaction call", () => {
  // Real post-fix sites, pasted as source. They pass because each value travels through a redaction
  // call, not because the file is allowlisted -- and the daemon.ts line is asserted here even though
  // that FILE has an unrelated exemption, which proves a masked site is not an allowlist entry.
  const source = [
    "    console.log(`  → ${launchUrl(`http://${selectedHost}:${actualPort}`, daemonToken)}`);",
    "    console.log(`  Token: fn_${maskApiKey(daemonToken)}`);",
    "    console.log(`    fn node connect <name> --url http://<host>:<port> --api-key ${secretForDisplay(daemonToken)}`);",
    "        console.log(`  Token:   ${secretForDisplay(dashboardAuthToken)}`);",
    "        console.log(`  Open:    ${launchUrl(baseUrl, dashboardAuthToken)}`);",
    '    console.log(`  Token:      ${maskToken(daemonToken)} (run "fn daemon --token-only" to retrieve)`);',
    "        logSink.warn(`Cloud Link presence failed: ${message}`, \"cloud-link\");",
    "",
  ].join("\n");

  for (const file of ["packages/cli/src/commands/serve.ts", "packages/cli/src/commands/dashboard.ts", "packages/cli/src/commands/daemon.ts"]) {
    assert.deepEqual(scanSource(file, source), [], `${file} must pass on sanctioned redaction calls`);
  }
});

test("the sanctioned helper file is exempt for assembling the value itself", () => {
  const source = [
    "export function launchUrl(baseUrl, token, isTTY) {",
    "  if (!token) return baseUrl;",
    "  return maySurfaceSecret(isTTY)",
    "    ? `${baseUrl}/?token=${encodeURIComponent(token)}`",
    "    : `${baseUrl}/?token=${maskSecret(token)}#auth-required`;",
    "}",
    "",
  ].join("\n");
  assert.deepEqual(scanSource("packages/cli/src/commands/startup-secret.ts", source), []);
  // The same lines at any other path are R2 refusals: the exemption is the helper, not the shape.
  assert.deepEqual(rules("packages/cli/src/commands/serve.ts", source), ["R2", "R2"]);
});

test("the --token-only retrieval branch stays raw", () => {
  assert.deepEqual(scanSource("packages/cli/src/commands/daemon.ts", "      console.log(token);\n"), []);
});

test("the tunnel banner's interactive branch stays openable and its masked branch passes", () => {
  const source = [
    "      if (isInteractiveTerminal()) {",
    "        lines.push(`  │ token: ${auth.token}`);",
    "        lines.push(`  │ ready-to-open: ${url}/?token=${encodeURIComponent(auth.token)}`);",
    "      } else {",
    "        lines.push(`  │ token: ${maskSecretForBanner(auth.token)} (hidden because stdout is not a terminal)`);",
    "      }",
    "",
  ].join("\n");
  assert.deepEqual(scanSource("scripts/lib/dev-tunnel.mjs", source), []);
});

test("the fixed 5xx producer logs a query-free route", () => {
  const source = [
    "    logger.error(",
    '      "Request failed",',
    "      {",
    "        method: request?.method,",
    "        path: request ? `${request.baseUrl || \"\"}${request.path}` : undefined,",
    "        statusCode,",
    "      },",
    "    );",
    "",
  ].join("\n");
  assert.deepEqual(scanSource("packages/dashboard/src/api-error.ts", source), []);
});

test("prose about the credential is not a violation", () => {
  // A doc comment, a declaration, and code in the enclosing function outside the call's paren range
  // all name the shapes above. Flagging prose is how a guard gets switched off, and every FNXC
  // comment in this task's own producers describes the leak in these words.
  const source = [
    "/**",
    " * The banner used to print `?token=${daemonToken}` and log `req.originalUrl`, which is how the",
    " * credential reached the watchdog log.",
    " */",
    "export function printBanner(daemonToken, request) {",
    "  const tokenizedUrl = launchUrl(baseUrl, daemonToken, isTTY);",
    "  const route = request.originalUrl;",
    "  console.log(`  Auth:    bearer token required`);",
    "  console.log(`  tokenCount=${count} prompt tokens=${tokens}`);",
    "  return tokenizedUrl ?? route;",
    "}",
    "",
  ].join("\n");
  assert.deepEqual(scanSource("packages/cli/src/commands/dashboard.ts", source), []);
});

test("a credential-shaped value that never reaches a sink is not a violation", () => {
  const source = ["  const supplied = auth.token;", "  return supplied;", ""].join("\n");
  assert.deepEqual(scanSource("packages/dashboard/src/auth-middleware.ts", source), []);
});

test("a masked banner line beside retrieval advice stays clean", () => {
  // Every FNXC comment this task wrote describes the leak in these words, and a guard that flags prose
  // is a guard that gets switched off. Comments, the parameter name `daemonToken`, a doc line about
  // `?token=`, and help text that names the retrieval command all stay clean.
  const source = [
    "/**",
    " * The banner used to print `?token=${daemonToken}` and log `req.originalUrl`, which is how the",
    " * credential reached the watchdog log. Run `fn daemon --token-only` to retrieve the value.",
    " */",
    "export function printBanner(daemonToken) {",
    '  console.log(`  Token: fn_${maskApiKey(daemonToken)}`);',
    '  console.log(`  run "fn daemon --token-only" in a terminal to retrieve the value`);',
    "}",
    "",
  ].join("\n");
  assert.deepEqual(scanSource("packages/cli/src/commands/serve.ts", source), []);
});

test("prose naming a token query parameter is not a violation", () => {
  // A help line that shows the SHAPE of the parameter carries no credential: the rule fires on an
  // assembled value, never on the words.
  const source = [
    "function printHelp() {",
    '  console.log(`  Pass --token <value>, or open the dashboard with ?token=<value> appended.`);',
    "}",
    "",
  ].join("\n");
  assert.deepEqual(scanSource("packages/cli/src/commands/daemon.ts", source), []);
});

test("the logger severity marker is not credential material", () => {
  // The guard reads source, not emitted lines, so the NUL severity grammar is out of scope by
  // construction; this pins that its spelling is not mistaken for a token assignment.
  assert.deepEqual(scanSource("packages/core/src/process/logger.ts", '  console.log("\\u0000fnlvl=error\\u0000 boom");\n'), []);
});

// ── The repository-wide scan and the gate registration ──────────────────────

test("the checked-out tree passes all three rules", () => {
  const violations = scanRepository(repoRoot);
  assert.deepEqual(
    violations.map((violation) => `${violation.file}:${violation.line} ${violation.rule}`),
    [],
    "a production source now carries a credential, a hand-built token query, or a request URL into a log sink",
  );
});

test("the allowlist is three reasoned entries and stays line-anchored", () => {
  assert.equal(ALLOWLIST.length, 3, "a fourth exemption needs a reason as strong as the three there");
  for (const entry of ALLOWLIST) {
    assert.ok(entry.path.length > 0);
    assert.ok(entry.pattern instanceof RegExp, `${entry.path} must be line-anchored, not whole-file`);
    assert.ok(entry.reason.length > 40, `${entry.path} needs a written reason`);
    assert.ok(existsSync(resolve(repoRoot, entry.path)), `${entry.path} no longer exists`);
  }
});

test("the guard is registered in every chain that must run it", () => {
  const rootPackage = JSON.parse(readFileSync(resolve(repoRoot, "package.json"), "utf8"));
  const script = "node scripts/check-bearer-token-sink.mjs";
  for (const chain of ["pretest", "test:gate:static"]) {
    assert.ok(rootPackage.scripts[chain].includes(script), `${chain} must run the guard`);
  }

  const gateMirror = readFileSync(resolve(repoRoot, "scripts/__tests__/run-static-gate-checks.test.mjs"), "utf8");
  assert.match(gateMirror, /check\("bearer-token-sink"\)/, "the ordered static-gate mirror must name the guard");

  const verifyFastMirror = readFileSync(resolve(repoRoot, "scripts/__tests__/verify-fast.test.mjs"), "utf8");
  assert.match(
    verifyFastMirror,
    /"scripts\/check-bearer-token-sink\.mjs",/,
    "the verify:fast list mirror must name the guard",
  );

  const testingDoc = readFileSync(resolve(repoRoot, "docs/testing.md"), "utf8");
  assert.match(testingDoc, /scripts\/check-bearer-token-sink\.mjs/, "docs/testing.md must document the guard");
});
