/**
 * Symbol index parsed from pawncc's `-r` pawndoc XML dump.
 *
 * Verified shape (open.mp fork 3.10.11, `-r` on TrueLifeRPG.pwn):
 *   <members>
 *     <member name="M:ChargeMoney" syntax="ChargeMoney(playerid, amount, err[])">
 *       <tagname value="bool"/>            (optional return tag)
 *       <param name="playerid"><paraminfo>...type text...</paraminfo></param>
 *       <library>03_dialogs</library>      (optional)
 *       <referrer name="SomeCaller"/>      (0..n, cross-references)
 *     </member>
 *     <member name="T:SomeEnum" ...> <member name="C:CONST_NAME" value="1">
 *   </members>
 *
 * 2,102 M: members on the True Life RPG gamemode in ~1.7s total compile.
 */
import { readFile, rm } from "node:fs/promises";
import { dirname } from "node:path";
import { XMLParser } from "fast-xml-parser";

export interface ParamInfo {
  name: string;
  /** Raw paraminfo text ( Pawn type/initializer text ), may be empty. */
  info: string;
  /** pawndoc description from <param name="x">text</param> (raw XML, no paraminfo). */
  doc?: string;
}

export interface FunctionSymbol {
  /** Display name without signature, e.g. "ChargeMoney". */
  name: string;
  /** Full syntax, e.g. "ChargeMoney(playerid, amount, err[])". */
  syntax: string;
  params: ParamInfo[];
  /** Return tag like "bool" / "Float", if declared. */
  returnTag?: string;
  library?: string;
  /** Functions/natives known to reference this symbol (no line data). */
  referrers: string[];
  /** pawndoc doc comment: inner XML of <summary> or <remarks> (raw). */
  doc?: string;
  /** 1-based definition line if known (filled by the line indexer, tier 2b). */
  line?: number;
  /** File of the definition if known (filled by the line indexer). */
  file?: string;
}

export interface SymbolIndex {
  functions: FunctionSymbol[];
  /** Constants: name -> { value, tag }. */
  constants: Map<string, { value?: string; tag?: string }>;
  /** Enums: name -> member list. */
  enums: Map<string, { name: string; value?: string; tag?: string }[]>;
  parsedAt: number;
}

function asArray<T>(x: T | T[] | undefined): T[] {
  if (x === undefined) return [];
  return Array.isArray(x) ? x : [x];
}

/**
 * The compiler's XML contains unescaped `<` in doc text (e.g. `(major << 28)`
 * in YSI remarks), which is invalid XML: fast-xml-parser recovers by
 * mis-nesting everything after the first offender, burying the M: function
 * members inside the last F: variable member (verified: 2,102 raw M: vs 0 in
 * the flat array). The T:/C:/F: prefix parses correctly, so enums/constants
 * still come from the parser; function members are extracted from the raw
 * text with a shape-specific state machine instead.
 */
const FUNC_BLOCK_RE = /<member name="M:([^"]*)"\s+syntax="([^"]*)">([\s\S]*?)<\/member>/g;
const PARAM_RE = /<param name="([^"]*)">([\s\S]*?)<\/param>/g;
const INNER_TAG_RE = /<tagname value="([^"]*)"\s*\/>/;
const INNER_LIB_RE = /<library>([^<]*)<\/library>/;
const REFERRER_RE = /<referrer name="([^"]*)"\s*\/>/g;
const SUMMARY_RE = /<summary>([\s\S]*?)<\/summary>/;
const REMARKS_RE = /<remarks>([\s\S]*?)<\/remarks>/;
const PARAMINFO_RE = /<paraminfo>([\s\S]*?)<\/paraminfo>/;

function stripTags(html: string): string {
  return html
    .replace(/<[^>]*>/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function extractFunctions(xml: string): FunctionSymbol[] {
  const out: FunctionSymbol[] = [];
  for (const m of xml.matchAll(FUNC_BLOCK_RE)) {
    const [, rawName, syntax, body] = m;
    const parenIdx = syntax.indexOf("(");
    const simple = parenIdx === -1 ? syntax : syntax.slice(0, parenIdx);
    const params: ParamInfo[] = [];
    for (const pm of body.matchAll(PARAM_RE)) {
      const pi = PARAMINFO_RE.exec(pm[2]);
      const docRaw = pm[2].replace(PARAMINFO_RE, "").trim();
      params.push({
        name: pm[1],
        info: pi ? stripTags(pi[1]) : "",
        ...(docRaw ? { doc: docRaw } : {}),
      });
    }
    const tag = INNER_TAG_RE.exec(body);
    const lib = INNER_LIB_RE.exec(body);
    const referrers: string[] = [];
    for (const r of body.matchAll(REFERRER_RE)) referrers.push(r[1]);
    const summary = SUMMARY_RE.exec(body)?.[1] ?? REMARKS_RE.exec(body)?.[1];
    out.push({
      name: simple || rawName,
      syntax,
      params,
      returnTag: tag?.[1],
      library: lib?.[1],
      referrers,
      ...(summary && summary.trim() ? { doc: summary.trim() } : {}),
    });
  }
  return out;
}

export async function parsePawndoc(xmlPath: string): Promise<SymbolIndex> {
  const xml = await readFile(xmlPath, "utf8");
  const parser = new XMLParser({
    ignoreAttributes: false,
    attributeNamePrefix: "@_",
    allowBooleanAttributes: true,
    trimValues: true,
  });
  const doc = parser.parse(xml) as Record<string, any>;
  const membersRaw = doc?.doc?.members?.member;
  const members = asArray(membersRaw);

  const functions: FunctionSymbol[] = extractFunctions(xml);
  const constants = new Map<string, { value?: string; tag?: string }>();
  const enums = new Map<string, { name: string; value?: string; tag?: string }[]>();

  for (const m of members) {
    const name: string = m?.["@_name"] ?? "";

    if (name.startsWith("M:")) {
      // Handled by extractFunctions (parser mis-nests these) — skip here.
      continue;
    } else if (name.startsWith("C:")) {
      constants.set(name.slice(2), {
        value: m?.["@_value"] !== undefined ? String(m["@_value"]) : undefined,
        tag: m?.tagname?.["@_value"] !== undefined ? String(m.tagname["@_value"]) : undefined,
      });
    } else if (name.startsWith("T:")) {
      const membersList = asArray(m?.member).map((c: any) => ({
        name: String(c?.["@_name"] ?? ""),
        value: c?.["@_value"] !== undefined ? String(c["@_value"]) : undefined,
        tag: c?.tagname?.["@_value"] !== undefined ? String(c.tagname["@_value"]) : undefined,
      }));
      enums.set(name.slice(2), membersList);
    }
  }

  return { functions, constants, enums, parsedAt: Date.now() };
}

export async function discardSymbols(xmlPath: string | undefined): Promise<void> {
  if (!xmlPath) return;
  await rm(dirname(xmlPath), { recursive: true, force: true }).catch(() => {});
}
