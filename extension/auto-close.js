/**
 * URL patterns for tabs that should close themselves after a delay (launcher pages and similar).
 * Shared by the options page (validation feedback) and the service worker (matching).
 *
 * One pattern per line; blank lines and lines starting with # are ignored.
 *   - `*` matches any text. In the host part it never crosses a `/`.
 *   - A pattern without a scheme matches http and https.
 *   - A pattern matches the start of the URL, so a shorter pattern also matches longer URLs.
 *   - Matching is case-insensitive and includes the query string and fragment.
 */
(function (g) {
  'use strict';

  var MIN_DELAY_SECONDS = 1;
  var MAX_DELAY_SECONDS = 3600;
  var DEFAULT_DELAY_SECONDS = 10;
  // A pattern needs some literal text so that `*` or `https://*` cannot match every tab.
  var MIN_LITERAL_CHARACTERS = 4;

  function escapeLiteral(text) {
    return text.replace(/[.+?^${}()|[\]\\]/g, '\\$&');
  }

  function wildcardToSource(text, wildcard) {
    return text.split('*').map(escapeLiteral).join(wildcard);
  }

  /** Compile one pattern line, or return null when it is empty, a comment, or too broad. */
  function compilePattern(line) {
    var pattern = String(line || '').trim();
    if (!pattern || pattern.charAt(0) === '#') return null;

    var scheme = /^([a-z*]+):\/\//i.exec(pattern);
    var rest = scheme ? pattern.slice(scheme[0].length) : pattern;
    if (rest.replace(/\*/g, '').length < MIN_LITERAL_CHARACTERS) return null;

    var slash = rest.indexOf('/');
    var host = slash === -1 ? rest : rest.slice(0, slash);
    var path = slash === -1 ? '' : rest.slice(slash);
    var schemeSource = scheme
      ? wildcardToSource(scheme[1], '[a-z]+') + ':\\/\\/'
      : 'https?:\\/\\/';
    try {
      return new RegExp('^' + schemeSource + wildcardToSource(host, '[^/]*') + wildcardToSource(path, '.*'), 'i');
    } catch (_) {
      return null;
    }
  }

  /** @returns {{ patterns: RegExp[], ignored: number }} ignored counts non-comment lines that were unusable. */
  g.parseAutoCloseUrlPatterns = function (text) {
    var patterns = [];
    var ignored = 0;
    String(text || '').split(/\r?\n/).forEach(function (line) {
      var trimmed = line.trim();
      if (!trimmed || trimmed.charAt(0) === '#') return;
      var compiled = compilePattern(trimmed);
      if (compiled) patterns.push(compiled); else ignored++;
    });
    return { patterns: patterns, ignored: ignored };
  };

  g.urlMatchesAutoClose = function (url, patterns) {
    if (typeof url !== 'string' || !url) return false;
    return patterns.some(function (pattern) { return pattern.test(url); });
  };

  /** Seconds in the allowed range, or the default for anything else. */
  g.normalizeAutoCloseDelay = function (value) {
    var seconds = Number(value);
    return seconds >= MIN_DELAY_SECONDS && seconds <= MAX_DELAY_SECONDS ? seconds : DEFAULT_DELAY_SECONDS;
  };
  g.AUTO_CLOSE_DELAY_LIMITS = { min: MIN_DELAY_SECONDS, max: MAX_DELAY_SECONDS, fallback: DEFAULT_DELAY_SECONDS };
})(globalThis);
