import { stripHtml, truncate } from '../core/normalize'

/**
 * §6.2 — the model's output goes straight into a public git commit, a GitHub Pages site
 * and your mailbox, with no human in between. A prompt telling it not to emit links is a
 * request; this file is the enforcement.
 *
 * Everything here is a pure function of the string, so a hostile feed cannot arrange for
 * the cleaning to be skipped.
 */

/**
 * ASCII control characters, which have no business in a one-paragraph summary.
 * `no-control-regex` exists to catch these when they are written by accident; matching
 * them on purpose is the entire point of this line.
 */
// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u001f\u007f]/g

/**
 * Zero-width and bidirectional-override characters. These are the interesting ones: they
 * survive every "looks fine to me" review because they render as nothing, while changing
 * what the reader sees relative to what the bytes say.
 */
const INVISIBLE = /[\u200b-\u200f\u2028\u2029\u202a-\u202e\u2066-\u2069\ufeff]/g

/** ```json … ``` — models wrap JSON in fences even when told not to. */
const CODE_FENCE = /^\s*```[a-z]*\s*|\s*```\s*$/gi

/** `[label](https://…)` and `![alt](…)` — keep the label, drop the target. */
const MARKDOWN_LINK = /!?\[([^\]]*)\]\([^)]*\)/g

/**
 * Bare links. Schemes and `www.` are unambiguous; a bare `example.com/path` is stripped
 * too because the path is what makes it a link rather than a company being named. A bare
 * `github.com` with no path stays — deleting it would mangle ordinary prose. The final
 * label has to look like a TLD, so `1.5/2.0` is left alone.
 */
const BARE_URL = /\b(?:[a-z][a-z0-9+.-]*:\/\/|www\.)\S+/gi
const BARE_DOMAIN_PATH = /\b[a-z0-9-]+(?:\.[a-z0-9-]+)*\.[a-z]{2,}\/\S*/gi

/** Labels a model prepends when it has been asked for a summary. */
const LEADING_LABEL = /^\s*(?:摘要|概括|总结|要点|summary|tl;?dr)\s*[:：、-]\s*/i

/** Bullet glyphs at the head of a takeaway — the list markup is the renderer's job. */
const LEADING_BULLET = /^\s*(?:[-*•·]|\d+[.)、])\s*/

/**
 * One model-produced string → something safe to commit. Returns `''` when nothing
 * survives, which the caller treats as "no summary" and falls back to the excerpt.
 */
export function sanitizeText(input: string, maxChars: number): string {
  let out = input
    .replace(CODE_FENCE, ' ')
    .replace(MARKDOWN_LINK, '$1')
    .replace(BARE_URL, ' ')
    .replace(BARE_DOMAIN_PATH, ' ')
  out = stripHtml(out)
  out = out.replace(CONTROL, ' ').replace(INVISIBLE, '')
  out = out.replace(LEADING_LABEL, '')
  out = out.replace(/\s+/g, ' ').trim()
  if (out === '') return ''
  return truncate(out, maxChars)
}

/** How many bullets a reader will actually read before skipping to the next headline. */
export const MAX_TAKEAWAYS = 3

export function sanitizeTakeaways(input: unknown, maxChars: number): string[] {
  if (!Array.isArray(input)) return []
  const out: string[] = []
  for (const entry of input) {
    if (typeof entry !== 'string') continue
    const clean = sanitizeText(entry.replace(LEADING_BULLET, ''), maxChars)
    if (clean !== '' && !out.includes(clean)) out.push(clean)
    if (out.length === MAX_TAKEAWAYS) break
  }
  return out
}

export interface SanitizedSummary {
  title?: string
  summary: string
  takeaways: string[]
  qualityScore?: number
}

interface ParsedModelObject {
  title?: unknown
  summary?: unknown
  digest?: unknown
  takeaways?: unknown
  hasDetails?: unknown
  qualityScore?: unknown
}

const TITLE_MAX_CHARS = 160

const META_ONLY_PATTERNS = [
  /(?:只有|仅有|缺少|缺乏|未提供|没有).{0,12}(?:正文|内容|细节|详细信息|具体信息|更多信息)/,
  /无法(?:核实|确认|得知|判断)/,
  /具体(?:细节|内容|信息).{0,8}(?:无从得知|不得而知|未知|未提供)/,
]

/** Detect the model explaining that the source has no body instead of adding news value. */
function isMetaOnlyText(value: string): boolean {
  const normalized = value.replace(/\s+/g, '')
  return (
    normalized.length > 0 &&
    normalized.length <= 140 &&
    META_ONLY_PATTERNS.some((pattern) => pattern.test(normalized))
  )
}

/** Scores are advisory; malformed values become `undefined` so callers fail open. */
function sanitizeScore(value: unknown): number | undefined {
  if (typeof value === 'boolean') return undefined
  const numeric = typeof value === 'string' ? Number.parseFloat(value) : value
  if (typeof numeric !== 'number' || !Number.isFinite(numeric)) return undefined
  return Math.round(Math.min(100, Math.max(0, numeric)))
}

/** Decode a JSON string body that may have been cut off before its closing quote. */
function decodeJsonStringFragment(fragment: string): string {
  try {
    return JSON.parse(`"${fragment}"`) as string
  } catch {
    return fragment
      .replace(/\\n/g, '\n')
      .replace(/\\r/g, '\r')
      .replace(/\\t/g, '\t')
      .replace(/\\"/g, '"')
      .replace(/\\\\/g, '\\')
  }
}

/**
 * Extract one string field from malformed/truncated JSON. The group respects escaped
 * quotes; an unterminated field runs to the end of the response.
 */
function extractJsonStringField(raw: string, field: string): string | null {
  const pattern = new RegExp(`"${field}"\\s*:\\s*"((?:\\\\.|[^"\\\\])*)(?:"|$)`, 's')
  const match = raw.match(pattern)
  return match?.[1] === undefined ? null : decodeJsonStringFragment(match[1])
}

/**
 * Last-resort recovery for JSON whose output-token budget ran out before the closing
 * braces. Only complete scalar fields are trusted; arrays such as `takeaways` are left
 * for the normal parser because a half-parsed bullet list is worse than no bullets.
 */
function extractPartialJsonObject(raw: string): ParsedModelObject | null {
  const title = extractJsonStringField(raw, 'title')
  const summary = extractJsonStringField(raw, 'summary')
  const digest = extractJsonStringField(raw, 'digest')
  if (title === null && summary === null && digest === null) return null
  return {
    ...(title !== null ? { title } : {}),
    ...(summary !== null ? { summary } : {}),
    ...(digest !== null ? { digest } : {}),
  }
}

/**
 * Models answer with JSON, with JSON inside a code fence, or with prose that happens to
 * contain JSON. Accept all three; a summary is worth one lenient parse, and anything that
 * still does not parse degrades to the excerpt rather than failing the run.
 */
export function parseModelJson(raw: string): ParsedModelObject | null {
  const attempt = (text: string): ParsedModelObject | null => {
    try {
      const parsed: unknown = JSON.parse(text)
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
        ? (parsed as ParsedModelObject)
        : null
    } catch {
      return null
    }
  }
  const trimmed = raw.replace(CODE_FENCE, '').trim()
  const direct = attempt(trimmed)
  if (direct) return direct
  const start = trimmed.indexOf('{')
  const end = trimmed.lastIndexOf('}')
  if (start >= 0 && end > start) {
    const embedded = attempt(trimmed.slice(start, end + 1))
    if (embedded) return embedded
  }
  return extractPartialJsonObject(trimmed)
}

/**
 * Whole-response cleaning: parse, sanitize, enforce `maxChars`. A model that answers with
 * plain prose instead of JSON still gets used — the prose is the summary — because
 * throwing that away would degrade a usable answer over a formatting detail.
 */
export function sanitizeResponse(raw: string, maxChars: number): SanitizedSummary | null {
  const parsed = parseModelJson(raw)
  if (!parsed) {
    const summary = sanitizeText(raw, maxChars)
    return summary === '' ? null : { summary, takeaways: [] }
  }
  const title = sanitizeText(typeof parsed.title === 'string' ? parsed.title : '', TITLE_MAX_CHARS)
  const summary = sanitizeText(typeof parsed.summary === 'string' ? parsed.summary : '', maxChars)
  const takeaways = sanitizeTakeaways(parsed.takeaways, maxChars)
  const qualityScore = sanitizeScore(parsed.qualityScore)
  const scoreField = qualityScore === undefined ? {} : { qualityScore }
  const explicitNoDetails = parsed.hasDetails === false
  const onlyLacksEvidence =
    summary !== '' &&
    isMetaOnlyText(summary) &&
    takeaways.every((takeaway) => isMetaOnlyText(takeaway))

  if (explicitNoDetails || onlyLacksEvidence) {
    // A title-only source should render as a headline link, not as several bullets
    // explaining that the model was not given enough text.
    return title ? { title, summary: '', takeaways: [], ...scoreField } : null
  }

  if (summary === '') {
    // JSON with no usable summary but real takeaways: promote the first one rather than
    // discarding a paid-for answer.
    if (takeaways.length === 0) return null
    return {
      ...(title ? { title } : {}),
      summary: takeaways[0]!,
      takeaways: takeaways.slice(1),
      ...scoreField,
    }
  }
  return { ...(title ? { title } : {}), summary, takeaways, ...scoreField }
}

/**
 * §9 M3 — the digest answer. Same cleaning as a summary, one field, and the same
 * leniency: `{"digest": …}` is what the prompt asks for, `{"summary": …}` is what a model
 * that pattern-matched on "summarize" tends to send, and bare prose is what a model
 * ignoring the JSON instruction sends. All three are usable; only an empty result is not.
 */
export function sanitizeDigest(raw: string, maxChars: number): string {
  const parsed = parseModelJson(raw) as { digest?: unknown; summary?: unknown } | null
  const field = parsed?.digest ?? parsed?.summary
  if (typeof field === 'string') return sanitizeText(field, maxChars)
  return parsed ? '' : sanitizeText(raw, maxChars)
}
