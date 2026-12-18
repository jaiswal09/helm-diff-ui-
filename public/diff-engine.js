(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
  } else {
    root.HelmDiffEngine = factory();
  }
}(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  function decodeHtmlEntities(str) {
    if (!str) return '';
    return str
      .replace(/&lt;/g, '<')
      .replace(/&gt;/g, '>')
      .replace(/&quot;/g, '"')
      .replace(/&#39;/g, "'")
      .replace(/&nbsp;/g, ' ')
      .replace(/&amp;/g, '&');
  }

  function stripLegacySpanTags(line) {
    if (!line) return '';
    return decodeHtmlEntities(line.replace(/<\/?span\b[^>]*>/gi, ''));
  }

  /**
   * Accurately classifies a single line from Helm Diff output.
   * Crucially, only lines starting at column 0 with '+' or '-' are diff changes;
   * indented YAML list items like '  - envFrom:' or '  -Dhttp.proxyPort=...' remain 'context'.
   */
  function classifyDiffLine(rawLine) {
    const text = stripLegacyDiffLine(rawLine);

    if (/^\+(?!\+\+)/.test(text)) {
      return { type: 'added', text };
    }
    if (/^-(?!--)/.test(text)) {
      return { type: 'removed', text };
    }
    if (/^(?:Error|ERROR|WARN|WARNING):/.test(text)) {
      return { type: 'error', text };
    }
    if (/^[^\s+\-].*?\bhas (?:changed|been added|been removed):$/.test(text.trimEnd())) {
      return { type: 'resource-header', text };
    }
    return { type: 'context', text };
  }

  function stripLegacyDiffLine(rawLine) {
    return stripLegacySpanTags(String(rawLine || '').replace(/\r$/, ''));
  }

  /**
   * Compiles user-provided exclusion strings into matcher objects.
   * Supports /regex/flags syntax or case-insensitive key/substring matching.
   */
  function compileExclusionPatterns(patterns) {
    if (!Array.isArray(patterns)) return [];
    const compiled = [];
    for (const raw of patterns) {
      const trimmed = String(raw || '').trim();
      if (!trimmed) continue;

      if (trimmed.length > 2 && trimmed.startsWith('/') && trimmed.lastIndexOf('/') > 0) {
        const lastSlash = trimmed.lastIndexOf('/');
        const body = trimmed.slice(1, lastSlash);
        const flags = trimmed.slice(lastSlash + 1) || 'i';
        try {
          compiled.push({
            raw: trimmed,
            type: 'regex',
            regex: new RegExp(body, flags.includes('i') ? flags : flags + 'i')
          });
          continue;
        } catch (_) {
          // Fall through to literal match if regex is invalid
        }
      }

      const escaped = trimmed.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      // Match as YAML key/property or substring
      compiled.push({
        raw: trimmed,
        type: 'literal',
        lower: trimmed.toLowerCase(),
        keyRegex: new RegExp('(?:^|[\\s.\\-/])' + escaped + '(?:\\s*[:=]|\\b|$)', 'i')
      });
    }
    return compiled;
  }

  function lineMatchesPattern(textWithoutDiffPrefix, pattern, yamlPath) {
    if (pattern.type === 'regex') {
      return pattern.regex.test(textWithoutDiffPrefix) || (yamlPath && pattern.regex.test(yamlPath));
    }
    if (
      textWithoutDiffPrefix.toLowerCase().includes(pattern.lower) ||
      pattern.keyRegex.test(textWithoutDiffPrefix)
    ) {
      return true;
    }
    if (yamlPath) {
      const pathLower = yamlPath.toLowerCase();
      if (pathLower === pattern.lower || pathLower.endsWith('.' + pattern.lower)) {
        return true;
      }
    }
    return false;
  }

  function extractYamlKeyFromBody(trimmedBody) {
    if (!trimmedBody || trimmedBody.startsWith('#')) return '';
    const match = trimmedBody.match(/^(?:-\s+)?([^:#\s][^:#]*?)\s*:(?:\s|$)/);
    if (!match) return '';
    return match[1].trim().replace(/^["']|["']$/g, '');
  }

  function getAlignedBodyAndIndent(lineText, isDiffFormat) {
    let aligned = lineText;
    let body = lineText;
    if (isDiffFormat && /^[+\- ]/.test(lineText)) {
      aligned = ' ' + lineText.slice(1);
      body = lineText.slice(1);
    }
    const match = aligned.match(/^(\s*)/);
    const indent = match ? match[1].length : 0;
    return { indent, body };
  }

  function isYamlBlockParent(bodyText) {
    const trimmed = bodyText.trim();
    if (!trimmed || trimmed.startsWith('#')) return false;
    // Matches `key:`, `- key:`, `key: |`, `key: >`, `key: |-`, `key: >-` (no inline scalar value)
    return /^(?:-\s+)?[^:#]+:\s*(?:[|>][+-]?\d*)?(?:\s+#.*)?$/.test(trimmed);
  }

  function isYamlListItem(bodyText) {
    return /^\s*-\s+/.test(bodyText);
  }

  /**
   * Filters lines according to exclusion patterns with YAML block-path & child skipping.
   */
  function filterLinesWithExclusions(lines, compiledPatterns, options) {
    const opts = Object.assign({ blockAware: true, isDiffFormat: true }, options || {});
    if (!compiledPatterns || compiledPatterns.length === 0) {
      return { lines: lines.slice(), excludedCount: 0 };
    }

    const result = [];
    let excludedCount = 0;
    let skipUntilIndent = null;
    const yamlStack = [];

    for (let i = 0; i < lines.length; i++) {
      const item = lines[i];
      const text = typeof item === 'string' ? item : item.text;
      const type = typeof item === 'string' ? 'context' : item.type;

      if (type === 'resource-header' || type === 'error' || type === 'hunk') {
        skipUntilIndent = null;
        yamlStack.length = 0;
        result.push(item);
        continue;
      }

      const { indent, body } = getAlignedBodyAndIndent(text, opts.isDiffFormat);
      const trimmedBody = body.trim();

      const yamlKey = extractYamlKeyFromBody(trimmedBody);
      let currentPath = '';
      if (yamlKey) {
        while (yamlStack.length > 0 && yamlStack[yamlStack.length - 1].indent >= indent) {
          yamlStack.pop();
        }
        const parentPath = yamlStack.length > 0 ? yamlStack[yamlStack.length - 1].path : '';
        currentPath = parentPath ? `${parentPath}.${yamlKey}` : yamlKey;
        yamlStack.push({ indent, key: yamlKey, path: currentPath });
      } else if (trimmedBody && yamlStack.length > 0) {
        while (yamlStack.length > 0 && yamlStack[yamlStack.length - 1].indent >= indent) {
          yamlStack.pop();
        }
        currentPath = yamlStack.length > 0 ? yamlStack[yamlStack.length - 1].path : '';
      }

      if (skipUntilIndent !== null) {
        if (!trimmedBody || indent > skipUntilIndent) {
          excludedCount++;
          continue;
        }
        skipUntilIndent = null;
      }

      const matched = compiledPatterns.some((pat) => lineMatchesPattern(body, pat, currentPath));
      if (matched) {
        excludedCount++;
        if (opts.blockAware && (isYamlBlockParent(body) || isYamlListItem(body))) {
          skipUntilIndent = indent;
        }
        continue;
      }

      result.push(item);
    }

    return { lines: result, excludedCount };
  }

  function unquoteYamlToken(token) {
    const t = String(token == null ? '' : token).trim();
    if (t.length >= 2 && t[0] === '"' && t[t.length - 1] === '"') {
      return t.slice(1, -1).replace(/\\"/g, '"').replace(/\\\\/g, '\\');
    }
    if (t.length >= 2 && t[0] === "'" && t[t.length - 1] === "'") {
      return t.slice(1, -1).replace(/''/g, "'");
    }
    return t;
  }

  /**
   * Normalizes a YAML line so differences solely caused by single/double/unquoted
   * scalar strings on matching key/value pairs evaluate as equal.
   */
  function normalizeYamlLineForQuoteCompare(rawLineText) {
    let body = String(rawLineText || '');
    if (/^[+\- ]/.test(body)) {
      body = body.slice(1);
    }
    const prefixMatch = body.match(/^(\s*(?:-\s+)?)(.*)$/);
    const prefix = prefixMatch ? prefixMatch[1] : '';
    const rest = (prefixMatch ? prefixMatch[2] : body).trim();
    if (!rest) return prefix;

    const kvMatch = rest.match(/^([^:#\n][^:\n]*?):(?:\s+(.*)|\s*)$/);
    if (kvMatch) {
      const normKey = unquoteYamlToken(kvMatch[1]);
      const rawVal = kvMatch[2] !== undefined ? kvMatch[2] : '';
      const normVal = unquoteYamlToken(rawVal);
      return `${prefix}${normKey}:${normVal !== '' ? ' ' + normVal : ''}`;
    }

    return `${prefix}${unquoteYamlToken(rest)}`;
  }

  /**
   * Suppresses contiguous removed+added pairs whose only difference is YAML quoting ("" vs '' vs unquoted).
   */
  function suppressReorderedDiffEntries(classifiedLines, options) {
    const opts = Object.assign({ ignoreQuotes: false }, options || {});
    const list = Array.isArray(classifiedLines) ? classifiedLines : [];
    const removedIndices = [];
    const addedIndices = [];

    const norm = (text) => {
      if (opts.ignoreQuotes) return normalizeYamlLineForQuoteCompare(text);
      return /^[+\- ]/.test(text) ? text.slice(1) : text;
    };

    for (let i = 0; i < list.length; i++) {
      if (list[i].type === 'removed') removedIndices.push(i);
      else if (list[i].type === 'added') addedIndices.push(i);
    }

    if (removedIndices.length === 0 || addedIndices.length === 0) {
      return { lines: list.slice(), reorderedCount: 0 };
    }

    const addedUsed = new Set();
    const removedMatched = new Set();
    const addedConvertedToContext = new Set();

    for (const rIdx of removedIndices) {
      const rKey = norm(list[rIdx].text).trim();
      if (!rKey) continue;
      for (const aIdx of addedIndices) {
        if (addedUsed.has(aIdx)) continue;
        if (rKey === norm(list[aIdx].text).trim()) {
          addedUsed.add(aIdx);
          removedMatched.add(rIdx);
          addedConvertedToContext.add(aIdx);
          break;
        }
      }
    }

    if (removedMatched.size === 0) {
      return { lines: list.slice(), reorderedCount: 0 };
    }

    const out = [];
    for (let i = 0; i < list.length; i++) {
      if (removedMatched.has(i)) continue;
      if (addedConvertedToContext.has(i)) {
        out.push({ type: 'context', text: ' ' + list[i].text.slice(1) });
      } else {
        out.push(list[i]);
      }
    }

    return { lines: out, reorderedCount: removedMatched.size };
  }

  function compareAscii(a, b) {
    return a < b ? -1 : a > b ? 1 : 0;
  }

  function canonicalizeYamlBlock(lines, baseIndent, isTopLevel) {
    if (!lines || lines.length === 0) return [];
    const firstTrimmed = lines.find((l) => l.trim() && !l.trimStart().startsWith('#'));
    if (!firstTrimmed) return [];

    // Check if this block is a YAML sequence (starts with `- ` at baseIndent)
    const seqRegex = new RegExp('^\\s{' + baseIndent + '}-(?:\\s|$)');
    if (seqRegex.test(firstTrimmed)) {
      const out = [];
      let i = 0;
      while (i < lines.length) {
        const line = lines[i];
        const trimmed = line.trim();
        if (!trimmed || trimmed.startsWith('#')) { i++; continue; }
        const indMatch = line.match(/^(\s*)/);
        const ind = indMatch ? indMatch[1].length : 0;
        if (ind === baseIndent && /^-(?:\s|$)/.test(trimmed)) {
          const itemLines = [line];
          i++;
          while (i < lines.length) {
            const next = lines[i];
            const nt = next.trim();
            const nInd = next.match(/^(\s*)/)[1].length;
            if (nt && nInd <= baseIndent) break;
            if (nt) itemLines.push(next);
            i++;
          }
          // Check if the list item is a mapping (`- key: ...`)
          const listMapMatch = itemLines[0].match(/^(\s*)-\s+([^:#\s][^:#]*?:.*)$/);
          if (listMapMatch) {
            const itemPrefixSpaces = listMapMatch[1];
            const childIndent = itemPrefixSpaces.length + 2;
            const normalizedMapLines = [
              ' '.repeat(childIndent) + listMapMatch[2],
              ...itemLines.slice(1)
            ];
            const sortedItem = canonicalizeYamlBlock(normalizedMapLines, childIndent, false);
            if (sortedItem.length > 0) {
              sortedItem[0] = itemPrefixSpaces + '- ' + sortedItem[0].slice(childIndent);
              out.push(...sortedItem);
            }
          } else {
            out.push(...itemLines);
          }
        } else {
          out.push(line);
          i++;
        }
      }
      return out;
    }

    // Otherwise, treat as a YAML mapping block
    const entries = [];
    let i = 0;
    while (i < lines.length) {
      const line = lines[i];
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith('#')) { i++; continue; }

      const match = line.match(/^(\s*)([^:#\s][^:#]*?):(.*)$/);
      const indent = match ? match[1].length : baseIndent;
      if (match && indent === baseIndent) {
        const key = match[2].trim();
        const rest = match[3];
        const entryLines = [line];
        i++;
        const isBlockScalar = /^\s*[|>][+-]?\d*\s*(?:#.*)?$/.test(rest);
        const childLines = [];
        while (i < lines.length) {
          const next = lines[i];
          const nextTrimmed = next.trim();
          const nextIndent = next.match(/^(\s*)/)[1].length;
          if (nextTrimmed && nextIndent <= baseIndent) break;
          if (!nextTrimmed && !isBlockScalar) { i++; continue; }
          childLines.push(next);
          i++;
        }

        if (childLines.length > 0 && !isBlockScalar && !/^\s*$/.test(rest) && !/^\s*[\{\[]/.test(rest)) {
          const joined = line.replace(/\s+$/, '') + ' ' + childLines.map((c) => c.trim()).join(' ');
          entries.push({ key, lines: [joined] });
        } else if (childLines.length > 0 && /^\s*$/.test(rest) && !isBlockScalar) {
          const subFirst = childLines.find((c) => c.trim());
          const subIndent = subFirst ? subFirst.match(/^(\s*)/)[1].length : baseIndent + 2;
          const sortedSub = canonicalizeYamlBlock(childLines, subIndent, false);
          entries.push({ key, lines: [line, ...sortedSub] });
        } else {
          entries.push({ key, lines: entryLines.concat(childLines) });
        }
      } else {
        entries.push({ key: trimmed, lines: [line] });
        i++;
      }
    }

    if (isTopLevel) {
      const preferredOrder = ['apiVersion', 'kind', 'metadata', 'immutable', 'spec', 'data', 'binaryData', 'rules', 'subjects', 'roleRef'];
      const rank = (k) => {
        const idx = preferredOrder.indexOf(k);
        return idx === -1 ? preferredOrder.length : idx;
      };
      entries.sort((a, b) => {
        const ra = rank(a.key);
        const rb = rank(b.key);
        if (ra !== rb) return ra - rb;
        return compareAscii(a.key, b.key);
      });
    } else {
      entries.sort((a, b) => compareAscii(a.key, b.key));
    }

    const out = [];
    for (const e of entries) {
      out.push(...e.lines);
    }
    return out;
  }

  /**
   * Canonicalizes any Kubernetes YAML resource document by stripping `# Source:` comments,
   * sorting mapping keys recursively (preserving sequence element order while sorting keys inside each element),
   * and folding multi-line wrapped plain scalar values.
   */
  function canonicalizeYamlLines(rawLines) {
    const lines = (rawLines || []).filter((l) => !l.trimStart().startsWith('# Source:'));
    const firstNonEmpty = lines.find((l) => l.trim() && !l.trimStart().startsWith('#'));
    const baseIndent = firstNonEmpty ? firstNonEmpty.match(/^(\s*)/)[1].length : 0;
    return canonicalizeYamlBlock(lines, baseIndent, baseIndent === 0);
  }

  function canonicalizeConfigMapLines(rawLines) {
    return canonicalizeYamlLines(rawLines);
  }

  function isConfigMapResource(kind, title) {
    if (kind && String(kind).toLowerCase() === 'configmap') return true;
    if (title && /\bConfigMap\b/i.test(title)) return true;
    return false;
  }

  function shouldIgnoreKeyOrder(opts, resourceKey) {
    if (opts.ignoreKeyOrder === true || opts.ignoreConfigMapOrder === true) return true;
    if (opts.ignoreKeyOrderMap && resourceKey && opts.ignoreKeyOrderMap[resourceKey]) return true;
    if (opts.ignoreConfigMapOrderMap && resourceKey && opts.ignoreConfigMapOrderMap[resourceKey]) return true;
    return false;
  }
  function suppressQuoteOnlyDiffs(classifiedLines) {
    const list = Array.isArray(classifiedLines) ? classifiedLines : [];
    const out = [];
    let suppressedCount = 0;
    let i = 0;

    while (i < list.length) {
      if (list[i].type !== 'removed') {
        out.push(list[i]);
        i++;
        continue;
      }

      const removedRun = [];
      while (i < list.length && list[i].type === 'removed') {
        removedRun.push(list[i]);
        i++;
      }
      const addedRun = [];
      while (i < list.length && list[i].type === 'added') {
        addedRun.push(list[i]);
        i++;
      }

      if (addedRun.length === 0) {
        out.push(...removedRun);
        continue;
      }

      const addedMatched = new Array(addedRun.length).fill(false);
      const removedMatchedTo = new Array(removedRun.length).fill(-1);

      for (let r = 0; r < removedRun.length; r++) {
        const rNorm = normalizeYamlLineForQuoteCompare(removedRun[r].text);
        for (let a = 0; a < addedRun.length; a++) {
          if (addedMatched[a]) continue;
          if (rNorm === normalizeYamlLineForQuoteCompare(addedRun[a].text)) {
            addedMatched[a] = true;
            removedMatchedTo[r] = a;
            break;
          }
        }
      }

      for (let r = 0; r < removedRun.length; r++) {
        if (removedMatchedTo[r] !== -1) {
          const matchedAdded = addedRun[removedMatchedTo[r]];
          suppressedCount++;
          out.push({ type: 'context', text: ' ' + matchedAdded.text.slice(1) });
        } else {
          out.push(removedRun[r]);
        }
      }
      for (let a = 0; a < addedRun.length; a++) {
        if (!addedMatched[a]) {
          out.push(addedRun[a]);
        }
      }
    }

    return { lines: out, suppressedCount };
  }

  /**
   * Collapses unchanged context lines around diff hunks, similar to `git diff -U<context>`.
   */
  function buildCompactHunks(lines, contextLines) {
    const ctx = typeof contextLines === 'number' ? contextLines : 3;
    const changeIndices = [];
    for (let i = 0; i < lines.length; i++) {
      const t = lines[i].type;
      if (t === 'added' || t === 'removed' || t === 'error') {
        changeIndices.push(i);
      }
    }

    if (changeIndices.length === 0) {
      return [];
    }

    const keep = new Array(lines.length).fill(false);
    for (const idx of changeIndices) {
      const start = Math.max(0, idx - ctx);
      const end = Math.min(lines.length - 1, idx + ctx);
      for (let j = start; j <= end; j++) {
        keep[j] = true;
      }
    }

    const out = [];
    let skipping = false;
    let skippedCount = 0;

    for (let i = 0; i < lines.length; i++) {
      if (keep[i]) {
        if (skipping && skippedCount > 0) {
          out.push({ type: 'separator', text: `... ${skippedCount} unchanged line${skippedCount === 1 ? '' : 's'} hidden ...` });
        }
        skipping = false;
        skippedCount = 0;
        out.push(lines[i]);
      } else {
        skipping = true;
        skippedCount++;
      }
    }

    if (skipping && skippedCount > 0) {
      out.push({ type: 'separator', text: `... ${skippedCount} unchanged line${skippedCount === 1 ? '' : 's'} hidden ...` });
    }

    return out;
  }

  /**
   * Splits classified diff lines into per-Kubernetes-resource blocks.
   */
  function splitIntoResourceBlocks(classifiedLines) {
    const resources = [];
    let current = null;

    for (const line of classifiedLines) {
      if (line.type === 'resource-header') {
        if (current) resources.push(current);
        current = {
          title: line.text.trim(),
          lines: []
        };
      } else {
        if (!current) {
          current = {
            title: 'Output',
            lines: []
          };
        }
        current.lines.push(line);
      }
    }

    if (current) resources.push(current);
    return resources;
  }

  /**
   * Parses a Helm-vs-Cluster Markdown report generated by helm-diff.ps1.
   */
  function parseHelmDiffReport(markdownText) {
    const lines = String(markdownText || '').replace(/\r\n/g, '\n').replace(/\r/g, '\n').split('\n');
    const reportMeta = {
      title: 'Helm Diff Report',
      date: '',
      environment: '',
      context: '',
      namespace: '',
      helmVersion: '',
      notes: []
    };

    const microservices = [];
    let currentMs = null;
    let inHeader = true;
    let inPre = false;
    let preLines = [];

    function flushMs() {
      if (!currentMs) return;
      if (inPre) {
        currentMs.rawPreLines = preLines.slice();
        inPre = false;
        preLines = [];
      }
      finalizeMsSection(currentMs);
      microservices.push(currentMs);
      currentMs = null;
    }

    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];

      if (!inPre) {
        const headingMatch = line.match(/^##\s+(.+)$/);
        if (headingMatch) {
          inHeader = false;
          flushMs();
          currentMs = {
            name: headingMatch[1].trim(),
            release: headingMatch[1].trim(),
            chart: '',
            values: '',
            infra: '',
            rawPreLines: [],
            errorNotes: [],
            infoNotes: [],
            status: 'clean',
            resources: []
          };
          continue;
        }

        // Capture standalone skip lines emitted between MS sections (e.g. "Chart not found for reportservice - skipping")
        const skipMatch = line.match(/^(?:Chart not found for|Microservice values not found:.*?- skipping|Infrastructure values not found:.*?- skipping)\s*(.*)$/i);
        if (skipMatch && !inHeader) {
          let skippedName = '';
          const chartSkip = line.match(/^Chart not found for\s+([^\s]+)\s*-\s*skipping/i);
          const generalSkip = line.match(/-\s*skipping\s+([^\s]+)\s*$/i);
          if (chartSkip) skippedName = chartSkip[1];
          else if (generalSkip) skippedName = generalSkip[1];

          if (skippedName) {
            flushMs();
            microservices.push({
              name: skippedName,
              release: skippedName,
              chart: '',
              values: '',
              infra: '',
              rawPreLines: [],
              errorNotes: [],
              infoNotes: [line.trim()],
              status: 'skipped',
              resources: []
            });
            continue;
          }
        }
      }

      if (inHeader) {
        if (line.startsWith('# ')) {
          reportMeta.title = line.slice(2).trim();
        } else if (line.startsWith('- Date:')) {
          reportMeta.date = line.slice(7).trim();
        } else if (line.startsWith('- Environment:')) {
          reportMeta.environment = line.slice(14).trim();
        } else if (line.startsWith('- Kubernetes context:')) {
          reportMeta.context = line.slice(21).trim();
        } else if (line.startsWith('- Namespace:')) {
          reportMeta.namespace = line.slice(12).trim();
        } else if (line.startsWith('- Helm:')) {
          reportMeta.helmVersion = line.slice(7).trim();
        } else if (line.startsWith('> ')) {
          reportMeta.notes.push(line.slice(2).trim());
        }
        continue;
      }

      if (!currentMs) continue;

      if (!inPre) {
        if (/^<pre\b/i.test(line.trim())) {
          inPre = true;
          preLines = [];
          // Check if there is inline content right after <pre ...>
          const afterTag = line.replace(/^.*?<pre\b[^>]*>/i, '');
          if (afterTag) {
            if (afterTag.includes('</pre>')) {
              preLines.push(afterTag.replace(/<\/pre>.*$/i, ''));
              currentMs.rawPreLines = preLines.slice();
              inPre = false;
              preLines = [];
            } else {
              preLines.push(afterTag);
            }
          }
          continue;
        }

        const releaseMatch = line.match(/^- Helm release:\s*`?([^`]+)`?/i);
        if (releaseMatch) { currentMs.release = releaseMatch[1].trim(); continue; }

        const chartMatch = line.match(/^- Chart:\s*`?([^`]+)`?/i);
        if (chartMatch) { currentMs.chart = chartMatch[1].trim(); continue; }

        const valuesMatch = line.match(/^- Values:\s*`?([^`]+)`?/i);
        if (valuesMatch) { currentMs.values = valuesMatch[1].trim(); continue; }

        const infraMatch = line.match(/^- Infra:\s*`?([^`]+)`?/i);
        if (infraMatch) { currentMs.infra = infraMatch[1].trim(); continue; }

        const errNoteMatch = line.match(/^>\s*\*\*ERROR:\*\*\s*(.+)$/i);
        if (errNoteMatch) {
          currentMs.errorNotes.push(errNoteMatch[1].trim());
          continue;
        }
      } else {
        if (/<\/pre>/i.test(line)) {
          const beforeEnd = line.replace(/<\/pre>.*$/i, '');
          if (beforeEnd) preLines.push(beforeEnd);
          currentMs.rawPreLines = preLines.slice();
          inPre = false;
          preLines = [];
          continue;
        }
        preLines.push(line);
      }
    }

    flushMs();

    return {
      mode: 'helm-vs-cluster',
      meta: reportMeta,
      microservices
    };
  }

  function finalizeMsSection(ms) {
    const classified = ms.rawPreLines.map(classifyDiffLine);
    ms.resources = splitIntoResourceBlocks(classified);

    let hasError = ms.errorNotes.length > 0;
    let hasChanges = false;
    for (const line of classified) {
      if (line.type === 'error') hasError = true;
      if (line.type === 'added' || line.type === 'removed') hasChanges = true;
    }

    if (hasError) ms.status = 'error';
    else if (hasChanges) ms.status = 'changed';
    else ms.status = 'clean';
  }

  /**
   * Evaluates a Helm-vs-Cluster MS section with exclusion patterns and view options.
   */
  function evaluateClusterMs(ms, compiledPatterns, options) {
    const opts = Object.assign({ blockAware: true, compact: false, contextLines: 3, ignoreQuotes: false }, options || {});
    if (ms.status === 'skipped') {
      return {
        name: ms.name,
        release: ms.release,
        chart: ms.chart,
        values: ms.values,
        infra: ms.infra,
        status: 'skipped',
        addedCount: 0,
        removedCount: 0,
        excludedCount: 0,
        quoteIgnoredCount: 0,
        ignoreQuotes: Boolean(opts.ignoreQuotes),
        errorNotes: ms.errorNotes,
        infoNotes: ms.infoNotes,
        resources: []
      };
    }

    let addedCount = 0;
    let removedCount = 0;
    let excludedCount = 0;
    let quoteIgnoredCount = 0;
    let hasError = ms.errorNotes.length > 0;
    const evaluatedResources = [];

    for (const res of ms.resources) {
      const isCm = isConfigMapResource('', res.title);
      const resourceKey = `${ms.name}::${isCm ? 'ConfigMap' : 'Resource'}::${res.title}`;
      const ignoreOrder = shouldIgnoreKeyOrder(opts, resourceKey);

      const filtered = filterLinesWithExclusions(res.lines, compiledPatterns, {
        blockAware: opts.blockAware,
        isDiffFormat: true
      });
      excludedCount += filtered.excludedCount;

      let workingLines = filtered.lines;
      if (ignoreOrder) {
        const ordRes = suppressReorderedDiffEntries(workingLines, { ignoreQuotes: opts.ignoreQuotes });
        workingLines = ordRes.lines;
      }
      if (opts.ignoreQuotes) {
        const qRes = suppressQuoteOnlyDiffs(workingLines);
        workingLines = qRes.lines;
        quoteIgnoredCount += qRes.suppressedCount;
      }

      let resAdded = 0;
      let resRemoved = 0;
      let resError = false;
      for (const l of workingLines) {
        if (l.type === 'added') { resAdded++; addedCount++; }
        else if (l.type === 'removed') { resRemoved++; removedCount++; }
        else if (l.type === 'error') { resError = true; hasError = true; }
      }

      const displayLines = opts.compact
        ? buildCompactHunks(workingLines, opts.contextLines)
        : workingLines;

      evaluatedResources.push({
        title: res.title,
        kind: isCm ? 'ConfigMap' : '',
        resourceKey,
        isConfigMap: isCm,
        ignoreKeyOrder: ignoreOrder,
        addedCount: resAdded,
        removedCount: resRemoved,
        hasError: resError,
        lines: displayLines,
        totalLines: workingLines.length
      });
    }

    let status = 'clean';
    if (hasError) status = 'error';
    else if (addedCount > 0 || removedCount > 0) status = 'changed';

    return {
      name: ms.name,
      release: ms.release,
      chart: ms.chart,
      values: ms.values,
      infra: ms.infra,
      status,
      addedCount,
      removedCount,
      excludedCount,
      quoteIgnoredCount,
      ignoreQuotes: Boolean(opts.ignoreQuotes),
      errorNotes: ms.errorNotes,
      infoNotes: ms.infoNotes,
      resources: evaluatedResources
    };
  }

  // =========================================================================
  // Env-vs-Env Snapshot Parsing & Manifest Diffing
  // =========================================================================

  /**
   * Parses a file generated by helm-env-extract.ps1 (which may contain 1, 2, or more
   * appended `## Environment Snapshot:` blocks).
   */
  function parseEnvSnapshotFile(text) {
    const lines = String(text || '').replace(/\r\n/g, '\n').replace(/\r/g, '\n').split('\n');
    const environments = [];
    let currentEnv = null;
    let currentMs = null;
    let inYaml = false;
    let yamlLines = [];

    function flushMs() {
      if (!currentEnv || !currentMs) return;
      if (inYaml) {
        currentMs.manifestText = yamlLines.join('\n');
        inYaml = false;
        yamlLines = [];
      }
      currentEnv.microservices[currentMs.name] = currentMs;
      currentMs = null;
    }

    function flushEnv() {
      flushMs();
      if (currentEnv) {
        environments.push(currentEnv);
        currentEnv = null;
      }
    }

    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];

      if (!inYaml) {
        const envHeader = line.match(/^##\s+Environment Snapshot:\s*(.+)$/i);
        if (envHeader) {
          flushEnv();
          currentEnv = {
            name: envHeader[1].trim(),
            source: 'helm',
            date: '',
            region: '',
            context: '',
            namespace: '',
            helmVersion: '',
            tag: '',
            microservices: {}
          };
          continue;
        }

        if (!currentEnv) {
          // Support simple fallback if file only has `# Environment:` or no header
          continue;
        }

        const msHeader = line.match(/^###\s+Microservice:\s*(.+)$/i);
        if (msHeader) {
          flushMs();
          currentMs = {
            name: msHeader[1].trim(),
            release: msHeader[1].trim(),
            status: 'deployed',
            revision: '',
            chart: '',
            appVersion: '',
            error: '',
            manifestText: ''
          };
          continue;
        }

        if (!currentMs) {
          if (line.startsWith('- Date:')) currentEnv.date = line.slice(7).trim();
          else if (line.startsWith('- Source:')) currentEnv.source = line.slice(9).trim();
          else if (line.startsWith('- Environment:')) currentEnv.name = line.slice(14).trim() || currentEnv.name;
          else if (line.startsWith('- Region:')) currentEnv.region = line.slice(9).trim();
          else if (line.startsWith('- Kubernetes context:')) currentEnv.context = line.slice(21).trim();
          else if (line.startsWith('- Namespace:')) currentEnv.namespace = line.slice(12).trim();
          else if (line.startsWith('- Helm:')) currentEnv.helmVersion = line.slice(7).trim();
          else if (line.startsWith('- Tag:')) currentEnv.tag = line.slice(6).trim();
          continue;
        }

        if (/^```ya?ml\s*$/i.test(line.trim())) {
          inYaml = true;
          yamlLines = [];
          continue;
        }

        const relMatch = line.match(/^- Helm release:\s*`?([^`]+)`?/i);
        if (relMatch) { currentMs.release = relMatch[1].trim(); continue; }

        const stMatch = line.match(/^- Status:\s*`?([^`]+)`?/i);
        if (stMatch) { currentMs.status = stMatch[1].trim(); continue; }

        const revMatch = line.match(/^- Revision:\s*`?([^`]+)`?/i);
        if (revMatch) { currentMs.revision = revMatch[1].trim(); continue; }

        const chartMatch = line.match(/^- Chart:\s*`?([^`]+)`?/i);
        if (chartMatch) { currentMs.chart = chartMatch[1].trim(); continue; }

        const appVerMatch = line.match(/^- AppVersion:\s*`?([^`]+)`?/i);
        if (appVerMatch) { currentMs.appVersion = appVerMatch[1].trim(); continue; }

        const errMatch = line.match(/^>\s*\*\*ERROR:\*\*\s*(.+)$/i);
        if (errMatch) {
          currentMs.error = errMatch[1].trim();
          currentMs.status = 'error';
          continue;
        }
      } else {
        if (/^```\s*$/.test(line.trim())) {
          currentMs.manifestText = yamlLines.join('\n');
          inYaml = false;
          yamlLines = [];
          continue;
        }
        yamlLines.push(line);
      }
    }

    flushEnv();
    return environments;
  }

  /**
   * Splits a multi-document Kubernetes YAML manifest into keyed resource objects.
   */
  function splitK8sManifestDocuments(yamlText) {
    if (!yamlText || !yamlText.trim()) return [];
    const rawDocs = yamlText.split(/^---\s*$/m);
    const docs = [];
    const seenKeys = Object.create(null);

    for (const raw of rawDocs) {
      const cleanedLines = raw
        .replace(/\r\n/g, '\n')
        .replace(/\r/g, '\n')
        .split('\n');

      // Trim leading/trailing blank lines
      while (cleanedLines.length && !cleanedLines[0].trim()) cleanedLines.shift();
      while (cleanedLines.length && !cleanedLines[cleanedLines.length - 1].trim()) cleanedLines.pop();
      if (!cleanedLines.length) continue;

      // Ignore `# Source: ...` comment for matching, or extract kind & metadata.name
      let kind = 'Resource';
      let name = '';
      let sourceComment = '';
      let inMetadata = false;
      let metadataIndent = -1;

      for (const l of cleanedLines) {
        if (l.startsWith('# Source:')) {
          sourceComment = l.slice(9).trim();
          continue;
        }
        const kindMatch = l.match(/^kind:\s*(.+)$/);
        if (kindMatch) {
          kind = kindMatch[1].trim().replace(/^["']|["']$/g, '');
          inMetadata = false;
          continue;
        }
        if (/^metadata:\s*$/.test(l)) {
          inMetadata = true;
          metadataIndent = 0;
          continue;
        }
        if (inMetadata) {
          const indentMatch = l.match(/^(\s+)/);
          const indent = indentMatch ? indentMatch[1].length : 0;
          if (l.trim() && indent <= metadataIndent) {
            inMetadata = false;
          } else {
            const nameMatch = l.match(/^\s+name:\s*(.+)$/);
            if (nameMatch && !name) {
              name = nameMatch[1].trim().replace(/^["']|["']$/g, '');
            }
          }
        }
      }

      const baseKey = name ? `${kind}: ${name}` : (sourceComment ? `${kind} (${sourceComment})` : kind);
      const count = (seenKeys[baseKey] || 0) + 1;
      seenKeys[baseKey] = count;
      const key = count > 1 ? `${baseKey} #${count}` : baseKey;

      docs.push({
        key,
        kind,
        name,
        lines: cleanedLines.filter((l) => !l.startsWith('# Source:'))
      });
    }

    return docs;
  }

  /**
   * Computes a line-by-line diff between two arrays of strings using Myers/LCS DP
   * with common prefix/suffix trimming for speed.
   */
  function diffLines(linesA, linesB) {
    const a = linesA || [];
    const b = linesB || [];

    let prefix = 0;
    while (prefix < a.length && prefix < b.length && a[prefix] === b[prefix]) {
      prefix++;
    }

    let suffix = 0;
    while (
      suffix < a.length - prefix &&
      suffix < b.length - prefix &&
      a[a.length - 1 - suffix] === b[b.length - 1 - suffix]
    ) {
      suffix++;
    }

    const midA = a.slice(prefix, a.length - suffix);
    const midB = b.slice(prefix, b.length - suffix);

    const out = [];
    for (let i = 0; i < prefix; i++) {
      out.push({ type: 'context', text: '  ' + a[i] });
    }

    if (midA.length === 0 && midB.length === 0) {
      // Identical
    } else if (midA.length * midB.length > 4000000) {
      // Safety fallback for extremely large diffs (>2000x2000)
      for (const l of midA) out.push({ type: 'removed', text: '- ' + l });
      for (const l of midB) out.push({ type: 'added', text: '+ ' + l });
    } else {
      const m = midA.length;
      const n = midB.length;
      const dp = Array.from({ length: m + 1 }, () => new Int32Array(n + 1));

      for (let i = m - 1; i >= 0; i--) {
        for (let j = n - 1; j >= 0; j--) {
          if (midA[i] === midB[j]) {
            dp[i][j] = dp[i + 1][j + 1] + 1;
          } else {
            dp[i][j] = dp[i + 1][j] >= dp[i][j + 1] ? dp[i + 1][j] : dp[i][j + 1];
          }
        }
      }

      let i = 0;
      let j = 0;
      while (i < m && j < n) {
        if (midA[i] === midB[j]) {
          out.push({ type: 'context', text: '  ' + midA[i] });
          i++;
          j++;
        } else if (dp[i + 1][j] >= dp[i][j + 1]) {
          out.push({ type: 'removed', text: '- ' + midA[i] });
          i++;
        } else {
          out.push({ type: 'added', text: '+ ' + midB[j] });
          j++;
        }
      }
      while (i < m) {
        out.push({ type: 'removed', text: '- ' + midA[i++] });
      }
      while (j < n) {
        out.push({ type: 'added', text: '+ ' + midB[j++] });
      }
    }

    for (let i = a.length - suffix; i < a.length; i++) {
      out.push({ type: 'context', text: '  ' + a[i] });
    }

    return out;
  }

  function shouldIgnoreQuotesForMs(opts, msName) {
    if (opts.ignoreQuotes === true) return true;
    if (typeof opts.isIgnoreQuotesForMs === 'function') return Boolean(opts.isIgnoreQuotesForMs(msName));
    if (opts.ignoreQuotesMap && opts.ignoreQuotesMap[msName]) return true;
    return false;
  }

  /**
   * Compares Env 1 and Env 2 snapshots across all microservices with exclusion filters.
   */
  function evaluateEnvComparison(env1, env2, compiledPatterns, options) {
    const opts = Object.assign({ blockAware: true, compact: true, contextLines: 3, kindFilter: 'ALL' }, options || {});
    const allNamesSet = new Set([
      ...Object.keys((env1 && env1.microservices) || {}),
      ...Object.keys((env2 && env2.microservices) || {})
    ]);
    const allNames = Array.from(allNamesSet);
    const allKinds = new Set();

    const microservices = allNames.map((msName) => {
      const m1 = env1 && env1.microservices ? env1.microservices[msName] : null;
      const m2 = env2 && env2.microservices ? env2.microservices[msName] : null;
      const msIgnoreQuotes = shouldIgnoreQuotesForMs(opts, msName);

      const errorNotes = [];
      if (m1 && m1.error) errorNotes.push(`[${env1.name}] ${m1.error}`);
      if (m2 && m2.error) errorNotes.push(`[${env2.name}] ${m2.error}`);

      const docs1 = m1 ? splitK8sManifestDocuments(m1.manifestText) : [];
      const docs2 = m2 ? splitK8sManifestDocuments(m2.manifestText) : [];

      for (const d of docs1) if (d.kind) allKinds.add(d.kind);
      for (const d of docs2) if (d.kind) allKinds.add(d.kind);

      const map1 = new Map(docs1.map((d) => [d.key, d]));
      const map2 = new Map(docs2.map((d) => [d.key, d]));
      const resourceKeys = Array.from(new Set([...map1.keys(), ...map2.keys()]));

      let addedCount = 0;
      let removedCount = 0;
      let excludedCount = 0;
      let quoteIgnoredCount = 0;
      const evaluatedResources = [];

      for (const rKey of resourceKeys) {
        const d1 = map1.get(rKey);
        const d2 = map2.get(rKey);
        const docKind = (d1 && d1.kind) || (d2 && d2.kind) || 'Resource';

        if (opts.kindFilter && opts.kindFilter !== 'ALL' && docKind !== opts.kindFilter) {
          continue;
        }

        const isCm = isConfigMapResource(docKind, rKey);
        const resourceKey = `${msName}::${docKind}::${rKey}`;
        const ignoreOrder = shouldIgnoreKeyOrder(opts, resourceKey);

        const raw1 = d1 ? (ignoreOrder ? canonicalizeYamlLines(d1.lines) : d1.lines) : [];
        const raw2 = d2 ? (ignoreOrder ? canonicalizeYamlLines(d2.lines) : d2.lines) : [];

        const filt1 = d1
          ? filterLinesWithExclusions(raw1, compiledPatterns, { blockAware: opts.blockAware, isDiffFormat: false })
          : { lines: [], excludedCount: 0 };
        const filt2 = d2
          ? filterLinesWithExclusions(raw2, compiledPatterns, { blockAware: opts.blockAware, isDiffFormat: false })
          : { lines: [], excludedCount: 0 };

        excludedCount += filt1.excludedCount + filt2.excludedCount;

        let diffed = diffLines(filt1.lines, filt2.lines);
        if (msIgnoreQuotes) {
          const qRes = suppressQuoteOnlyDiffs(diffed);
          diffed = qRes.lines;
          quoteIgnoredCount += qRes.suppressedCount;
        }

        let resAdded = 0;
        let resRemoved = 0;
        for (const l of diffed) {
          if (l.type === 'added') { resAdded++; addedCount++; }
          else if (l.type === 'removed') { resRemoved++; removedCount++; }
        }

        let titleSuffix = 'has changed';
        if (!d1 && d2) titleSuffix = `only in ${env2.name}`;
        else if (d1 && !d2) titleSuffix = `only in ${env1.name}`;
        else if (resAdded === 0 && resRemoved === 0) titleSuffix = 'identical';

        const displayLines = opts.compact
          ? buildCompactHunks(diffed, opts.contextLines)
          : diffed;

        evaluatedResources.push({
          title: `${rKey} (${titleSuffix})`,
          kind: docKind,
          resourceKey,
          isConfigMap: isCm,
          ignoreKeyOrder: ignoreOrder,
          addedCount: resAdded,
          removedCount: resRemoved,
          hasError: false,
          lines: displayLines,
          totalLines: diffed.length
        });
      }

      let status = 'clean';
      if (errorNotes.length > 0) status = 'error';
      else if (m1 && m1.status === 'not-deployed' && (!m2 || m2.status === 'not-deployed')) status = 'skipped';
      else if (!m1 && m2 && (!opts.kindFilter || opts.kindFilter === 'ALL')) status = 'only-env2';
      else if (m1 && !m2 && (!opts.kindFilter || opts.kindFilter === 'ALL')) status = 'only-env1';
      else if (addedCount > 0 || removedCount > 0) status = 'changed';

      return {
        name: msName,
        release: (m1 && m1.release) || (m2 && m2.release) || msName,
        env1Meta: m1 ? { status: m1.status, revision: m1.revision, chart: m1.chart, appVersion: m1.appVersion } : null,
        env2Meta: m2 ? { status: m2.status, revision: m2.revision, chart: m2.chart, appVersion: m2.appVersion } : null,
        status,
        addedCount,
        removedCount,
        excludedCount,
        quoteIgnoredCount,
        ignoreQuotes: msIgnoreQuotes,
        errorNotes,
        infoNotes: [],
        resources: evaluatedResources
      };
    });

    return {
      mode: 'env-vs-env',
      env1,
      env2,
      kinds: Array.from(allKinds).sort(),
      microservices
    };
  }

  // =========================================================================
  // Helm Repo vs kubectl diff Report Parsing & Evaluation
  // =========================================================================

  function classifyKubectlDiffLine(rawLine) {
    const text = String(rawLine || '').replace(/\r$/, '');
    if (/^diff\s+-u\b/.test(text) || /^---\s+/.test(text) || /^\+\+\+\s+/.test(text)) {
      return { type: 'diff-meta', text };
    }
    if (/^@@\s.*\s@@/.test(text)) {
      return { type: 'hunk', text };
    }
    if (/^\+(?!\+\+)/.test(text)) {
      return { type: 'added', text };
    }
    if (/^-(?!--)/.test(text)) {
      return { type: 'removed', text };
    }
    if (/^(?:Error|ERROR|WARN|WARNING):/.test(text)) {
      return { type: 'error', text };
    }
    return { type: 'context', text };
  }

  function flipDiffDirection(lines) {
    return lines.map((line) => {
      if (line.type === 'added') {
        return { type: 'removed', text: '-' + line.text.slice(1) };
      }
      if (line.type === 'removed') {
        return { type: 'added', text: '+' + line.text.slice(1) };
      }
      return line;
    });
  }

  /**
   * Parses a report generated by helm-kubectl-diff.ps1.
   */
  function parseKubectlDiffReport(markdownText) {
    const lines = String(markdownText || '').replace(/\r\n/g, '\n').replace(/\r/g, '\n').split('\n');
    const meta = {
      title: 'Kubectl Drift Report',
      date: '',
      environment: '',
      context: '',
      namespace: '',
      helmVersion: '',
      tag: '',
      notes: []
    };

    const microservices = [];
    const allKinds = new Set();
    let currentMs = null;
    let currentRes = null;
    let inHeader = true;
    let activeCodeBlock = null; // 'diff' | 'liveYaml' | 'repoYaml' | 'errorText'
    let pendingYamlTarget = null; // 'liveYaml' | 'repoYaml'
    let codeLines = [];

    function flushResource() {
      if (!currentMs || !currentRes) return;
      currentMs.resources.push(currentRes);
      if (currentRes.kind) allKinds.add(currentRes.kind);
      currentRes = null;
      pendingYamlTarget = null;
    }

    function flushMs() {
      flushResource();
      if (!currentMs) return;
      microservices.push(currentMs);
      currentMs = null;
    }

    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];

      if (activeCodeBlock) {
        if (/^```\s*$/.test(line.trim())) {
          const joined = codeLines.join('\n');
          if (activeCodeBlock === 'diff' && currentRes) {
            currentRes.diffLines = codeLines.slice();
          } else if (activeCodeBlock === 'liveYaml' && currentRes) {
            currentRes.liveYaml = joined;
          } else if (activeCodeBlock === 'repoYaml' && currentRes) {
            currentRes.repoYaml = joined;
          } else if (activeCodeBlock === 'errorText' && currentMs) {
            currentMs.errorNotes.push(joined);
          }
          activeCodeBlock = null;
          codeLines = [];
          continue;
        }
        codeLines.push(line);
        continue;
      }

      const msHeading = line.match(/^##\s+(.+)$/);
      if (msHeading) {
        inHeader = false;
        flushMs();
        currentMs = {
          name: msHeading[1].trim(),
          release: msHeading[1].trim(),
          chart: '',
          values: '',
          infra: '',
          status: 'clean',
          errorNotes: [],
          infoNotes: [],
          resources: []
        };
        continue;
      }

      if (!inHeader) {
        const skipMatch = line.match(/^(?:Chart not found for|Microservice values not found:.*?- skipping|Infrastructure values not found:.*?- skipping)\s*(.*)$/i);
        if (skipMatch) {
          let skippedName = '';
          const chartSkip = line.match(/^Chart not found for\s+([^\s]+)\s*-\s*skipping/i);
          const generalSkip = line.match(/-\s*skipping\s+([^\s]+)\s*$/i);
          if (chartSkip) skippedName = chartSkip[1];
          else if (generalSkip) skippedName = generalSkip[1];

          if (skippedName) {
            flushMs();
            microservices.push({
              name: skippedName,
              release: skippedName,
              chart: '',
              values: '',
              infra: '',
              status: 'skipped',
              errorNotes: [],
              infoNotes: [line.trim()],
              resources: []
            });
            continue;
          }
        }
      }

      if (inHeader) {
        if (line.startsWith('# ')) meta.title = line.slice(2).trim();
        else if (line.startsWith('- Date:')) meta.date = line.slice(7).trim();
        else if (line.startsWith('- Environment:')) meta.environment = line.slice(14).trim();
        else if (line.startsWith('- Kubernetes context:')) meta.context = line.slice(21).trim();
        else if (line.startsWith('- Namespace:')) meta.namespace = line.slice(12).trim();
        else if (line.startsWith('- Helm:')) meta.helmVersion = line.slice(7).trim();
        else if (line.startsWith('- Tag:')) meta.tag = line.slice(6).trim();
        else if (line.startsWith('> ')) meta.notes.push(line.slice(2).trim());
        continue;
      }

      if (!currentMs) continue;

      const resHeading = line.match(/^###\s+Resource:\s*(.+)$/);
      if (resHeading) {
        flushResource();
        const parts = resHeading[1].split('/').map((s) => s.trim());
        currentRes = {
          title: resHeading[1].trim(),
          kind: parts[0] || 'Resource',
          name: parts.slice(1).join('/') || '',
          status: 'unchanged',
          diffLines: [],
          liveYaml: '',
          repoYaml: '',
          errorNotes: [],
          infoNotes: []
        };
        continue;
      }

      if (!currentRes) {
        const relMatch = line.match(/^- Helm release:\s*`?([^`]+)`?/i);
        if (relMatch) { currentMs.release = relMatch[1].trim(); continue; }
        const chartMatch = line.match(/^- Chart:\s*`?([^`]+)`?/i);
        if (chartMatch) { currentMs.chart = chartMatch[1].trim(); continue; }
        const valuesMatch = line.match(/^- Values:\s*`?([^`]+)`?/i);
        if (valuesMatch) { currentMs.values = valuesMatch[1].trim(); continue; }
        const infraMatch = line.match(/^- Infra:\s*`?([^`]+)`?/i);
        if (infraMatch) { currentMs.infra = infraMatch[1].trim(); continue; }
        const errNoteMatch = line.match(/^>\s*\*\*ERROR:\*\*\s*(.+)$/i);
        if (errNoteMatch) {
          currentMs.errorNotes.push(errNoteMatch[1].trim());
          continue;
        }
        if (/^```text\s*$/i.test(line.trim())) {
          activeCodeBlock = 'errorText';
          codeLines = [];
          continue;
        }
        continue;
      }

      const kindMatch = line.match(/^- Kind:\s*`?([^`]+)`?/i);
      if (kindMatch) { currentRes.kind = kindMatch[1].trim(); continue; }

      const nameMatch = line.match(/^- Name:\s*`?([^`]+)`?/i);
      if (nameMatch) { currentRes.name = nameMatch[1].trim(); continue; }

      const stMatch = line.match(/^- Status:\s*`?([^`]+)`?/i);
      if (stMatch) { currentRes.status = stMatch[1].trim(); continue; }

      if (/^####\s+Live Cluster YAML/i.test(line.trim())) {
        pendingYamlTarget = 'liveYaml';
        continue;
      }
      if (/^####\s+Helm Repo YAML/i.test(line.trim())) {
        pendingYamlTarget = 'repoYaml';
        continue;
      }

      const resErrMatch = line.match(/^>\s*\*\*ERROR:\*\*\s*(.+)$/i);
      if (resErrMatch) {
        currentRes.errorNotes.push(resErrMatch[1].trim());
        continue;
      }
      if (line.startsWith('> ')) {
        currentRes.infoNotes.push(line.slice(2).trim());
        continue;
      }

      if (/^```diff\s*$/i.test(line.trim())) {
        activeCodeBlock = 'diff';
        codeLines = [];
        continue;
      }
      if (/^```ya?ml\s*$/i.test(line.trim())) {
        activeCodeBlock = pendingYamlTarget || 'repoYaml';
        codeLines = [];
        continue;
      }
    }

    flushMs();

    return {
      mode: 'kubectl-diff',
      meta,
      kinds: Array.from(allKinds).sort(),
      microservices
    };
  }

  /**
   * Evaluates a single MS from a Kubectl Drift Report with exclusions, compact mode,
   * resource kind filtering, and diff direction ('repo-to-cluster' or 'cluster-to-repo').
   */
  function evaluateKubectlMs(ms, compiledPatterns, options) {
    const opts = Object.assign({
      blockAware: true,
      compact: true,
      contextLines: 3,
      direction: 'repo-to-cluster',
      kindFilter: 'ALL',
      ignoreQuotes: false
    }, options || {});

    if (ms.status === 'skipped') {
      return {
        name: ms.name,
        release: ms.release,
        chart: ms.chart,
        status: 'skipped',
        addedCount: 0,
        removedCount: 0,
        excludedCount: 0,
        quoteIgnoredCount: 0,
        ignoreQuotes: Boolean(opts.ignoreQuotes),
        errorNotes: ms.errorNotes || [],
        infoNotes: ms.infoNotes || [],
        resources: []
      };
    }

    let addedCount = 0;
    let removedCount = 0;
    let excludedCount = 0;
    let quoteIgnoredCount = 0;
    let hasError = (ms.errorNotes && ms.errorNotes.length > 0);
    const evaluatedResources = [];
    const clusterToRepo = opts.direction === 'cluster-to-repo';

    for (const res of (ms.resources || [])) {
      if (opts.kindFilter && opts.kindFilter !== 'ALL' && res.kind !== opts.kindFilter) {
        continue;
      }

      let rawLines = [];
      let resAdded = 0;
      let resRemoved = 0;
      let resError = (res.errorNotes && res.errorNotes.length > 0);
      if (resError) hasError = true;

      const isCm = isConfigMapResource(res.kind, res.title);
      const resourceKey = `${ms.name}::${res.kind}::${res.name || res.title}`;
      const ignoreOrder = shouldIgnoreKeyOrder(opts, resourceKey);

      if (res.status === 'changed') {
        const classified = res.diffLines
          .map(classifyKubectlDiffLine)
          .filter((l) => l.type !== 'diff-meta');

        const filtered = filterLinesWithExclusions(classified, compiledPatterns, {
          blockAware: opts.blockAware,
          isDiffFormat: true
        });
        excludedCount += filtered.excludedCount;

        rawLines = clusterToRepo ? flipDiffDirection(filtered.lines) : filtered.lines;
        if (ignoreOrder) {
          rawLines = suppressReorderedDiffEntries(rawLines, { ignoreQuotes: opts.ignoreQuotes }).lines;
        }
      } else if (res.status === 'fallback-diff') {
        let liveRaw = (res.liveYaml || '').split('\n').filter((l) => l !== '');
        let repoRaw = (res.repoYaml || '').split('\n').filter((l) => l !== '');

        if (ignoreOrder) {
          liveRaw = canonicalizeYamlLines(liveRaw);
          repoRaw = canonicalizeYamlLines(repoRaw);
        }

        const filtLive = filterLinesWithExclusions(liveRaw, compiledPatterns, {
          blockAware: opts.blockAware,
          isDiffFormat: false
        });
        const filtRepo = filterLinesWithExclusions(repoRaw, compiledPatterns, {
          blockAware: opts.blockAware,
          isDiffFormat: false
        });
        excludedCount += filtLive.excludedCount + filtRepo.excludedCount;

        rawLines = clusterToRepo
          ? diffLines(filtRepo.lines, filtLive.lines)
          : diffLines(filtLive.lines, filtRepo.lines);
      } else if (res.status === 'repo-only') {
        const repoRaw = (res.repoYaml || '').split('\n').filter((l) => l !== '');
        const filtRepo = filterLinesWithExclusions(repoRaw, compiledPatterns, {
          blockAware: opts.blockAware,
          isDiffFormat: false
        });
        excludedCount += filtRepo.excludedCount;
        rawLines = filtRepo.lines.map((line) => ({
          type: clusterToRepo ? 'removed' : 'added',
          text: (clusterToRepo ? '- ' : '+ ') + line
        }));
      } else if (res.status === 'cluster-only') {
        const liveRaw = (res.liveYaml || '').split('\n').filter((l) => l !== '');
        const filtLive = filterLinesWithExclusions(liveRaw, compiledPatterns, {
          blockAware: opts.blockAware,
          isDiffFormat: false
        });
        excludedCount += filtLive.excludedCount;
        rawLines = filtLive.lines.map((line) => ({
          type: clusterToRepo ? 'added' : 'removed',
          text: (clusterToRepo ? '+ ' : '- ') + line
        }));
      } else if (res.status === 'error') {
        resError = true;
        hasError = true;
        rawLines = (res.errorNotes || []).map((e) => ({ type: 'error', text: e }));
      }

      if (opts.ignoreQuotes && (res.status === 'changed' || res.status === 'fallback-diff')) {
        const qRes = suppressQuoteOnlyDiffs(rawLines);
        rawLines = qRes.lines;
        quoteIgnoredCount += qRes.suppressedCount;
      }

      for (const l of rawLines) {
        if (l.type === 'added') { resAdded++; addedCount++; }
        else if (l.type === 'removed') { resRemoved++; removedCount++; }
        else if (l.type === 'error') { resError = true; hasError = true; }
      }

      let displayLines = rawLines;
      if (opts.compact && (res.status === 'changed' || res.status === 'fallback-diff')) {
        displayLines = buildCompactHunks(rawLines, opts.contextLines);
      }

      const statusTag = res.status === 'unchanged'
        ? 'unchanged in cluster'
        : res.status === 'repo-only'
          ? 'only in Helm Repo'
          : res.status === 'cluster-only'
            ? 'only in Live Cluster'
            : res.status === 'fallback-diff'
              ? 'live kubectl get fallback'
              : res.status === 'error'
                ? 'error'
                : (resAdded === 0 && resRemoved === 0 ? '0 diff after exclusions' : 'has drift');

      evaluatedResources.push({
        title: `${res.kind} / ${res.name} (${statusTag})`,
        kind: res.kind,
        resourceKey,
        isConfigMap: isCm,
        ignoreKeyOrder: ignoreOrder,
        resourceStatus: res.status,
        addedCount: resAdded,
        removedCount: resRemoved,
        hasError: resError,
        infoNotes: res.infoNotes || [],
        errorNotes: res.errorNotes || [],
        lines: displayLines,
        totalLines: rawLines.length
      });
    }

    let status = 'clean';
    if (hasError) status = 'error';
    else if (addedCount > 0 || removedCount > 0) status = 'changed';

    return {
      name: ms.name,
      release: ms.release,
      chart: ms.chart,
      status,
      addedCount,
      removedCount,
      excludedCount,
      quoteIgnoredCount,
      ignoreQuotes: Boolean(opts.ignoreQuotes),
      errorNotes: ms.errorNotes || [],
      infoNotes: ms.infoNotes || [],
      resources: evaluatedResources
    };
  }

  function stripDiffColumn(text) {
    if (!text) return '';
    if (text[0] === '+' || text[0] === '-' || text[0] === ' ') {
      return text.slice(1);
    }
    return text;
  }

  /**
   * Pairs consecutive removed/added diff lines into aligned side-by-side rows.
   */
  function buildSideBySideRows(lines) {
    const rows = [];
    const list = Array.isArray(lines) ? lines : [];
    let i = 0;

    while (i < list.length) {
      const item = list[i];

      if (item.type === 'separator' || item.type === 'hunk' || item.type === 'error') {
        rows.push({
          kind: 'span',
          type: item.type,
          text: item.text
        });
        i++;
        continue;
      }

      if (item.type === 'context') {
        const cleanText = stripDiffColumn(item.text);
        rows.push({
          kind: 'pair',
          left: { type: 'context', marker: ' ', text: cleanText },
          right: { type: 'context', marker: ' ', text: cleanText }
        });
        i++;
        continue;
      }

      // Collect contiguous removed followed by contiguous added lines
      const removedRun = [];
      const addedRun = [];
      while (i < list.length && list[i].type === 'removed') {
        removedRun.push(stripDiffColumn(list[i].text));
        i++;
      }
      while (i < list.length && list[i].type === 'added') {
        addedRun.push(stripDiffColumn(list[i].text));
        i++;
      }

      const maxLen = Math.max(removedRun.length, addedRun.length);
      for (let k = 0; k < maxLen; k++) {
        const hasLeft = k < removedRun.length;
        const hasRight = k < addedRun.length;
        rows.push({
          kind: 'pair',
          left: hasLeft
            ? { type: 'removed', marker: '-', text: removedRun[k] }
            : { type: 'empty', marker: '', text: '' },
          right: hasRight
            ? { type: 'added', marker: '+', text: addedRun[k] }
            : { type: 'empty', marker: '', text: '' }
        });
      }
    }

    return rows;
  }

  return {
    decodeHtmlEntities,
    stripLegacySpanTags,
    classifyDiffLine,
    compileExclusionPatterns,
    filterLinesWithExclusions,
    normalizeYamlLineForQuoteCompare,
    suppressQuoteOnlyDiffs,
    suppressReorderedDiffEntries,
    canonicalizeYamlLines,
    canonicalizeConfigMapLines,
    buildCompactHunks,
    buildSideBySideRows,
    parseHelmDiffReport,
    evaluateClusterMs,
    parseEnvSnapshotFile,
    splitK8sManifestDocuments,
    diffLines,
    evaluateEnvComparison,
    parseKubectlDiffReport,
    evaluateKubectlMs
  };
}));
