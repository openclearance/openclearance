#!/usr/bin/env node
// Clearance Manifest conformance check (v0.1 + the v0.2 rights vocabulary).
//
// Sections:
//   1+2. Schemas: well-formed, correct dialect/$id, compile under ajv.
//   3+4+5. Positive envelopes: schema-valid, byte-exact integrity, payload valid.
//   6. Rule-registry advisory check: known rules emit no advisory; unrecognised rules
//      generate an 'unrecognised_rule' advisory while remaining schema-valid.
//   7. JSON-LD expansion round-trip: the context expands key terms to expected IRIs.
//   8. Negative fixtures: confirm expected failure on bad hash and invalid payload.
//   9. v0.2 rights vocabulary (grantAuthority / designation / evidence): schema +
//      context checks, the reference cross-field consistency checks (the authority
//      gate, the designation and evidence input bans, evidence-pointer resolution,
//      the protected-name guard), and the fixture vectors for each.
//   10. Provenance source markup (proposal): the text form of an HTML source
//      string and the interpretation-string check, against their vectors.

import { readFileSync, readdirSync } from "node:fs";
import { createHash } from "node:crypto";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import Ajv2020 from "ajv/dist/2020.js";
import addFormats from "ajv-formats";
import jsonld from "jsonld";
import { decodeHTML } from "entities";

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, "..");
const v01 = join(root, "public", "v0.1");

let failures = 0;
const fail = (msg) => {
  failures += 1;
  console.error(`  FAIL  ${msg}`);
};
const pass = (msg) => console.log(`  ok    ${msg}`);
// A check that could not run is neither a pass nor a failure, and the result
// line says so.
let skipped = 0;
const skip = (msg) => {
  skipped += 1;
  console.log(`  SKIP  ${msg}`);
};

// JSON text parsed by hand, so that a repeated member name stays visible.
// JSON.parse keeps the last of two equal names silently. This parser gives the
// same value, and also records each object whose text repeats a name, which
// clean() needs (proposal section 3.4). Callers check the text with
// JSON.parse first; every loop is still bounded, so text that ends early
// throws instead of hanging.
const REPEATS_A_NAME = new WeakSet();
function parseJsonText(text) {
  let i = 0;
  const skipSpace = () => {
    while (i < text.length && " \t\n\r".includes(text[i])) i += 1;
  };
  const needMore = () => {
    if (i >= text.length) throw new SyntaxError("JSON text ends early");
  };
  const readString = () => {
    needMore();
    const start = i;
    i += 1;
    while (i < text.length && text[i] !== '"') i += text[i] === "\\" ? 2 : 1;
    needMore();
    i += 1;
    return JSON.parse(text.slice(start, i));
  };
  const readValue = () => {
    skipSpace();
    needMore();
    if (text[i] === "{") {
      i += 1;
      const out = {};
      const names = new Set();
      skipSpace();
      if (text[i] === "}") {
        i += 1;
        return out;
      }
      for (;;) {
        skipSpace();
        const name = readString();
        skipSpace();
        i += 1;
        const member = readValue();
        if (names.has(name)) REPEATS_A_NAME.add(out);
        names.add(name);
        // defineProperty, like JSON.parse, makes "__proto__" an own member.
        Object.defineProperty(out, name, { value: member, writable: true, enumerable: true, configurable: true });
        skipSpace();
        needMore();
        if (text[i++] === "}") return out;
      }
    }
    if (text[i] === "[") {
      i += 1;
      const out = [];
      skipSpace();
      if (text[i] === "]") {
        i += 1;
        return out;
      }
      for (;;) {
        out.push(readValue());
        skipSpace();
        needMore();
        if (text[i++] === "]") return out;
      }
    }
    if (text[i] === '"') return readString();
    const start = i;
    while (i < text.length && !",]} \t\n\r".includes(text[i])) i += 1;
    return JSON.parse(text.slice(start, i));
  };
  return readValue();
}

const readJson = (path) => {
  const text = readFileSync(path, "utf8");
  try {
    const plain = JSON.parse(text);
    const json = parseJsonText(text);
    if (!jsonEqual(json, plain)) fail(`${path}: the duplicate-aware parser disagrees with JSON.parse`);
    return { text, json };
  } catch (err) {
    fail(`${path} is not valid JSON: ${err.message}`);
    return null;
  }
};

// ---------------------------------------------------------------------------
// Rule registry — the v0.1 baseline known rule ids (from src/spec-prose/v0.1/rules.md).
// An unrecognised rule is structurally valid; a conforming verifier MUST emit
// an 'unrecognised_rule' advisory and MUST NOT reject the document.
// ---------------------------------------------------------------------------
const KNOWN_RULES = new Set([
  "cc0-grants-commercial",
  "cc0-grants-derivatives",
  "cc0-waives-attribution",
  "pd-grants-commercial",
  "pd-grants-derivatives",
  "pd-waives-attribution",
  "default-deny",
]);

const CLEARANCE_FACETS = [
  "commercialReproduction",
  "derivatives",
  "attributionRequired",
];

function verifyManifest(manifest) {
  const advisories = [];
  for (const facet of CLEARANCE_FACETS) {
    const rule = manifest.clearance?.[facet]?.basis?.rule;
    if (rule && !KNOWN_RULES.has(rule)) {
      advisories.push({
        code: "unrecognised_rule",
        severity: "advisory",
        message: `Rule '${rule}' is not in the v0.1 baseline registry; manifest is still structurally valid.`,
        path: `clearance.${facet}.basis.rule`,
        rule,
      });
    }
  }
  return advisories;
}

console.log("Clearance Manifest v0.1 conformance");
console.log("");

// ---------------------------------------------------------------------------
// 1 + 2. Schemas: well-formed, correct dialect/$id, and compile under ajv.
// ---------------------------------------------------------------------------
console.log("Schemas");

const ajv = new Ajv2020({ strict: false, allErrors: true });
addFormats(ajv);

const schemaFiles = {
  manifest: "clearance-manifest.schema.json",
  tier0: "tier0-envelope.schema.json",
  advisory: "advisory-entry.schema.json",
};

const compiled = {};
for (const [key, file] of Object.entries(schemaFiles)) {
  const loaded = readJson(join(v01, file));
  if (!loaded) continue;
  const { json } = loaded;
  const expectedId = `https://openclearance.org/v0.1/${file}`;
  if (json.$schema !== "https://json-schema.org/draft/2020-12/schema") {
    fail(`${file} must declare the Draft 2020-12 $schema dialect`);
  }
  if (json.$id !== expectedId) {
    fail(`${file} $id must be ${expectedId} (found ${json.$id})`);
  }
  try {
    compiled[key] = ajv.compile(json);
    pass(`${file} compiles`);
  } catch (err) {
    fail(`${file} does not compile: ${err.message}`);
  }
}

// The JSON-LD context must at least be well-formed JSON with an @context.
const ctxLoaded = readJson(join(v01, "context.jsonld"));
if (ctxLoaded) {
  if (!ctxLoaded.json["@context"]) {
    fail("context.jsonld must have an @context member");
  } else {
    pass("context.jsonld well-formed");
  }
}

// ---------------------------------------------------------------------------
// 3 + 4 + 5. Positive example envelopes: schema-valid, byte-exact hash, payload valid.
// ---------------------------------------------------------------------------
console.log("");
console.log("Positive example envelopes");

const examplesDir = join(v01, "examples");
const positiveFiles = readdirSync(examplesDir)
  .filter((f) => f.endsWith(".json"))
  .sort();

if (positiveFiles.length === 0) {
  fail("no positive example envelopes found under public/v0.1/examples");
}

const runEnvelopeChecks = (file, envelope) => {
  if (compiled.tier0) {
    if (compiled.tier0(envelope)) {
      pass(`${file} validates against tier0-envelope.schema.json`);
    } else {
      fail(`${file} fails tier0-envelope schema: ${ajv.errorsText(compiled.tier0.errors)}`);
      return null;
    }
  }

  const payloadString = envelope.payload;
  if (typeof payloadString !== "string") {
    fail(`${file} payload must be a string`);
    return null;
  }
  const computed = createHash("sha256").update(payloadString, "utf8").digest("hex");
  if (computed === envelope.integrity?.hash) {
    pass(`${file} integrity hash is byte-exact`);
  } else {
    fail(`${file} integrity mismatch: declared ${envelope.integrity?.hash}, computed ${computed}`);
    return null;
  }

  let payload;
  try {
    payload = JSON.parse(payloadString);
  } catch (err) {
    fail(`${file} payload string is not valid JSON: ${err.message}`);
    return null;
  }
  if (compiled.manifest) {
    if (compiled.manifest(payload)) {
      pass(`${file} payload validates against clearance-manifest.schema.json`);
    } else {
      fail(`${file} payload fails manifest schema: ${ajv.errorsText(compiled.manifest.errors)}`);
    }
  }
  return payload;
};

const parsedPositive = {};
for (const file of positiveFiles) {
  const loaded = readJson(join(examplesDir, file));
  if (!loaded) continue;
  const payload = runEnvelopeChecks(file, loaded.json);
  if (payload) parsedPositive[file] = payload;
}

// ---------------------------------------------------------------------------
// 6. Rule-registry advisory check.
//    - Manifests with only known rules must produce zero advisories.
//    - A manifest with unrecognised rules must produce unrecognised_rule advisories
//      while still validating against the schema (structural validity is independent).
// ---------------------------------------------------------------------------
console.log("");
console.log("Rule-registry advisory checks");

// Check all positive (non-advisory-test) examples have only known rules.
const standardExamples = positiveFiles.filter(
  (f) => f !== "unrecognized-rule.json"
);
for (const file of standardExamples) {
  const payload = parsedPositive[file];
  if (!payload) continue;
  const advisories = verifyManifest(payload);
  if (advisories.length === 0) {
    pass(`${file} basis.rule ids are all v0.1 baseline (no advisories)`);
  } else {
    fail(
      `${file} unexpectedly generated advisories: ${advisories.map((a) => a.rule).join(", ")}`
    );
  }
}

// The unrecognized-rule example must: (a) validate against the schema, and
// (b) generate at least one unrecognised_rule advisory from the reference verifier.
const unrec = parsedPositive["unrecognized-rule.json"];
if (unrec !== undefined) {
  // (a) schema validity is already confirmed by the positive envelope loop above.
  // (b) advisory emission.
  const advisories = verifyManifest(unrec);
  const hasUnrecAdvisory = advisories.some((a) => a.code === "unrecognised_rule");
  if (hasUnrecAdvisory) {
    pass(
      `unrecognized-rule.json yields ${advisories.length} unrecognised_rule advisory(ies) — advisory contract holds`
    );
    // Each advisory must validate against advisory-entry.schema.json.
    if (compiled.advisory) {
      let allValid = true;
      for (const adv of advisories) {
        if (!compiled.advisory(adv)) {
          fail(
            `unrecognized-rule.json advisory entry fails advisory-entry schema: ${ajv.errorsText(compiled.advisory.errors)}`
          );
          allValid = false;
        }
      }
      if (allValid) {
        pass(
          `unrecognized-rule.json advisory entries validate against advisory-entry.schema.json`
        );
      }
    }
  } else {
    fail(
      "unrecognized-rule.json has unrecognised rules but verifyManifest emitted no unrecognised_rule advisory"
    );
  }
} else {
  fail(
    "unrecognized-rule.json not found or failed envelope checks; advisory contract not verified"
  );
}

// ---------------------------------------------------------------------------
// 7. JSON-LD expansion round-trip.
//    Expand a sample manifest using a local (no-network) document loader, then
//    verify that known terms resolve to the expected openclearance.org vocab IRIs.
// ---------------------------------------------------------------------------
console.log("");
console.log("JSON-LD expansion");

const CONTEXT_URL = "https://openclearance.org/v0.1/context.jsonld";
const VOCAB_BASE = "https://openclearance.org/v0.1/vocab#";
const ctxDoc = ctxLoaded?.json ?? null;

// Custom document loader — serves context from disk only, never fetches.
const localLoader = async (url) => {
  if (url === CONTEXT_URL) {
    return {
      contextUrl: null,
      documentUrl: url,
      document: ctxDoc,
    };
  }
  throw new Error(`jsonld: refusing to fetch '${url}' (offline conformance; only local context is served)`);
};

if (ctxDoc) {
  try {
    const sample = {
      "@context": [CONTEXT_URL],
      type: "ClearanceManifest",
      specVersion: "0.1",
    };
    const expanded = await jsonld.expand(sample, { documentLoader: localLoader });

    // "type" aliased to @type; ClearanceManifest must expand to the vocab IRI.
    const typeIri = expanded[0]?.["@type"]?.[0];
    const expectedTypeIri = `${VOCAB_BASE}ClearanceManifest`;
    if (typeIri === expectedTypeIri) {
      pass(`context.jsonld: 'type'/'ClearanceManifest' expands to ${expectedTypeIri}`);
    } else {
      fail(
        `context.jsonld: 'type'/'ClearanceManifest' expanded to '${typeIri}' (expected ${expectedTypeIri})`
      );
    }

    // Check clearance (a key oc: term) expands correctly.
    const sampleWithClearance = {
      "@context": [CONTEXT_URL],
      clearance: { commercialReproduction: { permitted: true } },
    };
    const expC = await jsonld.expand(sampleWithClearance, { documentLoader: localLoader });
    const clearanceKey = `${VOCAB_BASE}clearance`;
    const hasClearance = clearanceKey in (expC[0] ?? {});
    if (hasClearance) {
      pass(`context.jsonld: 'clearance' expands to ${clearanceKey}`);
    } else {
      fail(
        `context.jsonld: 'clearance' did not expand to ${clearanceKey}; found keys: ${Object.keys(expC[0] ?? {}).join(", ")}`
      );
    }

    // Compact round-trip: expand then compact back; result must re-include the context.
    const compacted = await jsonld.compact(expanded, CONTEXT_URL, {
      documentLoader: localLoader,
    });
    if (compacted["@context"] || compacted.type === "ClearanceManifest") {
      pass("context.jsonld: expand→compact round-trip recovers @context and type");
    } else {
      fail("context.jsonld: expand→compact round-trip did not recover expected fields");
    }
  } catch (err) {
    fail(`JSON-LD expansion error: ${err.message}`);
  }
} else {
  fail("context.jsonld not loaded; JSON-LD expansion skipped");
}

// ---------------------------------------------------------------------------
// 8. Negative fixtures — verify that expected failures are detected.
//    Each file in examples/negative/ declares a 'failExpect' property in a
//    sidecar comment (by naming convention) or we just hard-code the two cases.
// ---------------------------------------------------------------------------
console.log("");
console.log("Negative fixtures");

const negDir = join(examplesDir, "negative");
const negFiles = readdirSync(negDir).filter((f) => f.endsWith(".json")).sort();

if (negFiles.length === 0) {
  fail("no negative fixtures found under public/v0.1/examples/negative");
}

for (const file of negFiles) {
  const loaded = readJson(join(negDir, file));
  if (!loaded) continue;
  const envelope = loaded.json;

  // Tier-0 envelope shape must still be valid (the negative is in hash or payload).
  if (compiled.tier0 && !compiled.tier0(envelope)) {
    fail(`${file} (negative) fails tier0-envelope schema unexpectedly: ${ajv.errorsText(compiled.tier0.errors)}`);
    continue;
  }

  const payloadString = envelope.payload;
  if (typeof payloadString !== "string") {
    fail(`${file} (negative) payload must be a string`);
    continue;
  }

  const computed = createHash("sha256").update(payloadString, "utf8").digest("hex");
  const hashMatch = computed === envelope.integrity?.hash;

  if (file === "bad-hash.json") {
    if (!hashMatch) {
      pass(`bad-hash.json correctly fails byte-exact integrity check`);
    } else {
      fail("bad-hash.json unexpectedly passed the integrity check — fixture is wrong");
    }
    continue;
  }

  if (file === "missing-required-fields.json") {
    if (!hashMatch) {
      fail("missing-required-fields.json hash mismatch — fixture is corrupted");
      continue;
    }
    let payload;
    try {
      payload = JSON.parse(payloadString);
    } catch (err) {
      fail(`missing-required-fields.json payload is not valid JSON: ${err.message}`);
      continue;
    }
    if (compiled.manifest && !compiled.manifest(payload)) {
      pass("missing-required-fields.json correctly fails manifest schema validation");
    } else {
      fail("missing-required-fields.json unexpectedly passed manifest schema — fixture is wrong");
    }
    continue;
  }

  fail(`${file} (negative): no expected-failure rule defined for this fixture name`);
}

// ---------------------------------------------------------------------------
// 9. v0.2 rights vocabulary: grantAuthority (authority axis), designation
//    (designation axis), evidence (the general evidence pointer).
//
//    The v0.2 manifest schema carries the frozen v0.1 body unchanged and adds the
//    three axes as optional top-level blocks. Cross-field rules that JSON Schema
//    cannot express are enforced by the reference consistency check below; a
//    manifest violating one is inconsistent and a conforming verifier MUST treat
//    it as REJECTED:
//      - the authority gate: a right assigned to a collecting society (or of
//        unconfirmed scope) must read false in the v0.1-visible clearance boolean
//        itself, including when the block rides the v0.1 `extensions` bridge;
//      - the designation input ban: no clearance facet's basis.inputs may cite a
//        designation path (a designation constrains what a product may be NAMED,
//        never whether a work may be reproduced);
//      - the evidence input ban: no basis.inputs anywhere may cite an evidence
//        item (evidence exists for a human; it never changes a verdict);
//      - evidence-pointer resolution: every evidence[].supports JSON Pointer
//        (RFC 6901) must resolve to a node in the manifest;
//      - the protected-name guard: productNaming.protectedNameUsePermitted may be
//        true only on a mark self-claimed as both of-the-class and authorised,
//        under a confirmed legal basis (never voluntary-code, never unknown);
//      - source-text cleaning (v0.2 manifests): rights.sourceApiValue.valueCleaned
//        must equal clean(value), and verification.ruleContext must contain no
//        character that clean() removes.
//    Deliberately NOT checked: locator liveness (a dead evidence locator changes
//    nothing and this harness performs no network fetch by design), and the
//    consumer-side duties that have no single-manifest observable (territorial
//    scoping of the naming verdict; treating an absent block as no finding).
// ---------------------------------------------------------------------------
console.log("");
console.log("v0.2 rights vocabulary");

const v02Dir = join(root, "public", "v0.2");

// v0.2 rule registry additions (resolving to https://openclearance.org/v0.2/rules#<rule>).
const KNOWN_RULES_V02 = new Set([
  ...KNOWN_RULES,
  "right-assigned-to-collecting-society",
  "self-attested-authorised-user",
  "no-designation-claimed",
  "designation-claim-unknown",
  "designation-claim-attributed-only",
  "mark-not-applicable-historical",
  "voluntary-code-no-designation-right",
  "faithful-reproduction-unprotected",
  "non-original-photograph-protected",
]);

function verifyManifestV02Advisories(manifest) {
  const advisories = [];
  const checkRule = (rule, path) => {
    if (rule && !KNOWN_RULES_V02.has(rule)) {
      advisories.push({
        code: "unrecognised_rule",
        severity: "advisory",
        message: `Rule '${rule}' is not in the v0.2 registry; manifest is still structurally valid.`,
        path,
        rule,
      });
    }
  };
  for (const facet of CLEARANCE_FACETS) {
    checkRule(manifest.clearance?.[facet]?.basis?.rule, `clearance.${facet}.basis.rule`);
  }
  checkRule(
    manifest.designation?.productNaming?.basis?.rule,
    "designation.productNaming.basis.rule"
  );
  (manifest.jurisdictionAssessments ?? []).forEach((entry, idx) => {
    checkRule(entry?.basis?.rule, `jurisdictionAssessments.${idx}.basis.rule`);
  });
  return advisories;
}

// RFC 6901 JSON Pointer resolution; returns undefined when the pointer does not resolve.
function resolvePointer(doc, pointer) {
  if (typeof pointer !== "string" || (pointer !== "" && !pointer.startsWith("/"))) {
    return undefined;
  }
  let node = doc;
  if (pointer === "") return node;
  for (const raw of pointer.slice(1).split("/")) {
    const token = raw.replace(/~1/g, "/").replace(/~0/g, "~");
    if (Array.isArray(node)) {
      if (!/^(0|[1-9][0-9]*)$/.test(token)) return undefined;
      node = node[Number(token)];
      if (node === undefined) return undefined;
    } else if (node !== null && typeof node === "object") {
      if (!Object.prototype.hasOwnProperty.call(node, token)) return undefined;
      node = node[token];
    } else {
      return undefined;
    }
  }
  return node;
}

// Source-text cleaning (v0.2). clean() removes every code point in the set
// below and changes nothing else: no HTML decoding, no normalisation, no
// whitespace changes, so it is idempotent and any verifier recomputes it
// exactly. The set is listed literally, pinned to Unicode 16.0:
//   - C0 and C1 controls except TAB, LF and CR;
//   - Default_Ignorable_Code_Point, except ZWNJ, ZWJ and the Mongolian
//     U+180B..U+180F (orthographic in Persian, Indic and Mongolian scripts and
//     in emoji sequences);
//   - the interlinear annotation characters U+FFF9..U+FFFB;
//   - unpaired surrogates.
const CLEAN_REMOVED =
  /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F\u00AD\u034F\u061C\u115F\u1160\u17B4\u17B5\u200B\u200E\u200F\u202A-\u202E\u2060-\u206F\u3164\uFE00-\uFE0F\uFEFF\uFFA0\uFFF0-\uFFFB\u{1BCA0}-\u{1BCA3}\u{1D173}-\u{1D17A}\u{E0000}-\u{E0FFF}]|\p{Cs}/gu;
const cleanText = (s) => s.replace(CLEAN_REMOVED, "");
const hasRemovable = (s) => s.replace(CLEAN_REMOVED, "") !== s;

// clean() over a JSON value: every string, member names included. Cleaning
// that would merge two member names of one object yields null for the whole
// value, so a hidden duplicate can never be silently resolved to one reading.
// A name the text already repeats counts the same way.
// Cleaned objects have a null prototype: on a plain {} an assignment to
// "__proto__" sets the prototype instead of creating a member, which would
// drop a member a source can legitimately send.
const MERGED = Symbol("merged");
function cleanJsonInner(value) {
  if (typeof value === "string") return cleanText(value);
  if (Array.isArray(value)) {
    const out = value.map(cleanJsonInner);
    return out.includes(MERGED) ? MERGED : out;
  }
  if (value !== null && typeof value === "object") {
    if (REPEATS_A_NAME.has(value)) return MERGED;
    const out = Object.create(null);
    for (const [name, member] of Object.entries(value)) {
      const cleanName = cleanText(name);
      const cleanMember = cleanJsonInner(member);
      if (cleanMember === MERGED || Object.prototype.hasOwnProperty.call(out, cleanName)) return MERGED;
      out[cleanName] = cleanMember;
    }
    return out;
  }
  return value;
}
function cleanJson(value) {
  const out = cleanJsonInner(value);
  return out === MERGED ? null : out;
}

// Unpaired surrogates at the level of JSON text (proposal section 3.5). Some
// JSON parsers cannot hold an unpaired surrogate: they substitute U+FFFD or
// reject the text. A verifier built on one removes the escapes before
// decoding. `literal` is the JSON text of one string, quotes included.
// Escapes are read left to right as RFC 8259 tokenises them; a high-surrogate
// escape directly followed by a low-surrogate escape is a pair, and every
// other surrogate escape is removed. A raw character never contributes a
// surrogate, since UTF-8 text cannot encode one.
function dropUnpairedSurrogateEscapes(literal) {
  const tokens = literal.match(/\\u[0-9A-Fa-f]{4}|\\.|[^\\]+/g) ?? [];
  const unit = (t) => (t.length === 6 && t[0] === "\\" && t[1] === "u" ? parseInt(t.slice(2), 16) : -1);
  const isHigh = (u) => u >= 0xd800 && u <= 0xdbff;
  const isLow = (u) => u >= 0xdc00 && u <= 0xdfff;
  let out = "";
  for (let i = 0; i < tokens.length; i++) {
    const u = unit(tokens[i]);
    if (isHigh(u) && isLow(unit(tokens[i + 1] ?? ""))) {
      out += tokens[i] + tokens[i + 1];
      i += 1;
    } else if (!isHigh(u) && !isLow(u)) {
      out += tokens[i];
    }
  }
  return out;
}

// JSON data-model equality (member order is not significant).
// clean() never gives an object two members with one name.
const repeatsAName = (value) =>
  value !== null && typeof value === "object" && (REPEATS_A_NAME.has(value) || Object.values(value).some(repeatsAName));

function jsonEqual(a, b) {
  if (a === b) return true;
  if (Array.isArray(a) || Array.isArray(b)) {
    return Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((x, i) => jsonEqual(x, b[i]));
  }
  if (a === null || b === null || typeof a !== "object" || typeof b !== "object") return false;
  const ka = Object.keys(a);
  return ka.length === Object.keys(b).length && ka.every((k) => Object.prototype.hasOwnProperty.call(b, k) && jsonEqual(a[k], b[k]));
}

// The v0.1-safe bridge: a v0.1 manifest carries the v0.2 blocks inside
// `extensions` under the v0.2 namespace key. The consistency check reads the
// blocks from either home, so the bridge cannot dodge the gate.
const V02_EXTENSION_KEY = "https://openclearance.org/v0.2/";
function v02Blocks(manifest) {
  const ext = manifest.extensions?.[V02_EXTENSION_KEY] ?? {};
  return {
    grantAuthority: manifest.grantAuthority ?? ext.grantAuthority,
    designation: manifest.designation ?? ext.designation,
    evidence: manifest.evidence ?? ext.evidence,
    jurisdictionAssessments: manifest.jurisdictionAssessments ?? ext.jurisdictionAssessments,
  };
}

const CONFIRMED_LEGAL_BASES = new Set([
  "statutory-gi",
  "certification-trademark",
  "collective-trademark",
]);

// Reference cross-field consistency check. Returns a list of problems; any
// problem means the manifest is inconsistent and MUST be treated as REJECTED.
function checkV02Consistency(manifest) {
  const problems = [];
  const { grantAuthority, designation, evidence, jurisdictionAssessments } = v02Blocks(manifest);

  // Authority gate: assigned-away (or unconfirmed) rights must already read
  // false in the v0.1-visible clearance boolean.
  const cats = grantAuthority?.collectingSociety?.assignedCategories ?? [];
  const gated = [];
  if (cats.includes("commercial-reproduction") || cats.includes("reproduction-all")) {
    gated.push("commercialReproduction");
  }
  if (cats.includes("derivative")) {
    gated.push("derivatives");
  }
  for (const facet of gated) {
    if (manifest.clearance?.[facet]?.permitted === true) {
      problems.push(
        `clearance.${facet}.permitted is true while the right is recorded as assigned to a collecting society`
      );
    }
  }
  if (cats.includes("unknown") && manifest.clearance?.commercialReproduction?.permitted === true) {
    problems.push(
      "clearance.commercialReproduction.permitted is true while the collecting-society assignment scope is unconfirmed"
    );
  }

  // Input bans: clearance bases may cite neither designation nor evidence paths;
  // the naming basis may not cite evidence.
  const cites = (inputs, prefix) =>
    (inputs ?? []).some(
      (i) =>
        typeof i?.field === "string" &&
        (i.field === prefix || i.field.startsWith(`${prefix}.`) || i.field.startsWith(`/${prefix}`))
    );
  for (const facet of CLEARANCE_FACETS) {
    const inputs = manifest.clearance?.[facet]?.basis?.inputs;
    if (cites(inputs, "designation")) {
      problems.push(`clearance.${facet}.basis.inputs cites a designation path`);
    }
    if (cites(inputs, "evidence")) {
      problems.push(`clearance.${facet}.basis.inputs cites an evidence item`);
    }
  }
  if (cites(designation?.productNaming?.basis?.inputs, "evidence")) {
    problems.push("designation.productNaming.basis.inputs cites an evidence item");
  }
  (jurisdictionAssessments ?? []).forEach((entry, idx) => {
    if (cites(entry?.basis?.inputs, "designation")) {
      problems.push(`jurisdictionAssessments[${idx}].basis.inputs cites a designation path`);
    }
    if (cites(entry?.basis?.inputs, "evidence")) {
      problems.push(`jurisdictionAssessments[${idx}].basis.inputs cites an evidence item`);
    }
  });

  // Jurisdiction coherence (J-1..J-4): the asserted scope and its per-jurisdiction
  // refinement must compose fail-closed with the core clearance booleans.
  const scope = manifest.verification?.jurisdictions;
  const entries = jurisdictionAssessments ?? [];
  if (entries.length > 0) {
    if (!Array.isArray(scope) || scope.length === 0) {
      problems.push("jurisdictionAssessments present without a declared verification.jurisdictions scope");
    } else if (scope.includes("worldwide")) {
      problems.push(
        "jurisdictionAssessments present under a 'worldwide' scope — worldwide asserts jurisdiction-independent grounds, which per-jurisdiction divergence contradicts"
      );
    } else {
      for (const [idx, entry] of entries.entries()) {
        if (!scope.includes(entry?.jurisdiction)) {
          problems.push(
            `jurisdictionAssessments[${idx}] assesses '${entry?.jurisdiction}', which is outside the asserted scope`
          );
        }
      }
      const byFacet = new Map();
      for (const entry of entries) {
        if (!byFacet.has(entry.facet)) byFacet.set(entry.facet, []);
        byFacet.get(entry.facet).push(entry);
      }
      for (const [facet, facetEntries] of byFacet) {
        const covered = new Set(facetEntries.map((e) => e.jurisdiction));
        const missing = scope.filter((j) => !covered.has(j));
        if (missing.length > 0) {
          problems.push(
            `jurisdictionAssessments for ${facet} do not cover the full asserted scope (missing: ${missing.join(", ")})`
          );
        }
        const outcomes = facetEntries.map((e) => e.outcome === true);
        const core = manifest.clearance?.[facet];
        if (facet === "attributionRequired") {
          const conjunction = outcomes.some(Boolean);
          if (core && core.required !== conjunction) {
            problems.push(
              `clearance.attributionRequired.required must be ${conjunction} (required anywhere in scope requires it in the core boolean)`
            );
          }
        } else {
          const conjunction = outcomes.every(Boolean);
          if (core && core.permitted !== conjunction) {
            problems.push(
              `clearance.${facet}.permitted must be ${conjunction} (the fail-closed conjunction of the per-jurisdiction outcomes)`
            );
          }
        }
      }
    }
  }

  // Evidence pointers must resolve. Bridge-carried blocks are hoisted so a
  // pointer such as /designation/marks/0 resolves in either carriage.
  const resolutionDoc = { ...manifest };
  if (grantAuthority !== undefined) resolutionDoc.grantAuthority = grantAuthority;
  if (designation !== undefined) resolutionDoc.designation = designation;
  if (evidence !== undefined) resolutionDoc.evidence = evidence;
  if (jurisdictionAssessments !== undefined) resolutionDoc.jurisdictionAssessments = jurisdictionAssessments;
  (evidence ?? []).forEach((item, idx) => {
    if (resolvePointer(resolutionDoc, item?.supports) === undefined) {
      problems.push(`evidence[${idx}].supports ('${item?.supports}') does not resolve to any node`);
    }
  });

  // Protected-name guard: `true` requires a qualifying self-attested claim on a
  // confirmed legal basis. 'registered' (a self-claimed register entry) and
  // 'claimed' (self-claimed authorisation without one) both qualify; badge
  // display on a consuming surface is a stricter, display-side matter.
  if (designation?.productNaming?.protectedNameUsePermitted === true) {
    const qualifies = (designation.marks ?? []).some(
      (m) =>
        m?.workDesignation === "claimed" &&
        ["registered", "claimed"].includes(m?.producerClaim?.claimsAuthorisation) &&
        CONFIRMED_LEGAL_BASES.has(m?.legalBasis)
    );
    if (!qualifies) {
      problems.push(
        "productNaming.protectedNameUsePermitted is true without a mark self-claimed as of-the-class and authorised under a confirmed legal basis"
      );
    }
  }

  // Source-text cleaning applies to v0.2 manifests; a v0.1 manifest (including
  // one carrying v0.2 blocks on the bridge) has no valueCleaned to check.
  if (manifest.specVersion === "0.2") {
    const sav = manifest.rights?.sourceApiValue;
    if (
      sav &&
      typeof sav === "object" &&
      "valueCleaned" in sav &&
      (repeatsAName(sav.valueCleaned) || !jsonEqual(sav.valueCleaned, cleanJson(sav.value)))
    ) {
      problems.push("rights.sourceApiValue.valueCleaned is not clean(value)");
    }
    const ruleContext = manifest.verification?.ruleContext;
    if (typeof ruleContext === "string" && hasRemovable(ruleContext)) {
      problems.push("verification.ruleContext contains a character that clean() removes");
    }
  }

  return problems;
}

// --- v0.2 schema + context compile ---
let v02Manifest = null;
{
  const loaded = readJson(join(v02Dir, "clearance-manifest.schema.json"));
  if (loaded) {
    const { json } = loaded;
    const expectedId = "https://openclearance.org/v0.2/clearance-manifest.schema.json";
    if (json.$schema !== "https://json-schema.org/draft/2020-12/schema") {
      fail("v0.2 clearance-manifest.schema.json must declare the Draft 2020-12 $schema dialect");
    }
    if (json.$id !== expectedId) {
      fail(`v0.2 clearance-manifest.schema.json $id must be ${expectedId} (found ${json.$id})`);
    }
    try {
      v02Manifest = ajv.compile(json);
      pass("v0.2 clearance-manifest.schema.json compiles");
    } catch (err) {
      fail(`v0.2 clearance-manifest.schema.json does not compile: ${err.message}`);
    }
  }
}

const ctx2Loaded = readJson(join(v02Dir, "context.jsonld"));
if (ctx2Loaded) {
  if (!ctx2Loaded.json["@context"]) {
    fail("v0.2 context.jsonld must have an @context member");
  } else {
    pass("v0.2 context.jsonld well-formed");
  }
}

// --- v0.2 JSON-LD expansion: new terms mint in the v0.2 vocabulary; terms
//     carried from v0.1 keep their v0.1 IRIs (term-identity continuity). ---
const CONTEXT_URL_V02 = "https://openclearance.org/v0.2/context.jsonld";
const VOCAB_BASE_V02 = "https://openclearance.org/v0.2/vocab#";
if (ctx2Loaded?.json) {
  const localLoaderV02 = async (url) => {
    if (url === CONTEXT_URL_V02) {
      return { contextUrl: null, documentUrl: url, document: ctx2Loaded.json };
    }
    if (url === CONTEXT_URL) {
      return { contextUrl: null, documentUrl: url, document: ctxDoc };
    }
    throw new Error(`jsonld: refusing to fetch '${url}' (offline conformance)`);
  };
  try {
    const sample = {
      "@context": [CONTEXT_URL_V02],
      clearance: { commercialReproduction: { permitted: true } },
      grantAuthority: { collectingSociety: { society: "none" } },
      designation: { marks: [] },
      evidence: [{ supports: "/designation" }],
    };
    const expanded = await jsonld.expand(sample, { documentLoader: localLoaderV02 });
    const top = expanded[0] ?? {};
    const expectations = [
      ["clearance", `${VOCAB_BASE}clearance`, "carries its v0.1 IRI"],
      ["grantAuthority", `${VOCAB_BASE_V02}grantAuthority`, "mints in the v0.2 vocabulary"],
      ["designation", `${VOCAB_BASE_V02}designation`, "mints in the v0.2 vocabulary"],
      ["evidence", `${VOCAB_BASE_V02}evidence`, "mints in the v0.2 vocabulary"],
    ];
    for (const [term, iri, how] of expectations) {
      if (iri in top) {
        pass(`v0.2 context: '${term}' ${how} (${iri})`);
      } else {
        fail(`v0.2 context: '${term}' did not expand to ${iri}; found: ${Object.keys(top).join(", ")}`);
      }
    }
    const savSample = {
      "@context": [CONTEXT_URL_V02],
      rights: { sourceApiValue: { field: "license", value: "CC0", valueCleaned: "CC0" } },
    };
    const savExpanded = await jsonld.expand(savSample, { documentLoader: localLoaderV02 });
    const sav = savExpanded[0]?.[`${VOCAB_BASE}rights`]?.[0]?.[`${VOCAB_BASE}sourceApiValue`]?.[0] ?? {};
    if (`${VOCAB_BASE_V02}valueCleaned` in sav) {
      pass(`v0.2 context: 'valueCleaned' mints in the v0.2 vocabulary (${VOCAB_BASE_V02}valueCleaned)`);
    } else {
      fail(`v0.2 context: 'valueCleaned' did not expand to ${VOCAB_BASE_V02}valueCleaned; found: ${Object.keys(sav).join(", ")}`);
    }
  } catch (err) {
    fail(`v0.2 JSON-LD expansion error: ${err.message}`);
  }
}

// --- clean(): the literal set, its derivation, and its defining properties ---
{
  const removed = [];
  for (let cp = 0; cp <= 0x10ffff; cp++) {
    if (cp >= 0xd800 && cp <= 0xdfff) continue;
    if (hasRemovable(String.fromCodePoint(cp))) removed.push(cp);
  }
  // The literal set must equal its property definition under Unicode 16.0.
  // The check also runs under any later version: the table is pinned, so a
  // later version that adds default-ignorable code points makes it fail, as
  // the signal that a spec decision is due (proposal section 11). Before 16.0
  // it cannot run.
  const unicode = process.versions.unicode;
  if (Number(unicode.split(".")[0]) >= 16) {
    const kept = new Set([0x09, 0x0a, 0x0d, 0x180b, 0x180c, 0x180d, 0x180e, 0x180f, 0x200c, 0x200d]);
    const derived = [];
    for (let cp = 0; cp <= 0x10ffff; cp++) {
      if (cp >= 0xd800 && cp <= 0xdfff) continue;
      const ch = String.fromCodePoint(cp);
      const inSet =
        (/^\p{Cc}$/u.test(ch) || /^\p{Default_Ignorable_Code_Point}$/u.test(ch) || (cp >= 0xfff9 && cp <= 0xfffb)) &&
        !kept.has(cp);
      if (inSet) derived.push(cp);
    }
    if (derived.length === removed.length && derived.every((cp, i) => cp === removed[i])) {
      pass(`clean(): the literal set equals its property definition under Unicode ${unicode} (${removed.length} code points, pinned to 16.0)`);
    } else {
      const listed = new Set(removed);
      const inDerived = new Set(derived);
      const hex = (cps) => cps.map((cp) => `U+${cp.toString(16).toUpperCase().padStart(4, "0")}`).join(" ");
      fail(
        `clean(): under Unicode ${unicode} the literal set differs from its property definition ` +
          `(set only: ${hex(removed.filter((cp) => !inDerived.has(cp))) || "none"}; ` +
          `derived only: ${hex(derived.filter((cp) => !listed.has(cp))) || "none"}). ` +
          "Under 16.0 the set is wrong; under a later version the pinned table needs a spec decision.",
      );
    }
  } else {
    // CI must run it: there a skip would go unseen.
    const why = `clean(): property cross-check did not run, runtime Unicode ${unicode} is older than the 16.0 the set is pinned to`;
    if (process.env.CI) fail(why);
    else skip(why);
  }

  const every = removed.map((cp) => String.fromCodePoint(cp)).join("");
  const sample = `a\tb\nc\r${every}\u200C\u200D\u180E d\u00E9\uD800z\uDFFF`;
  const once = cleanText(sample);
  if (cleanText(once) === once && !hasRemovable(once)) {
    pass("clean(): idempotent, and its output contains nothing it would remove");
  } else {
    fail("clean(): not idempotent, or its output still contains a removable character");
  }
  if (once === "a\tb\nc\r\u200C\u200D\u180E d\u00E9z") {
    pass("clean(): keeps TAB, LF, CR, ZWNJ, ZWJ and the Mongolian selectors and vowel separator; drops unpaired surrogates");
  } else {
    fail(`clean(): unexpected output ${JSON.stringify(once)}`);
  }
  if (cleanText("\uD83D\u200B\uDE00") === "" && cleanText("\uD83D\uDE00") === "\uD83D\uDE00") {
    pass("clean(): surrogate pairing is judged on the input; removing a character between two halves never joins them");
  } else {
    fail("clean(): removing a character between two surrogate halves joined them, or a valid pair was removed");
  }
  if (cleanText("<b>&amp;</b>") === "<b>&amp;</b>" && cleanText("e\u0301") === "e\u0301" && cleanText("  a  ") === "  a  ") {
    pass("clean(): no HTML decoding, no normalisation, no whitespace change");
  } else {
    fail("clean(): changed markup, normalisation or whitespace");
  }
  const nested = { "k\u200B": ["v\u202E", 1, null, { x: "\uFEFFy" }] };
  if (jsonEqual(cleanJson(nested), { k: ["v", 1, null, { x: "y" }] }) && cleanJson({ a: 1, "a\u2063": 2 }) === null && cleanJson([{ a: 1, "a\u2063": 2 }]) === null) {
    pass("clean(): recurses into arrays, objects and member names; a member-name merge at any depth yields null");
  } else {
    fail("clean(): JSON recursion or member-name merge handling is wrong");
  }
  const proto = JSON.parse('{"__proto__":{"a":1},"b":2}');
  const protoClean = cleanJson(proto);
  if (
    jsonEqual(protoClean, proto) &&
    Object.keys(protoClean).join() === "__proto__,b" &&
    cleanJson(JSON.parse('{"__proto__":1,"__proto__\u200B":2}')) === null
  ) {
    pass("clean(): a member named __proto__ stays a member, and a merge through it yields null");
  } else {
    fail("clean(): a member named __proto__ was dropped, or a merge through it was missed");
  }
  if (
    cleanJson(parseJsonText('{"a":1,"a":2}')) === null &&
    cleanJson(parseJsonText('[{"k":{"a":1,"a":1}}]')) === null &&
    jsonEqual(cleanJson(parseJsonText('{"a":1,"b":{"a":2}}')), { a: 1, b: { a: 2 } }) &&
    repeatsAName(parseJsonText('{"k":[{"a":1,"a":1}]}'))
  ) {
    pass("clean(): a member name the text already repeats yields null at any depth; equal names in different objects do not");
  } else {
    fail("clean(): a member name repeated in the text was resolved instead of yielding null");
  }
  const truncated = ['{"a":1,', '{"a', '"abc', '["x",', '{"a":"b\\', "[", "{"];
  const throwsOnEnd = (t) => {
    try {
      parseJsonText(t);
      return false;
    } catch {
      return true;
    }
  };
  if (truncated.every(throwsOnEnd)) {
    pass("clean(): the duplicate-aware parser throws on JSON text that ends early, rather than hanging");
  } else {
    fail("clean(): the duplicate-aware parser accepted JSON text that ends early");
  }
  const literals = [
    '"a\\ud83dz"',
    '"\\ud83d\\ude00"',
    '"\\uD83D\\u200B\\uDE00"',
    '"\\ude00\\ud83d"',
    '"\\ud83d\\ud83d\\ude00"',
    '"\\\\ud83d"',
    '"\\ud83d' + "\uD83D\uDE00" + '"',
    '"\\u0041\\n\\ud800"',
  ];
  const viaEscapes = literals.every((l) => {
    const decoded = JSON.parse(dropUnpairedSurrogateEscapes(l));
    return !/\p{Cs}/u.test(decoded) && cleanText(decoded) === cleanText(JSON.parse(l));
  });
  const lone = JSON.parse(literals[0]);
  const replaced = cleanText(lone.replace(/\p{Cs}/gu, "\uFFFD")) !== cleanText(lone);
  if (viaEscapes && replaced) {
    pass("clean(): removing unpaired-surrogate escapes before decoding gives clean() of the decoded value; substituting U+FFFD does not");
  } else {
    fail("clean(): the escape-level route and clean() of the decoded value disagree");
  }
}

// --- Fixture vectors ---
// schema: "0.2" | "0.1" (which manifest schema the fixture must validate against;
//   the bridge fixture is a v0.1 manifest). valid: expected schema outcome.
// verdict: "ok" | "rejected" for schema-valid fixtures. extra: named follow-on checks.
const V02_VECTORS = {
  "rights-society-assigned-deny.json": { schema: "0.2", valid: true, verdict: "ok", extra: "assigned-deny" },
  "rights-society-none.json": { schema: "0.2", valid: true, verdict: "ok" },
  "rights-society-unknown-deny.json": { schema: "0.2", valid: true, verdict: "ok", extra: "unknown-deny" },
  "rights-designation-historical-cc0.json": { schema: "0.2", valid: true, verdict: "ok", extra: "historical" },
  "rights-designation-self-attested.json": { schema: "0.2", valid: true, verdict: "ok", extra: "self-attested" },
  "negative/rights-bridge-contradiction.json": { schema: "0.1", valid: true, verdict: "rejected" },
  "negative/rights-designation-cited-input.json": { schema: "0.2", valid: true, verdict: "rejected" },
  "negative/rights-evidence-cited-input.json": { schema: "0.2", valid: true, verdict: "rejected" },
  "negative/rights-supports-unresolved.json": { schema: "0.2", valid: true, verdict: "rejected" },
  "negative/rights-naming-unconfirmed-basis.json": { schema: "0.2", valid: true, verdict: "rejected" },
  "negative/rights-sentinel-mix.json": { schema: "0.2", valid: false },
  "negative/rights-sentinel-unknown-none.json": { schema: "0.2", valid: false },
  "negative/rights-scheme-basis-mismatch.json": { schema: "0.2", valid: false },
  "negative/rights-other-scheme-unnamed.json": { schema: "0.2", valid: false },
  "negative/rights-other-society-unnamed.json": { schema: "0.2", valid: false },
  "negative/rights-evidence-grade.json": { schema: "0.2", valid: false },
  "negative/rights-mark-verification-field.json": { schema: "0.2", valid: false },
  "negative/rights-jurisdictions-bad-scope.json": { schema: "0.2", valid: false },
  "rights-jurisdiction-divergence.json": { schema: "0.2", valid: true, verdict: "ok", extra: "divergence" },
  "negative/rights-jurisdiction-core-overgrant.json": { schema: "0.2", valid: true, verdict: "rejected" },
  "negative/rights-jurisdiction-partial-matrix.json": { schema: "0.2", valid: true, verdict: "rejected" },
  "negative/rights-jurisdiction-under-worldwide.json": { schema: "0.2", valid: true, verdict: "rejected" },
  "rights-source-text-cleaned.json": { schema: "0.2", valid: true, verdict: "ok", extra: "cleaned" },
  "rights-source-text-joiner-kept.json": { schema: "0.2", valid: true, verdict: "ok", extra: "joiner-kept" },
  "rights-source-text-key-collision.json": { schema: "0.2", valid: true, verdict: "ok", extra: "key-collision" },
  "rights-source-text-proto-member.json": { schema: "0.2", valid: true, verdict: "ok", extra: "proto-member" },
  "rights-source-text-proto-merge.json": { schema: "0.2", valid: true, verdict: "ok", extra: "key-collision" },
  "rights-source-text-lone-surrogate.json": { schema: "0.2", valid: true, verdict: "ok", extra: "lone-surrogate" },
  "rights-source-text-duplicate-name.json": { schema: "0.2", valid: true, verdict: "ok", extra: "key-collision" },
  "negative/rights-source-text-uncleaned.json": { schema: "0.2", valid: true, verdict: "rejected", reason: "valueCleaned is not clean(value)" },
  "negative/rights-source-text-altered.json": { schema: "0.2", valid: true, verdict: "rejected", reason: "valueCleaned is not clean(value)" },
  "negative/rights-source-text-collision-merged.json": { schema: "0.2", valid: true, verdict: "rejected", reason: "valueCleaned is not clean(value)" },
  "negative/rights-source-text-surrogates-joined.json": { schema: "0.2", valid: true, verdict: "rejected", reason: "valueCleaned is not clean(value)" },
  "negative/rights-source-text-surrogate-replaced.json": { schema: "0.2", valid: true, verdict: "rejected", reason: "valueCleaned is not clean(value)" },
  "negative/rights-source-text-duplicate-resolved.json": { schema: "0.2", valid: true, verdict: "rejected", reason: "valueCleaned is not clean(value)" },
  "negative/rights-source-text-cleaned-repeats-name.json": { schema: "0.2", valid: true, verdict: "rejected", reason: "valueCleaned is not clean(value)" },
  "negative/rights-source-text-cleaned-lone-surrogate.json": { schema: "0.2", valid: true, verdict: "rejected", reason: "valueCleaned is not clean(value)" },
  "negative/rights-rulecontext-invisible.json": { schema: "0.2", valid: true, verdict: "rejected", reason: "ruleContext contains a character" },
  "negative/rights-rulecontext-lone-surrogate.json": { schema: "0.2", valid: true, verdict: "rejected", reason: "ruleContext contains a character" },
  "negative/rights-source-text-missing-cleaned.json": { schema: "0.2", valid: false },
};

for (const [rel, expect] of Object.entries(V02_VECTORS)) {
  const loaded = readJson(join(v02Dir, "examples", rel));
  if (!loaded) continue;
  const manifest = loaded.json;
  const validate = expect.schema === "0.1" ? compiled.manifest : v02Manifest;
  if (!validate) continue;
  const schemaOk = validate(manifest);

  if (!expect.valid) {
    if (!schemaOk) {
      pass(`${rel} correctly fails v${expect.schema} schema validation`);
    } else {
      fail(`${rel} unexpectedly passed v${expect.schema} schema validation`);
    }
    continue;
  }

  if (!schemaOk) {
    fail(`${rel} fails v${expect.schema} schema: ${ajv.errorsText(validate.errors)}`);
    continue;
  }
  pass(`${rel} validates against the v${expect.schema} manifest schema`);

  const problems = checkV02Consistency(manifest);
  if (expect.verdict === "rejected") {
    if (expect.reason && !problems.some((p) => p.includes(expect.reason))) {
      fail(`${rel} was REJECTED for the wrong reason: expected '${expect.reason}', got: ${problems.join("; ") || "nothing"}`);
    } else if (problems.length > 0) {
      pass(`${rel} is correctly REJECTED as inconsistent (${problems[0]})`);
    } else {
      fail(`${rel} was expected to be REJECTED but the consistency check found no problem`);
    }
    continue;
  }

  if (problems.length > 0) {
    fail(`${rel} unexpectedly inconsistent: ${problems.join("; ")}`);
    continue;
  }
  pass(`${rel} passes the cross-field consistency check`);

  const advisories = verifyManifestV02Advisories(manifest);
  if (advisories.length === 0) {
    pass(`${rel} rule ids are all in the v0.2 registry (no advisories)`);
  } else {
    fail(`${rel} unexpectedly generated advisories: ${advisories.map((a) => a.rule).join(", ")}`);
  }

  // Named follow-on checks per vector.
  if (expect.extra === "cleaned") {
    const sav = manifest.rights.sourceApiValue;
    const hidden = [...sav.value].some((ch) => ch.codePointAt(0) >= 0xe0000);
    if (hidden && sav.valueCleaned === "CC0") {
      pass(`${rel} keeps the tag-character instruction in value as evidence and removes it from valueCleaned`);
    } else {
      fail(`${rel} must carry the hidden instruction in value and only 'CC0' in valueCleaned`);
    }
  }
  if (expect.extra === "joiner-kept") {
    const sav = manifest.rights.sourceApiValue;
    if (sav.valueCleaned.includes("\u200C") && !sav.valueCleaned.includes("\uFEFF")) {
      pass(`${rel} keeps the orthographic ZWNJ and drops the byte-order mark`);
    } else {
      fail(`${rel} must keep ZWNJ and drop U+FEFF in valueCleaned`);
    }
  }
  if (expect.extra === "key-collision") {
    if (manifest.rights.sourceApiValue.valueCleaned === null) {
      pass(`${rel} carries valueCleaned null where two member names clean to one`);
    } else {
      fail(`${rel} must carry valueCleaned null for a member-name merge`);
    }
  }
  if (expect.extra === "proto-member") {
    const sav = manifest.rights.sourceApiValue;
    if (Object.keys(sav.value).includes("__proto__") && Object.keys(sav.valueCleaned).includes("__proto__")) {
      pass(`${rel} keeps a member named __proto__ in value and in valueCleaned`);
    } else {
      fail(`${rel} must carry a member named __proto__ in value and in valueCleaned`);
    }
  }
  if (expect.extra === "lone-surrogate") {
    const sav = manifest.rights.sourceApiValue;
    if (/\p{Cs}/u.test(sav.value) && sav.valueCleaned === "Public domain ") {
      pass(`${rel} carries an unpaired surrogate in value and none in valueCleaned`);
    } else {
      fail(`${rel} must carry an unpaired surrogate in value and none in valueCleaned`);
    }
  }
  if (expect.extra === "divergence") {
    const core = manifest.clearance.commercialReproduction.permitted;
    const eu = manifest.jurisdictionAssessments.find((e) => e.jurisdiction === "EU");
    const ch = manifest.jurisdictionAssessments.find((e) => e.jurisdiction === "CH");
    if (core === false && eu?.outcome === true && ch?.outcome === false) {
      pass(`${rel} core boolean is the fail-closed conjunction; the EU entry refines upward, the CH entry denies`);
    } else {
      fail(`${rel} must deny in the core boolean while carrying EU=permitted / CH=denied refinements`);
    }
  }
  if (expect.extra === "assigned-deny") {
    const facet = manifest.clearance.commercialReproduction;
    if (facet.permitted === false && facet.basis.rule === "right-assigned-to-collecting-society") {
      pass(`${rel} denies commercial reproduction in the v0.1-visible boolean with the assignment rule`);
    } else {
      fail(`${rel} must read permitted:false with rule right-assigned-to-collecting-society`);
    }
  }
  if (expect.extra === "unknown-deny") {
    const v = manifest.grantAuthority.collectingSociety.verification;
    if (manifest.clearance.commercialReproduction.permitted === false && v.verifiedBy && v.verifiedAt) {
      pass(`${rel} fails reproduction closed on 'unknown'; verifiedBy/verifiedAt carried as provenance only`);
    } else {
      fail(`${rel} must deny commercial reproduction and carry verifiedBy/verifiedAt without effect`);
    }
  }
  if (expect.extra === "historical") {
    const c = manifest.clearance;
    const allCleared =
      c.commercialReproduction.permitted === true &&
      c.derivatives.permitted === true &&
      c.attributionRequired.required === false;
    if (allCleared && manifest.designation.productNaming.protectedNameUsePermitted === false) {
      pass(`${rel} keeps the CC0 work fully cleared while withholding the protected name`);
    } else {
      fail(`${rel} must keep clearance fully open (the designation axis never touches it)`);
    }
    // Evidence must be verdict-inert: stripping it changes nothing.
    const stripped = JSON.parse(JSON.stringify(manifest));
    delete stripped.evidence;
    const strippedProblems = checkV02Consistency(stripped);
    if (strippedProblems.length === 0) {
      pass(`${rel} verdict is identical with evidence removed (evidence changes no verdict)`);
    } else {
      fail(`${rel} verdict changed when evidence was removed: ${strippedProblems.join("; ")}`);
    }
  }
  if (expect.extra === "self-attested") {
    const naming = manifest.designation.productNaming;
    if (naming.protectedNameUsePermitted === true && naming.basis.rule === "self-attested-authorised-user") {
      pass(`${rel} permits the protected name via self-attested-authorised-user`);
    } else {
      fail(`${rel} must permit the name under rule self-attested-authorised-user`);
    }
    if (/not verified/i.test(naming.basis.summary)) {
      pass(`${rel} naming basis.summary states the verdict is not verified by OpenClearance`);
    } else {
      fail(`${rel} naming basis.summary must state the verdict rests on attestation, not verification`);
    }
    // A registered-user claim is what a consuming surface keys badge display to:
    // the value, its stated register identifier, and evidence pointed at the
    // producer claim itself — all machine-readable from the manifest alone.
    const pc = manifest.designation.marks[0].producerClaim;
    const evidenceAtClaim = (manifest.evidence ?? []).some(
      (e) => resolvePointer(manifest, e.supports) === pc
    );
    if (pc.claimsAuthorisation === "registered" && pc.authorisedUserRef && evidenceAtClaim) {
      pass(`${rel} carries a registered-user claim with its register ref and evidence at the claim node`);
    } else {
      fail(`${rel} must claim 'registered' with authorisedUserRef and evidence supporting the producer claim`);
    }
  }
}

// ---------------------------------------------------------------------------
// 10. Provenance source markup (proposal, docs/proposals/
//     provenance-source-markup-2026-10-26.md).
//
//     A provenance source string is carried as published, markup included; an
//     interpretation string is text. Checked here:
//      - the text form of an HTML source string: comments and tags removed in
//        one left-to-right read, character references decoded once as HTML
//        decodes them in text, then comments and tags removed again;
//      - the interpretation-string check (P-11): no '<' followed by an ASCII
//        letter, '/', '!' or '?';
//      - that the text form takes time linear in the length of its input;
//      - that every text form passes that check, over the vectors and over a
//        generated set of markup-shaped strings;
//      - that the vectors file carries no literal '<', '>' or '&'.
//     The proposal is not yet published, so its vectors live beside it in docs/.
// ---------------------------------------------------------------------------
console.log("");
console.log("Provenance source markup (proposal)");

// '<' followed by one of these opens markup when the HTML tokenizer reads it.
const isOpenerChar = (c) =>
  (c >= "A" && c <= "Z") || (c >= "a" && c <= "z") || c === "/" || c === "!" || c === "?";

const opensMarkup = (s, i) => s[i] === "<" && i + 1 < s.length && isOpenerChar(s[i + 1]);

// The same tests on UTF-16 code units. Every character the rules look at is
// ASCII, so working on code units never splits a surrogate pair.
const LT = 0x3c, GT = 0x3e, BANG = 0x21, DASH = 0x2d;
const isOpenerUnit = (u) =>
  (u >= 0x41 && u <= 0x5a) || (u >= 0x61 && u <= 0x7a) || u === 0x2f || u === BANG || u === 0x3f;

// One left-to-right read into an output buffer. Markup is removed from the end of
// the buffer as soon as it is complete, so markup that a removal forms is read
// as it forms, and each character is read at most twice.
const stripMarkup = (s) => {
  const out = new Uint16Array(s.length);
  let n = 0;
  let open = -1;
  let comments = true;
  // Markup open at out[open] is a comment once it reads '<!--'.
  const isComment = () =>
    n - open >= 4 && out[open + 1] === BANG && out[open + 2] === DASH && out[open + 3] === DASH;
  // A comment ends at the '>' just read when HTML ends it there: '<!-->' and
  // '<!--->', or a '>' after '--' or '--!' that follows the opening '<!--'.
  const commentEnds = () => {
    const j = n - 1 - open;
    return j === 4
      || (j === 5 && out[open + 4] === DASH)
      || (j >= 6 && out[n - 3] === DASH && out[n - 2] === DASH)
      || (j >= 7 && out[n - 4] === DASH && out[n - 3] === DASH && out[n - 2] === BANG);
  };
  const read = (units, from, to) => {
    for (let i = from; i < to; i += 1) {
      const u = units[i];
      out[n] = u;
      n += 1;
      if (open < 0) {
        if (n >= 2 && out[n - 2] === LT && isOpenerUnit(u)) open = n - 2;
      } else if (u === GT && (!(comments && isComment()) || commentEnds())) {
        n = open;
        open = -1;
      }
    }
  };
  const units = new Uint16Array(s.length);
  for (let i = 0; i < s.length; i += 1) units[i] = s.charCodeAt(i);
  read(units, 0, units.length);
  // A comment that never ends is read again as markup that ends at its first '>'.
  // No comment opening after it can end either, so comments stay off.
  if (open >= 0 && comments && isComment()) {
    const rest = out.slice(open, n);
    n = open;
    open = -1;
    comments = false;
    read(rest, 0, rest.length);
  }
  let units2 = out.subarray(0, n);
  if (open >= 0) {
    // Unclosed markup loses its '<'. Then, from the end back, each '<' whose next
    // kept character opens markup is dropped, which ends any chain a drop forms.
    const kept = new Uint16Array(n);
    let k = n;
    for (let i = n - 1; i >= 0; i -= 1) {
      if (i === open) continue;
      if (out[i] === LT && k < n && isOpenerUnit(kept[k])) continue;
      k -= 1;
      kept[k] = out[i];
    }
    units2 = kept.subarray(k);
  }
  let text = "";
  for (let i = 0; i < units2.length; i += 8192) {
    text += String.fromCharCode.apply(null, units2.subarray(i, i + 8192));
  }
  return text;
};

const textForm = (s) => stripMarkup(decodeHTML(stripMarkup(s)));

const isText = (s) => {
  for (let i = 0; i < s.length; i += 1) if (opensMarkup(s, i)) return false;
  return true;
};

{
  let patternCheck = null;
  const rel = "docs/proposals/provenance-source-markup-2026-10-26.vectors.json";
  const loaded = readJson(join(root, rel));
  if (loaded) {
    const { text, json: vectors } = loaded;
    if (/[<>&]/.test(text)) {
      fail(`${rel} holds a literal '<', '>' or '&'; write each as a JSON escape`);
    } else {
      pass(`${rel} holds no literal markup characters`);
    }

    const ids = [...vectors.textForm, ...vectors.check].map((v) => v.id);
    if (new Set(ids).size === ids.length) {
      pass(`${rel} vector ids are unique (${ids.length})`);
    } else {
      fail(`${rel} has a repeated vector id`);
    }

    for (const v of vectors.textForm) {
      const got = textForm(v.source);
      if (got !== v.text) {
        fail(`textForm ${v.id}: got ${JSON.stringify(got)}, expected ${JSON.stringify(v.text)}`);
      } else if (!isText(v.text)) {
        fail(`textForm ${v.id}: the expected text fails the interpretation-string check`);
      } else {
        pass(`textForm ${v.id}`);
      }
    }

    for (const v of vectors.check) {
      const got = isText(v.value) ? "text" : "markup";
      if (got === v.verdict) {
        pass(`check ${v.id} is ${v.verdict}`);
      } else {
        fail(`check ${v.id}: got ${got}, expected ${v.verdict}`);
      }
    }

    // The same check as a schema pattern, so a schema validator enforces it.
    const matchesPattern = ajv.compile({ type: "string", pattern: vectors.interpretationTextPattern });
    const disagree = [...vectors.check.map((v) => v.value), ...vectors.textForm.map((v) => v.text)]
      .filter((s) => matchesPattern(s) !== isText(s));
    if (disagree.length === 0) {
      pass("interpretationTextPattern agrees with the interpretation-string check on every vector");
    } else {
      fail(`interpretationTextPattern disagrees with the check on ${JSON.stringify(disagree[0])}`);
    }
    patternCheck = matchesPattern;
  }

  // Generated strings: every text form passes the check, and a string with no
  // markup opener and no '&' is its own text form. A fixed seed keeps the run
  // reproducible.
  const pieces = ["<", "<<", ">", "/","!", "?", "-", "--", "<!--", "-->", "--!>", "a", "B", "1", " ", "=",
    "&", ";", "lt;", "gt;", "amp;", "#60;", "#x3C;", "é", "<b>", "</div>"];
  let seed = 0x2545f491;
  const nextInt = (n) => {
    seed = (Math.imul(seed, 1103515245) + 12345) >>> 0;
    return seed % n;
  };
  let notText = null;
  let changedPlain = null;
  let patternDisagrees = null;
  for (let k = 0; k < 20000 && !notText && !changedPlain && !patternDisagrees; k += 1) {
    let s = "";
    const len = 1 + nextInt(12);
    for (let j = 0; j < len; j += 1) s += pieces[nextInt(pieces.length)];
    if (!isText(textForm(s))) notText = s;
    if (isText(s) && !s.includes("&") && textForm(s) !== s) changedPlain = s;
    if (patternCheck && patternCheck(s) !== isText(s)) patternDisagrees = s;
  }
  if (notText) {
    fail(`text form of ${JSON.stringify(notText)} fails the interpretation-string check`);
  } else {
    pass("every text form of 20000 generated strings passes the interpretation-string check");
  }
  if (changedPlain) {
    fail(`text form changed ${JSON.stringify(changedPlain)}, which holds no markup and no reference`);
  } else {
    pass("generated strings with no markup and no reference are their own text form");
  }
  // The text form is linear. A ratio of two timings is too noisy to gate on, so
  // each shape gets a budget instead: at these sizes linear work takes tens of
  // milliseconds, and any quadratic step (a repeated pass, a rescan, a search
  // from each '<') takes seconds to minutes. The shapes are the ones such a
  // step would make slow.
  const SHAPE_REPEATS = 100000;
  const BUDGET_MS = 1500;
  const shapes = {
    "nested tags": (n) => "<".repeat(n) + "a>".repeat(n),
    "unclosed tags": (n) => "<a".repeat(n),
    "a run of '<' before a letter": (n) => "<".repeat(n) + "a",
    "unterminated comments": (n) => "<!--".repeat(n),
    "unterminated comments holding tags": (n) => "<!-- <b".repeat(n),
    "nested escaped tags": (n) => "&lt;".repeat(n / 4) + "a&gt;".repeat(n / 4),
  };
  textForm(shapes["nested tags"](1000));
  for (const [name, make] of Object.entries(shapes)) {
    const input = make(SHAPE_REPEATS);
    const start = process.hrtime.bigint();
    textForm(input);
    const ms = Number(process.hrtime.bigint() - start) / 1e6;
    const what = `the text form of ${name} (${input.length} characters) took ${ms.toFixed(0)} ms`;
    if (ms <= BUDGET_MS) {
      pass(`${what}, within ${BUDGET_MS} ms`);
    } else {
      fail(`${what}, over the ${BUDGET_MS} ms budget for linear work`);
    }
  }
  if (!patternCheck) {
    fail("interpretationTextPattern was not compiled, so generated strings were not checked against it");
  } else if (patternDisagrees) {
    fail(`interpretationTextPattern disagrees with the check on ${JSON.stringify(patternDisagrees)}`);
  } else {
    pass("interpretationTextPattern agrees with the check on 20000 generated strings");
  }
}

// ---------------------------------------------------------------------------
// Result
// ---------------------------------------------------------------------------
console.log("");
if (failures > 0) {
  console.error(`Conformance FAILED: ${failures} problem(s).`);
  process.exit(1);
}
console.log(skipped > 0 ? `Conformance passed, but ${skipped} check(s) did not run (SKIP above).` : "Conformance passed.");
