const STATUS = ['source', 'translated', 'missing', 'rejected', 'error', 'needs-review'];

export function canonicalLocale(locale) {
  if (typeof locale !== 'string' || !locale.trim()) throw new TypeError('A language code is required.');
  return Intl.getCanonicalLocales(locale)[0];
}

export function localeDirection(locale) {
  const language = new Intl.Locale(canonicalLocale(locale));
  const info = language.getTextInfo?.() ?? language.textInfo;
  return info?.direction ?? (/^(ar|fa|he|ur|ps|sd|ug|yi)(-|$)/i.test(language.toString()) ? 'rtl' : 'ltr');
}

// These tokens are data or interpolation syntax, never natural-language copy.
// Numbered rich-text markers such as <0>, </0> and <1/> (Lingui, react-intl, i18next Trans).
// A URL runs to the next space or angle bracket, punctuation included, so a translation can change
// nothing attached to it ("／@evil.example"). Tabs and newlines do not end it: URL parsers drop them.
// The scheme is case-insensitive, and "//" is optional, as URL parsers accept "https:evil.example".
const PROTECTED_PATTERN = /\{\{[^{}]+\}\}|\$\{[^{}]+\}|\{[\w.]+\}|%(?:\d+\$)?[-+#0]*\d*(?:\.\d+)?[sdifuxXoeEgGc]|%(?:\d+\$)?[-+#0]* [-+#0 ]*\d*(?:\.\d+)?[sdifuxXoeEgGc](?![\p{L}\p{N}])|%\([\w]+\)[sdif]|[Hh][Tt][Tt][Pp][Ss]?:(?:[^\s<>]|[\t\n\r])+|[\w.+-]+@[\w.-]+\.[a-zA-Z]{2,}|<\/?\d+\s*\/?>/gu;

/** Protected spans in order: {index, token}. */
export function protectedSpans(text) {
  return [...text.matchAll(PROTECTED_PATTERN)].map(match => ({
    index: match.index,
    token: match[0],
  }));
}

export function protectedTokens(text) {
  return protectedSpans(text).map(span => span.token).sort();
}

/** Numbered markers must close in order, so a translation cannot interleave or orphan them. */
export function balancedMarkers(text) {
  const open = [];
  for (const [marker, closing, id, selfClosing] of text.matchAll(/<(\/?)(\d+)\s*(\/?)>/g)) {
    if (selfClosing) continue;
    if (!closing) open.push(id);
    else if (open.pop() !== id) return false;
  }
  return open.length === 0;
}

let digitValues;
// Every decimal digit Intl can format (Devanagari, Han decimal, Arabic-Indic, ...) as its ASCII value.
function asciiDigits(text) {
  if (!digitValues) {
    digitValues = new Map();
    for (const numberingSystem of Intl.supportedValuesOf?.('numberingSystem') ?? []) {
      try {
        const format = new Intl.NumberFormat('en', {numberingSystem, useGrouping: false});
        for (let digit = 0; digit <= 9; digit++) {
          const glyph = format.format(digit);
          if ([...glyph].length === 1 && glyph !== String(digit)) digitValues.set(glyph, String(digit));
        }
      } catch {}
    }
  }
  // Only decimal digits (\p{Nd}). Han numerals (一, 二) are words: "一座山" is "a mountain".
  return text.replace(/\p{Nd}/gu, digit => digitValues.get(digit) ?? digit);
}

/**
 * Digit sequences, compared as a sorted multiset. Grouping and decimal separators between digits are
 * removed on both sides, so 1,670, 1.670, 1 670 and 1670 or Indian 5,22,427 and 522,427 compare equal.
 */
export function numericTokens(text) {
  return (asciiDigits(text)
    .replace(/(?<=\d)[,.'’   ٫٬](?=\d)|(?<=\d) (?=\d{3}(?!\d))/gu, '')
    .match(/\d+/g) ?? []).sort();
}

const MONTHS = ['january','february','march','april','may','june','july','august','september','october','november','december'];
const UNITS = ['zero','one','two','three','four','five','six','seven','eight','nine','ten','eleven','twelve','thirteen','fourteen','fifteen','sixteen','seventeen','eighteen','nineteen'];
const UNIT_ORDINALS = ['zeroth','first','second','third','fourth','fifth','sixth','seventh','eighth','ninth','tenth','eleventh','twelfth','thirteenth','fourteenth','fifteenth','sixteenth','seventeenth','eighteenth','nineteenth'];
// Words that combine with a number word into a larger or fractional number.
// Plural ordinals make fractions: "three fifths".
const NUMBER_PARTS = new Set(['hundred', 'thousand', 'million', 'billion', 'trillion', 'dozen', 'hundredth', 'thousandth', 'millionth', 'minus', 'negative', 'half', 'halves', 'quarter', 'quarters']);
const TENS = ['twenty','thirty','forty','fifty','sixty','seventy','eighty','ninety'];
// English number words and the digits a translation may write for them ("fourteen peaks" → 14座山峰).
const NUMBER_WORDS = new Map([
  ...UNITS.map((word, value) => [word, value]),
  ...UNIT_ORDINALS.map((word, value) => [word, value]),
  ...TENS.map((word, index) => [word, (index + 2) * 10]),
  ...TENS.map((word, index) => [`${word.slice(0, -1)}ieth`, (index + 2) * 10]),
]);
// "Seconds" is a unit of time, not a fraction.
for (const word of [...UNIT_ORDINALS, ...TENS.map(word => `${word.slice(0, -1)}ieth`)]) if (word !== 'second') NUMBER_PARTS.add(`${word}s`);

// Words that join two number words into one number.
const NUMBER_GLUE = new Set(['and', 'point', 'dot', 'oh', 'plus', 'times', 'over']);
// Words for one or two that are not numbers themselves.
const ONE = new Set(['a', 'an', 'another', 'any', 'each', 'every', 'once', 'per', 'single', 'whole']);
const QUANTITIES = new Set(['bunch', 'couple', 'few', 'handful', 'lot', 'number']);
const TWO = new Set(['both', 'either', 'neither', 'pair', 'twice']);

function roman(value) {
  return [['X', 10], ['IX', 9], ['V', 5], ['IV', 4], ['I', 1]].reduce((numeral, [symbol, size]) => {
    for (; value >= size; value -= size) numeral += symbol;
    return numeral;
  }, '');
}

/**
 * The translation keeps every digit sequence of the source. From an English source (sourceLocale
 * "en" or "en-…"; without one, no allowance applies) it may also write digits for words the source
 * spells out: a month ("April 12" → 4月12日) or a standalone number up to nineteen, a multiple of
 * ten, or their ordinals ("the fifteenth century" → 15世纪). A zero price ("$0") may become a word
 * such as "free", and a century in digits ("17th century") a Roman numeral ("siglo XVII").
 * A 12-hour time may use the 24-hour clock ("4:12pm" → 16:12), and a quarter may be spelled out ("Q3").
 * Chinese, Japanese and Korean count with digits where English says "a" or "each", so before one of
 * their characters each such word may be a 1 ("a fixed price per round" → 1回). Every source number
 * accounts for one number of the translation.
 */
export function sameNumbers(source, text, {sourceLocale} = {}) {
  const english = !!sourceLocale && new Intl.Locale(canonicalLocale(sourceLocale)).language === 'en';
  const found = tally(numericTokens(text));
  if (!english) return covers(found, numericTokens(source));
  const times = [];
  const rest = source.replace(CLOCK, (match, hour, minute, second, half) => {
    times.push({hour, parts: [minute, second].filter(Boolean), clock: Number(hour) % 12 + (half.toLowerCase() === 'p' ? 12 : 0)});
    return ' ; ';
  });
  if (!times.length) return matches(rest, text, found, times);
  // A translation writes all its times one way: 4:12 or 16:12, 9 or 09, 0 or 00, 9 or 9:00.
  for (let style = 0; style < 32; style++) {
    if (matches(rest, text, new Map(found), times, {day: !!(style & 1), pad: !!(style & 2), padMidnight: !!(style & 4), addZeros: !!(style & 8), dropZeros: !!(style & 16)})) return true;
  }
  return false;
}

// "4:12pm", "9 a.m.", "1:02:03 pm"; not "$3 pm", "v4pm" or "25pm".
const CLOCK = /(?<![\p{L}\p{N}.,:$€£¥#+]|[$€£¥#] )(1[0-2]|0?[1-9])(?::([0-5]\d)(?::([0-5]\d))?)?\s?([ap])(?:m\b|\.m\.)/giu;

function tally(values) {
  const counts = new Map();
  for (const value of values) counts.set(value, (counts.get(value) ?? 0) + 1);
  return counts;
}
function take(counts, value) {
  if (!counts.get(value)) return false;
  counts.set(value, counts.get(value) - 1);
  return true;
}
const covers = (found, required) => required.every(token => take(found, token)) && [...found.values()].every(count => !count);

function matches(source, text, found, times, style) {
  for (const {hour, parts, clock} of times) {
    const value = String(style.day ? clock : Number(hour));
    if (!take(found, (value === '0' ? style.padMidnight : style.pad) ? value.padStart(2, '0') : value)) return false;
    // Only a whole hour may gain or lose its ":00".
    if (!parts.length && style.addZeros) { if (!take(found, '00')) return false; }
    else if (!(style.dropZeros && parts.every(part => part === '00')) && !parts.every(part => take(found, part))) return false;
  }
  let zeroPrices = (source.match(/[$€£¥]0(?![.,]?\d)|(?<!\d[.,]?)0 ?[$€£¥]/gu) ?? []).length;
  // Spanish, French and other languages write "the 17th century" as "siglo XVII" or "XVIIe siècle".
  const centuries = tally([...source.matchAll(/\b(\d{1,2})(?:st|nd|rd|th)[\s-]+century\b/giu)].map(match => match[1]));
  const romans = tally(text.match(/(?<!\p{L})[IVX]+(?=(?:e|ème|º)?(?!\p{L}))/gu) ?? []);
  const quarters = tally([...source.matchAll(/\bQ([1-4])\b/gu)].map(match => match[1]));
  // One the translation keeps as Q3 cannot also excuse a missing 3.
  for (const [, quarter] of text.matchAll(/(?<![\p{sc=Latin}\p{N}])Q([1-4])(?!\p{N})/gu)) take(quarters, quarter);
  for (const token of numericTokens(source)) {
    if (take(found, token)) continue;
    if (token === '0' && zeroPrices) zeroPrices--;
    else if (centuries.get(token) && take(romans, roman(Number(token)))) take(centuries, token);
    else if (!take(quarters, token)) return false;
  }
  const words = [...source.matchAll(/\p{L}+/gu)].map(({0: word, index}) => ({word, lower: word.toLowerCase(), index}));
  // Words of one number touch: "twenty-one", "one hundred and one", "one point five"; not "per round, and zero fees".
  const touching = (a, b) => words[a] && words[b] && /^[\s\-\u2010\u2011]+$/u.test(source.slice(words[a].index + words[a].word.length, words[b].index));
  const isNumber = position => NUMBER_WORDS.has(words[position]?.lower) || NUMBER_PARTS.has(words[position]?.lower);
  const joined = (position, step) => touching(...(step > 0 ? [position, position + 1] : [position - 1, position]))
    && (isNumber(position + step) || (NUMBER_GLUE.has(words[position + step].lower) && touching(...(step > 0 ? [position + 1, position + 2] : [position - 2, position - 1])) && isNumber(position + 2 * step)));
  const isArticle = position => /^an?$/.test(words[position]?.lower ?? '');
  // "one and a half" is not one, and "half an hour" is not one hour.
  const mixed = position => words[position + 1]?.lower === 'and' && isArticle(position + 2) && isNumber(position + 3) && [0, 1, 2].every(step => touching(position + step, position + step + 1));
  // Nor are "a few", "a quarter of an hour" and "an hour and a half".
  const notOne = position => isArticle(position) && (
    (touching(position - 1, position) && (words[position - 1].lower === 'half' || (words[position - 1].lower === 'of' && isNumber(position - 2))))
    || (touching(position, position + 1) && QUANTITIES.has(words[position + 1].lower)) || mixed(position + 1));
  // "Just a second" is a time, "a second follow-up" is number 2.
  const moment = position => words[position].lower === 'second' && isArticle(position - 1) && (!touching(position, position + 1) || /^(?:after|ago|and|at|before|by|for|from|in|is|later|of|on|or|per|please|to|while|with|without)$/.test(words[position + 1].lower));
  const counters = {1: 0, 2: 0};
  for (const [position, {word, lower}] of words.entries()) {
    if (lower === 'noon') { if (take(found, '12')) take(found, '00'); continue; }
    if (ONE.has(lower) && !notOne(position) && !(touching(position, position + 1) && isNumber(position + 1))) counters[1]++;
    if (TWO.has(lower)) counters[2]++;
    const month = MONTHS.indexOf(lower);
    const value = month >= 0 && /^\p{Lu}/u.test(word) ? month + 1 : NUMBER_WORDS.get(lower);
    if (value === undefined) continue;
    // Only a number word standing alone is its value; a part of a larger number must not pass as a counter either.
    if (month < 0 && (joined(position, 1) || joined(position, -1) || mixed(position))) { if (value in counters) counters[value] = -Infinity; continue; }
    // "a third" and "an eighth" are fractions.
    if (UNIT_ORDINALS.includes(lower) && value > 2 && isArticle(position - 1)) continue;
    if (lower === 'second' && notOne(position - 1)) continue;
    if (moment(position)) { counters[1]++; continue; }
    take(found, String(value));
  }
  // What is left must be a counter such as 1つ or 1页, and no more of them than the source has words for.
  const counted = tally([...asciiDigits(text).matchAll(/(?<![\d.,:])(\d+)(?=\s?[\p{sc=Han}\p{sc=Hiragana}\p{sc=Katakana}\p{sc=Hangul}])/gu)].map(match => match[1]));
  return [...found].every(([token, count]) => !count || (count <= (counters[token] ?? 0) && count <= (counted.get(token) ?? 0)));
}

function sameTokens(a, b) { return JSON.stringify(a) === JSON.stringify(b); }
/**
 * Whole-word match. Source terms match case-sensitively, as DeepL and Google glossaries do, so a
 * product name such as "Contours" does not claim the ordinary word "contours". A required
 * translation may change case, as sentence position or German nouns demand.
 */
// Scripts written without spaces between words: a neighbouring character there never extends a word.
// Combining marks belong to their word: Hindi "कागज" (paper) contains no separate word "गज".
// The kana voicing marks (U+3099, U+309A) are script Inherited, so they are excluded explicitly.
const WORD = '[[\\p{L}\\p{M}\\p{N}_]--[\\p{sc=Han}\\p{sc=Hiragana}\\p{sc=Katakana}\\p{sc=Thai}\\p{sc=Lao}\\p{sc=Khmer}\\p{sc=Myanmar}\\p{sc=Tibetan}\\u3099\\u309a]]';
// Arabic, Hebrew and Korean attach particles to a Latin name (وPDF, MP3의), so only Latin letters, with
// their accents, and digits extend one.
const isLatin = character => /[\p{sc=Latin}\p{Nd}]/u.test(character);
function termPattern(term, flags) {
  const escaped = term.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&');
  const letters = [...term.replace(/\p{M}+/gu, '')];
  const before = isLatin(letters[0]) ? '[\\p{sc=Latin}\\p{N}_]\\p{M}*' : WORD, after = isLatin(letters.at(-1)) ? '[\\p{sc=Latin}\\p{M}\\p{N}_]' : WORD;
  return new RegExp(`(?<!${before})${escaped}(?!${after})`, flags);
}
export function hasTerm(text, term, {ignoreCase = false} = {}) {
  return termPattern(term, ignoreCase ? 'iv' : 'v').test(text);
}
// Capitalized, with no letter of another script, and ending in a letter: "Windows 11" takes no s.
const LATIN_NAME = /^(?=\p{Lu})[\p{sc=Latin}\p{M}\p{N}\p{P}\p{S}\p{Zs}]*(?=\p{L})\p{sc=Latin}\p{M}*$/u;
/**
 * Whether a translation uses the replacement a source term requires. An acronym may take a plural s
 * (PDF → PDFs), and a Latin name the glossary keeps unchanged a genitive s where the source has the
 * possessive (Ubuntu’s → Ubuntus).
 */
export function usesTerm(text, replacement, source, term) {
  if (hasTerm(text, replacement, {ignoreCase: true})) return true;
  const takesS = /^\p{Lu}[\p{Lu}\p{N}]+$/u.test(replacement)
    || (replacement === term && LATIN_NAME.test(term) && ['’s', "'s"].some(possessive => hasTerm(source, term + possessive)));
  return takesS && hasTerm(text, `${replacement}s`);
}
/** Replaces whole-word, case-sensitive occurrences of a term outside placeholders, URLs and markers. */
export function replaceTerm(text, term, replacement) {
  const pattern = termPattern(term, 'gv');
  let result = '', offset = 0;
  for (const {index, token} of protectedSpans(text)) {
    result += text.slice(offset, index).replace(pattern, () => replacement) + token;
    offset = index + token.length;
  }
  return result + text.slice(offset).replace(pattern, () => replacement);
}

/**
 * Whether a glossary term applies to a source message. A term written "=Go" applies only when the
 * whole message is "Go", so a short label can have its own translation without that word being
 * forced into longer messages ("Open the creator…").
 */
/** The glossary providers see: exact-message terms are resolved by the engine itself. */
function providerGlossary(glossary) {
  return Object.fromEntries(Object.entries(glossary).filter(([term]) => !term.startsWith('=')));
}

export function termApplies(source, term) {
  return term.startsWith('=') ? source.trim() === term.slice(1) : hasTerm(source, term);
}

export function validateTranslation(source, text, {glossary = {}, preserveNumbers = true, sourceLocale, avoid = []} = {}) {
  if (typeof text !== 'string' || !text.trim()) return 'The provider returned empty or invalid text.';
  // Whole-word and case-sensitive: German "Sie" (you, formal) but not "sie" (she, they).
  for (const word of avoid) if (hasTerm(text, word) && !hasTerm(source, word)) return `The translation used "${word}", which the style avoids.`;
  if (text.length > Math.max(2048, source.length * 8)) return 'The translation is unexpectedly long.';
  if (/\{\s*\w+\s*,\s*(plural|select|selectordinal)\s*,/.test(source)) return 'ICU plural/select messages require a message-format adapter.';
  if (/<\/?[a-zA-Z][^>]*>/.test(source)) return 'HTML messages require the DOM adapter or a parsed HTML integration.';
  if (/<\/?[a-zA-Z][^>]*>/.test(text)) return 'The provider added HTML to a plain-text translation.';
  if (!sameTokens(protectedTokens(source), protectedTokens(text))) return 'The translation changed a placeholder, URL, or email address.';
  if (!balancedMarkers(text)) return 'The translation misplaced a numbered rich-text marker.';
  if (preserveNumbers && !sameNumbers(source, text, {sourceLocale})) return 'The translation changed a numeric value.';
  for (const [term, replacement] of Object.entries(glossary)) {
    if (!termApplies(source, term)) continue;
    // A cached label must match the exact correction, including its case. A term in prose may inflect in case.
    const matches = term.startsWith('=') ? text.trim() === replacement.trim() : usesTerm(text, replacement, source, term);
    if (!matches) return `The translation did not preserve the glossary term "${term}".`;
  }
  return null;
}

export function summarize(results, locale, issues = []) {
  const counts = Object.fromEntries(STATUS.map(status => [status, results.filter(r => r.status === status).length]));
  return {locale, total: results.length, translated: counts.translated, source: counts.source,
    missing: counts.missing, rejected: counts.rejected, errors: counts.error, needsReview: counts['needs-review'],
    unreviewed: results.filter(r => r.status === 'translated' && !r.reviewed).length,
    issues, segments: results};
}

export function createEngine({sourceLocale = 'en', provider, requireReviewed = false, glossary = {}, style = '', avoid = [], discourage = [], preserveNumbers = true, cacheSize = 2000, batchSize = 64} = {}) {
  sourceLocale = canonicalLocale(sourceLocale);
  if (!provider || typeof provider.translate !== 'function') throw new TypeError('A translation provider is required.');
  // A target-language style note for the translator, such as "Address the reader with du."
  if (typeof style !== 'string' || style.length > 500) throw new TypeError('style must be a string of at most 500 characters.');
  // Words the style rules out, such as German "Sie" for a site that addresses its reader with du.
  for (const [name, words] of Object.entries({avoid, discourage})) {
    if (!Array.isArray(words) || words.length > 50 || words.some(word => typeof word !== 'string' || !word || word.length > 50)) throw new TypeError(`${name} must list at most 50 nonempty words.`);
  }
  if (!Number.isInteger(cacheSize) || cacheSize < 0 || !Number.isInteger(batchSize) || batchSize < 1 || batchSize > 256) throw new TypeError('Invalid cache or batch size.');
  let policy;
  let epoch = 0;
  const cache = new Map();
  const setPolicy = (update = {}) => {
    const next = {...(policy ?? {requireReviewed: !!requireReviewed, glossary, preserveNumbers: !!preserveNumbers}), ...update};
    if (!next.glossary || typeof next.glossary !== 'object' || Array.isArray(next.glossary) || Object.entries(next.glossary).some(([k,v]) => !k || typeof v !== 'string' || !v)) throw new TypeError('Glossary entries must map nonempty terms to nonempty translations.');
    policy = Object.freeze({...next, glossary: Object.freeze({...next.glossary})});
    cache.clear(); epoch++;
  };
  setPolicy();
  const remember = (key, value, requestEpoch) => {
    if (!cacheSize || requestEpoch !== epoch) return;
    cache.delete(key); cache.set(key, value);
    while (cache.size > cacheSize) cache.delete(cache.keys().next().value);
  };
  return {
    sourceLocale, setPolicy,
    clearCache() { cache.clear(); epoch++; },
    async translate(segments, {locale, signal} = {}) {
      locale = canonicalLocale(locale);
      if (!Array.isArray(segments) || segments.length > 10000) throw new TypeError('Segments must be an array of at most 10,000 entries.');
      const ids = new Set();
      for (const s of segments) {
        if (!s || typeof s.id !== 'string' || !s.id || ids.has(s.id) || typeof s.source !== 'string' || s.source.length > 20000 || (s.context !== undefined && (typeof s.context !== 'string' || s.context.length > 2000)) || (s.kind !== undefined && typeof s.kind !== 'string')) throw new TypeError('Each segment needs a unique ID and bounded source/context text.');
        if (s.references !== undefined && (!Array.isArray(s.references) || s.references.length > 8 || s.references.some(r => typeof r?.source !== 'string' || !r.source.trim() || typeof r.text !== 'string' || !r.text.trim()) || s.references.reduce((sum, r) => sum + r.source.length + r.text.length, 0) > 4000)) throw new TypeError('references must list at most 8 translated examples of bounded length.');
        ids.add(s.id);
      }
      signal?.throwIfAborted();
      const requestPolicy = policy;
      const requestEpoch = epoch;
      const prepared = segments.map(s => {
        const source = s.source.trim();
        const leading = s.source.match(/^\s*/)[0];
        const trailing = source ? s.source.match(/\s*$/)[0] : '';
        return {s, source, leading, trailing, key: JSON.stringify([locale, source, s.context ?? '', s.kind ?? 'text', ...(s.references?.length ? [s.references.map(r => [r.source, r.text])] : [])])};
      });
      const resolved = new Map();
      const pending = new Map();
      for (const p of prepared) {
        const exact = Object.hasOwn(requestPolicy.glossary, `=${p.source}`) ? requestPolicy.glossary[`=${p.source}`] : undefined;
        if (locale === sourceLocale || !p.source || !/\p{L}/u.test(p.source)) {
          resolved.set(p.key, {text: p.source, status: 'source', reviewed: true});
        } else if (exact !== undefined) {
          // An exact-message term is the label's translation; no provider is asked. It passes the
          // same validation and review gate as a provider's output.
          const reason = validateTranslation(p.source, exact, {...requestPolicy, sourceLocale, avoid});
          if (reason) resolved.set(p.key, {text: p.source, status: 'rejected', reviewed: false, reason});
          else if (requestPolicy.requireReviewed) resolved.set(p.key, {text: p.source, status: 'needs-review', reviewed: false, candidate: exact, reason: 'Approve this translation before displaying it.'});
          else resolved.set(p.key, {text: exact, status: 'translated', reviewed: false});
        } else if (cache.has(p.key)) {
          const result = cache.get(p.key); cache.delete(p.key); cache.set(p.key, result); resolved.set(p.key, result);
        } else if (!pending.has(p.key)) pending.set(p.key, p);
      }
      const work = [...pending.values()];
      for (let offset = 0; offset < work.length; offset += batchSize) {
        signal?.throwIfAborted();
        const batch = work.slice(offset, offset + batchSize);
        const request = batch.map((p, index) => ({id: `s${offset + index}`, source: p.source, context: p.s.context ?? '', kind: p.s.kind ?? 'text', ...(p.s.references?.length ? {references: p.s.references.map(({source, text}) => ({source, text}))} : {})}));
        let outputs;
        try {
          outputs = await provider.translate({sourceLocale, targetLocale: locale, segments: request, glossary: providerGlossary(requestPolicy.glossary), ...(style ? {style} : {}), ...(avoid.length ? {avoid} : {}), ...(discourage.length ? {discourage} : {}), signal});
          signal?.throwIfAborted();
          if (!Array.isArray(outputs)) throw new TypeError('The provider response must be an array.');
          const outputIds = new Set();
          for (const output of outputs) {
            if (!output || typeof output.id !== 'string' || outputIds.has(output.id) || !request.some(s => s.id === output.id)) throw new TypeError('The provider returned duplicate or unknown IDs.');
            outputIds.add(output.id);
          }
        } catch (error) {
          if (signal?.aborted || error?.name === 'AbortError') throw error;
          for (const p of batch) resolved.set(p.key, {text: p.source, status: 'error', reviewed: false, reason: error?.userFacing ? error.message : 'Translation provider failed. Check the service and retry.'});
          continue;
        }
        const byId = new Map(outputs.map(o => [o.id, o]));
        batch.forEach((p,index) => {
          const output = byId.get(request[index].id);
          let result;
          if (!output) result = {text: p.source, status: 'missing', reviewed: false, reason: 'No translation is available for this text and context.'};
          else if (['missing','rejected','error','needs-review'].includes(output.status)) {
            result = {text:p.source, status:output.status, reviewed:false, reason:typeof output.reason === 'string' ? output.reason.slice(0,1000) : 'The service retained the source text.'};
          } else {
            const reason = validateTranslation(p.source, output.text, {...requestPolicy, sourceLocale, avoid});
            if (reason) result = {text: p.source, status: 'rejected', reviewed: false, reason};
            else if (requestPolicy.requireReviewed && output.reviewed !== true) result = {text: p.source, status: 'needs-review', reviewed: false, candidate:output.text.trim(), reason: 'Approve this translation before displaying it.'};
            else result = {text: output.text.trim(), status: 'translated', reviewed: output.reviewed === true};
          }
          resolved.set(p.key, result);
          // Failed and missing results remain retryable when a provider recovers.
          if (result.status === 'translated') remember(p.key, result, requestEpoch);
        });
      }
      signal?.throwIfAborted();
      return prepared.map(p => {
        const result = resolved.get(p.key);
        return {...result, id: p.s.id, source: p.s.source,
          text: result.status === 'translated' ? p.leading + result.text + p.trailing : p.s.source};
      });
    }
  };
}
