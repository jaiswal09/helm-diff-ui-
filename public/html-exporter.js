(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory(require('./diff-engine.js'));
  } else {
    root.HelmHtmlExporter = factory(root.HelmDiffEngine);
  }
}(typeof self !== 'undefined' ? self : this, function (Engine) {
  'use strict';

  function escapeHtml(str) {
    return String(str == null ? '' : str)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function statusBadgeLabel(status) {
    switch (status) {
      case 'changed': return 'CHANGED';
      case 'clean': return 'NO DIFF';
      case 'error': return 'ERROR';
      case 'skipped': return 'SKIPPED';
      case 'only-env1': return 'ONLY IN ENV 1';
      case 'only-env2': return 'ONLY IN ENV 2';
      default: return String(status || '').toUpperCase();
    }
  }

  function getSideLabels(options) {
    const mode = options && options.mode;
    const env1 = options && options.env1;
    const env2 = options && options.env2;
    const direction = options && options.direction;

    if (mode === 'env-vs-env' || mode === 'kubectl-env-vs-env') {
      return {
        left: `Env 1 (-): ${(env1 && env1.name) || 'Env 1'}`,
        right: `Env 2 (+): ${(env2 && env2.name) || 'Env 2'}`
      };
    }
    if (mode === 'kubectl-diff') {
      return direction === 'cluster-to-repo'
        ? { left: 'Helm Repo (-)', right: 'Live Cluster (+ Manual Edits)' }
        : { left: 'Live Cluster (-)', right: 'Helm Repo (+)' };
    }
    return { left: 'Live Cluster (- Removed)', right: 'Helm Chart (+ Added)' };
  }

  function renderUnifiedDiffBody(lines, emptyMsg) {
    if (!lines || lines.length === 0) {
      return `<div class="resource-empty">${escapeHtml(emptyMsg)}</div>`;
    }
    return lines.map((line) => {
      if (line.type === 'separator') {
        return `<div class="diff-line line-sep"><span class="ln">...</span><span class="code">${escapeHtml(line.text)}</span></div>`;
      }
      if (line.type === 'hunk') {
        return `<div class="diff-line line-hunk"><span class="ln">@</span><span class="code">${escapeHtml(line.text)}</span></div>`;
      }
      const cls = line.type === 'added'
        ? 'line-added'
        : line.type === 'removed'
          ? 'line-removed'
          : line.type === 'error'
            ? 'line-error'
            : 'line-context';
      const marker = line.type === 'added' ? '+' : line.type === 'removed' ? '-' : line.type === 'error' ? '!' : ' ';
      return `<div class="diff-line ${cls}"><span class="ln">${marker}</span><span class="code">${escapeHtml(line.text)}</span></div>`;
    }).join('');
  }

  function renderSideBySideDiffBody(lines, sideLabels, emptyMsg) {
    if (!lines || lines.length === 0) {
      return `<div class="resource-empty">${escapeHtml(emptyMsg)}</div>`;
    }
    const rows = Engine.buildSideBySideRows(lines);
    const bodyRows = rows.map((row) => {
      if (row.kind === 'span') {
        const cls = row.type === 'hunk'
          ? 'line-hunk'
          : row.type === 'error'
            ? 'line-error'
            : 'line-sep';
        return `<tr><td colspan="4" class="sbs-span-cell ${cls}">${escapeHtml(row.text)}</td></tr>`;
      }
      const leftCls = row.left.type === 'removed'
        ? 'sbs-cell-removed'
        : row.left.type === 'empty'
          ? 'sbs-cell-empty'
          : 'sbs-cell-context';
      const rightCls = row.right.type === 'added'
        ? 'sbs-cell-added'
        : row.right.type === 'empty'
          ? 'sbs-cell-empty'
          : 'sbs-cell-context';

      return `<tr>
        <td class="sbs-gutter ${leftCls}">${escapeHtml(row.left.marker)}</td>
        <td class="sbs-code sbs-left-cell ${leftCls}">${escapeHtml(row.left.text)}</td>
        <td class="sbs-gutter ${rightCls}">${escapeHtml(row.right.marker)}</td>
        <td class="sbs-code ${rightCls}">${escapeHtml(row.right.text)}</td>
      </tr>`;
    }).join('');

    return `<table class="sbs-table">
      <colgroup>
        <col style="width:24px" />
        <col class="sbs-col-left-width" />
        <col style="width:24px" />
        <col class="sbs-col-right-width" />
      </colgroup>
      <thead>
        <tr>
          <th colspan="2" class="sbs-col-left">${escapeHtml(sideLabels.left)}<span class="sbs-resizer" title="Drag to resize columns (double-click to reset 50/50)"></span></th>
          <th colspan="2">${escapeHtml(sideLabels.right)}</th>
        </tr>
      </thead>
      <tbody>${bodyRows}</tbody>
    </table>`;
  }

  function renderResourceCardHtml(res, options) {
    const opts = options || {};
    const viewLayout = opts.viewLayout === 'side-by-side' ? 'side-by-side' : 'unified';
    const sideLabels = opts.sideLabels || getSideLabels(opts);
    const emptyMsg = res.resourceStatus === 'unchanged'
      ? 'Unchanged in live cluster.'
      : `No remaining changes in this resource (${res.totalLines || 0} unchanged/excluded lines hidden).`;

    const resNotes = (res.infoNotes || []).map((n) => `<div class="alert-info" style="margin:8px;">${escapeHtml(n)}</div>`).join('')
      + (res.errorNotes || []).map((e) => `<div class="alert-error" style="margin:8px;">${escapeHtml(e)}</div>`).join('');

    const bodyHtml = viewLayout === 'side-by-side'
      ? renderSideBySideDiffBody(res.lines, sideLabels, emptyMsg)
      : renderUnifiedDiffBody(res.lines, emptyMsg);

    const cmOrderBtn = opts.showInteractiveControls && res.isConfigMap
      ? `<button type="button" class="ms-quote-btn ${res.ignoreKeyOrder ? 'active' : ''}" data-cm-order-key="${escapeHtml(res.resourceKey)}" title="Ignore key/section position differences inside this ConfigMap">${res.ignoreKeyOrder ? 'Key Order Ignored' : 'Ignore Key Order'}</button>`
      : (res.isConfigMap && res.ignoreKeyOrder ? '<span class="excluded-note">Key Order Ignored</span>' : '');

    const resHasDiff = res.addedCount > 0 || res.removedCount > 0 || res.hasError;
    const resIsOpen = resHasDiff || opts.openIfClean;

    return `
      <details class="resource-card" ${resIsOpen ? 'open' : ''}>
        <summary class="resource-header">
          <span class="resource-title">${escapeHtml(res.title)}</span>
          <span class="resource-stats" style="display:inline-flex;align-items:center;gap:8px;">
            ${cmOrderBtn}
            ${res.addedCount > 0 ? `<span class="stat-add">+${res.addedCount}</span>` : ''}
            ${res.removedCount > 0 ? `<span class="stat-del">-${res.removedCount}</span>` : ''}
            ${res.addedCount === 0 && res.removedCount === 0 && !res.hasError ? `<span class="stat-clean">0 diff</span>` : ''}
          </span>
        </summary>
        ${resNotes}
        <div class="diff-body">${bodyHtml}</div>
      </details>`;
  }

  /**
   * Builds a complete, standalone, interactive HTML report file for sharing.
   */
  function generateStandaloneHtmlReport(options) {
    const {
      mode,
      title,
      tag,
      selectedMs,
      exclusions,
      meta,
      env1,
      env2,
      direction,
      kindFilter,
      viewLayout,
      sbsLeftPct,
      items
    } = options;

    const clampedPct = Math.min(80, Math.max(20, Number(sbsLeftPct) || 50));

    const sideLabels = getSideLabels({ mode, env1, env2, direction });

    const modeLabel = mode === 'kubectl-env-vs-env'
      ? 'kubectl Env vs kubectl Env'
      : mode === 'env-vs-env'
        ? 'Helm Env vs Helm Env'
        : mode === 'kubectl-diff'
          ? 'Helm Repo vs kubectl diff'
          : 'Helm vs Cluster';

    const totalAdded = items.reduce((sum, m) => sum + (m.addedCount || 0), 0);
    const totalRemoved = items.reduce((sum, m) => sum + (m.removedCount || 0), 0);
    const changedCount = items.filter((m) => m.status === 'changed' || m.status === 'only-env1' || m.status === 'only-env2').length;
    const errorCount = items.filter((m) => m.status === 'error').length;
    const cleanCount = items.filter((m) => m.status === 'clean').length;
    const skippedCount = items.filter((m) => m.status === 'skipped').length;
    const generatedAt = new Date().toISOString().replace('T', ' ').slice(0, 19) + ' UTC';

    const isEnvMode = mode === 'env-vs-env' || mode === 'kubectl-env-vs-env';
    const subtitleHtml = isEnvMode
      ? `<span><strong>Env 1:</strong> ${escapeHtml(env1 && env1.name || 'Env 1')} ${env1 && env1.region ? '(' + escapeHtml(env1.region) + ')' : ''}</span>
         <span><strong>Env 2:</strong> ${escapeHtml(env2 && env2.name || 'Env 2')} ${env2 && env2.region ? '(' + escapeHtml(env2.region) + ')' : ''}</span>
         ${env1 && env1.namespace ? `<span><strong>Namespace:</strong> ${escapeHtml(env1.namespace)}</span>` : ''}
         ${mode === 'kubectl-env-vs-env' || (env1 && env1.source === 'kubectl') || (env2 && env2.source === 'kubectl') ? '<span><strong>Source:</strong> Live kubectl</span>' : '<span><strong>Source:</strong> Helm Manifests</span>'}
         ${kindFilter && kindFilter !== 'ALL' ? `<span><strong>Kind Filter:</strong> ${escapeHtml(kindFilter)}</span>` : ''}`
      : `${meta && meta.environment ? `<span><strong>Environment:</strong> ${escapeHtml(meta.environment)}</span>` : ''}
         ${meta && meta.context ? `<span><strong>Context:</strong> ${escapeHtml(meta.context)}</span>` : ''}
         ${meta && meta.namespace ? `<span><strong>Namespace:</strong> ${escapeHtml(meta.namespace)}</span>` : ''}
         ${meta && meta.date ? `<span><strong>Report Date:</strong> ${escapeHtml(meta.date)}</span>` : ''}
         ${mode === 'kubectl-diff' ? `<span><strong>Direction:</strong> ${direction === 'cluster-to-repo' ? 'Cluster &rarr; Repo (+ manual cluster edits)' : 'Repo &rarr; Cluster (kubectl diff)'}</span>` : ''}
         ${mode === 'kubectl-diff' && kindFilter && kindFilter !== 'ALL' ? `<span><strong>Kind Filter:</strong> ${escapeHtml(kindFilter)}</span>` : ''}`;

    const exclusionBadges = (exclusions && exclusions.length > 0)
      ? exclusions.map((p) => `<span class="chip">${escapeHtml(p)}</span>`).join('')
      : '<span class="muted">None</span>';

    const msCardsHtml = items.map((ms, msIndex) => {
      const hasContent = ms.resources && ms.resources.length > 0;
      const metaLine = isEnvMode
        ? [
            ms.release ? `Release: <code>${escapeHtml(ms.release)}</code>` : '',
            ms.env1Meta ? `${escapeHtml(env1.name)}: rev ${escapeHtml(ms.env1Meta.revision || '-')} (${escapeHtml(ms.env1Meta.chart || '-')})` : `${escapeHtml(env1 && env1.name || 'Env 1')}: not found`,
            ms.env2Meta ? `${escapeHtml(env2.name)}: rev ${escapeHtml(ms.env2Meta.revision || '-')} (${escapeHtml(ms.env2Meta.chart || '-')})` : `${escapeHtml(env2 && env2.name || 'Env 2')}: not found`
          ].filter(Boolean).join(' &bull; ')
        : [
            ms.release ? `Release: <code>${escapeHtml(ms.release)}</code>` : '',
            ms.chart ? `Chart: <code>${escapeHtml(ms.chart)}</code>` : ''
          ].filter(Boolean).join(' &bull; ');

      const errorHtml = (ms.errorNotes || []).map((e) => `<div class="alert-error">${escapeHtml(e)}</div>`).join('');
      const infoHtml = (ms.infoNotes || []).map((n) => `<div class="alert-info">${escapeHtml(n)}</div>`).join('');

      const resourcesHtml = hasContent
        ? ms.resources.map((res) => renderResourceCardHtml(res, { viewLayout, sideLabels })).join('')
        : (ms.status === 'clean' ? '<div class="resource-empty">No differences detected.</div>' : '');

      const isOpen = ms.status === 'changed' || ms.status === 'error' || ms.status === 'only-env1' || ms.status === 'only-env2' || items.length === 1;

      return `
        <details class="ms-card status-${escapeHtml(ms.status)}" data-ms="${escapeHtml(ms.name.toLowerCase())}" data-status="${escapeHtml(ms.status)}" ${isOpen ? 'open' : ''}>
          <summary class="ms-summary">
            <div class="ms-title-wrap">
              <span class="badge badge-${escapeHtml(ms.status)}">${statusBadgeLabel(ms.status)}</span>
              <span class="ms-name">${escapeHtml(ms.name)}</span>
              ${ms.excludedCount > 0 ? `<span class="excluded-note">${ms.excludedCount} line(s) excluded</span>` : ''}
              ${ms.quoteIgnoredCount > 0 ? `<span class="excluded-note">${ms.quoteIgnoredCount} quote-diff(s) ignored</span>` : ''}
            </div>
            <div class="ms-counts">
              ${ms.addedCount > 0 ? `<span class="stat-add">+${ms.addedCount}</span>` : ''}
              ${ms.removedCount > 0 ? `<span class="stat-del">-${ms.removedCount}</span>` : ''}
            </div>
          </summary>
          <div class="ms-body">
            ${metaLine ? `<div class="ms-meta">${metaLine}</div>` : ''}
            ${errorHtml}
            ${infoHtml}
            ${resourcesHtml}
          </div>
        </details>`;
    }).join('\n');

    return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>${escapeHtml(title || 'Helm Diff Report')}${tag ? ' [' + escapeHtml(tag) + ']' : ''}</title>
  <style>
    :root {
      --sbs-left-pct: ${clampedPct}%;
      --bg: #0d1117;
      --surface: #161b22;
      --surface-2: #1c222b;
      --border: #30363d;
      --text: #e6edf3;
      --muted: #8b949e;
      --accent: #58a6ff;
      --add-bg: rgba(46, 160, 67, 0.16);
      --add-text: #7ee787;
      --del-bg: rgba(248, 81, 73, 0.16);
      --del-text: #ff7b72;
      --err-bg: rgba(210, 153, 34, 0.14);
      --err-text: #f2cc60;
      --mono: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, "Liberation Mono", "Courier New", monospace;
      --sans: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Helvetica, Arial, sans-serif;
    }
    body.light {
      --bg: #f6f8fa;
      --surface: #ffffff;
      --surface-2: #f0f3f6;
      --border: #d0d7de;
      --text: #1f2328;
      --muted: #656d76;
      --accent: #0969da;
      --add-bg: #dafbe1;
      --add-text: #116329;
      --del-bg: #ffebe9;
      --del-text: #cf222e;
      --err-bg: #fff8c5;
      --err-text: #9a6700;
    }
    * { box-sizing: border-box; }
    body {
      margin: 0;
      padding: 24px;
      background: var(--bg);
      color: var(--text);
      font-family: var(--sans);
      line-height: 1.5;
    }
    .container { max-width: 1360px; margin: 0 auto; }
    .header {
      background: var(--surface);
      border: 1px solid var(--border);
      border-radius: 12px;
      padding: 20px 24px;
      margin-bottom: 16px;
    }
    .header-top {
      display: flex;
      justify-content: space-between;
      align-items: flex-start;
      gap: 16px;
      flex-wrap: wrap;
    }
    h1 { margin: 0 0 8px 0; font-size: 22px; display: flex; align-items: center; gap: 10px; flex-wrap: wrap; }
    .mode-pill {
      font-size: 12px;
      padding: 3px 10px;
      border-radius: 999px;
      background: rgba(88, 166, 255, 0.15);
      color: var(--accent);
      border: 1px solid rgba(88, 166, 255, 0.35);
      font-weight: 600;
    }
    .tag-pill {
      font-size: 12px;
      padding: 3px 10px;
      border-radius: 999px;
      background: rgba(163, 113, 247, 0.18);
      color: #d2a8ff;
      border: 1px solid rgba(163, 113, 247, 0.4);
      font-weight: 600;
    }
    body.light .tag-pill { color: #8250df; }
    .meta-row { display: flex; flex-wrap: wrap; gap: 16px; color: var(--muted); font-size: 13px; margin-top: 6px; }
    .meta-row strong { color: var(--text); }
    .exclusions-row { margin-top: 12px; display: flex; flex-wrap: wrap; gap: 6px; align-items: center; font-size: 13px; }
    .chip {
      background: var(--surface-2);
      border: 1px solid var(--border);
      padding: 2px 8px;
      border-radius: 6px;
      font-family: var(--mono);
      font-size: 12px;
    }
    .kpi-grid {
      display: grid;
      grid-template-columns: repeat(auto-fit, minmax(150px, 1fr));
      gap: 12px;
      margin-bottom: 16px;
    }
    .kpi {
      background: var(--surface);
      border: 1px solid var(--border);
      border-radius: 10px;
      padding: 12px 16px;
    }
    .kpi-label { font-size: 12px; color: var(--muted); text-transform: uppercase; letter-spacing: 0.04em; }
    .kpi-val { font-size: 22px; font-weight: 700; margin-top: 4px; }
    .toolbar {
      display: flex;
      gap: 10px;
      flex-wrap: wrap;
      align-items: center;
      margin-bottom: 16px;
      background: var(--surface);
      border: 1px solid var(--border);
      border-radius: 10px;
      padding: 12px 16px;
    }
    .toolbar input, .toolbar select, .toolbar button {
      background: var(--surface-2);
      color: var(--text);
      border: 1px solid var(--border);
      border-radius: 6px;
      padding: 6px 10px;
      font-size: 13px;
    }
    .toolbar button { cursor: pointer; }
    .toolbar button:hover { border-color: var(--accent); }
    .ms-card {
      background: var(--surface);
      border: 1px solid var(--border);
      border-radius: 10px;
      margin-bottom: 12px;
      overflow: hidden;
    }
    .ms-summary {
      list-style: none;
      cursor: pointer;
      padding: 12px 16px;
      display: flex;
      justify-content: space-between;
      align-items: center;
      gap: 12px;
      background: var(--surface-2);
      user-select: none;
    }
    .ms-summary::-webkit-details-marker { display: none; }
    .ms-title-wrap { display: flex; align-items: center; gap: 10px; flex-wrap: wrap; }
    .ms-name { font-weight: 600; font-size: 15px; }
    .excluded-note { font-size: 12px; color: var(--muted); }
    .ms-counts { display: flex; gap: 8px; font-family: var(--mono); font-size: 13px; font-weight: 600; }
    .ms-body { padding: 14px 16px; border-top: 1px solid var(--border); }
    .ms-meta { font-size: 12px; color: var(--muted); margin-bottom: 12px; word-break: break-all; }
    .ms-meta code { color: var(--text); font-family: var(--mono); }
    .badge {
      font-size: 11px;
      font-weight: 700;
      padding: 2px 8px;
      border-radius: 999px;
      letter-spacing: 0.03em;
    }
    .badge-changed { background: rgba(88, 166, 255, 0.16); color: var(--accent); }
    .badge-clean { background: rgba(139, 148, 158, 0.18); color: var(--muted); }
    .badge-error { background: var(--del-bg); color: var(--del-text); }
    .badge-skipped { background: var(--err-bg); color: var(--err-text); }
    .badge-only-env1 { background: var(--del-bg); color: var(--del-text); }
    .badge-only-env2 { background: var(--add-bg); color: var(--add-text); }
    .stat-add { color: var(--add-text); font-family: var(--mono); }
    .stat-del { color: var(--del-text); font-family: var(--mono); }
    .stat-clean { color: var(--muted); font-family: var(--mono); font-size: 12px; }
    .alert-error {
      background: var(--del-bg);
      color: var(--del-text);
      border: 1px solid rgba(248, 81, 73, 0.35);
      border-radius: 6px;
      padding: 8px 12px;
      font-size: 13px;
      margin-bottom: 10px;
      font-family: var(--mono);
    }
    .alert-info {
      background: var(--err-bg);
      color: var(--err-text);
      border-radius: 6px;
      padding: 8px 12px;
      font-size: 13px;
      margin-bottom: 10px;
    }
    .resource-card {
      border: 1px solid var(--border);
      border-radius: 8px;
      margin-bottom: 10px;
      overflow: hidden;
    }
    .resource-header {
      list-style: none;
      cursor: pointer;
      user-select: none;
      background: var(--surface-2);
      padding: 8px 12px;
      display: flex;
      justify-content: space-between;
      align-items: center;
      font-size: 13px;
      font-weight: 600;
    }
    .resource-header::-webkit-details-marker { display: none; }
    .resource-title::before {
      content: '▸';
      display: inline-block;
      margin-right: 7px;
      color: var(--muted);
      transition: transform 0.15s ease;
    }
    .resource-card[open] > .resource-header { border-bottom: 1px solid var(--border); }
    .resource-card[open] > .resource-header .resource-title::before { transform: rotate(90deg); }
    .diff-body {
      font-family: var(--mono);
      font-size: 12.5px;
      line-height: 1.45;
      overflow-x: auto;
      background: var(--bg);
    }
    .diff-line {
      display: flex;
      white-space: pre;
      min-width: max-content;
      padding: 1px 10px 1px 0;
    }
    .diff-line .ln {
      width: 34px;
      flex-shrink: 0;
      text-align: center;
      color: var(--muted);
      user-select: none;
    }
    .line-added { background: var(--add-bg); color: var(--add-text); }
    .line-added .ln { color: var(--add-text); font-weight: 700; }
    .line-removed { background: var(--del-bg); color: var(--del-text); }
    .line-removed .ln { color: var(--del-text); font-weight: 700; }
    .line-error { background: var(--err-bg); color: var(--err-text); }
    .line-context { color: var(--text); }
    .line-sep { background: var(--surface-2); color: var(--muted); font-style: italic; }
    .line-hunk { background: rgba(88, 166, 255, 0.14); color: var(--accent); }
    .line-hunk .ln { color: var(--accent); font-weight: 700; }
    .sbs-table {
      width: 100%;
      border-collapse: collapse;
      table-layout: fixed;
      font-family: var(--mono);
      font-size: 12px;
      line-height: 1.45;
      background: var(--bg);
    }
    .sbs-table thead th {
      position: relative;
      background: var(--surface-2);
      color: var(--muted);
      font-family: var(--sans);
      font-size: 11.5px;
      font-weight: 600;
      text-align: left;
      padding: 5px 10px;
      border-bottom: 1px solid var(--border);
    }
    .sbs-table thead th.sbs-col-left { border-right: 1px solid var(--border); }
    .sbs-col-left-width { width: calc(var(--sbs-left-pct, 50%) - 24px); }
    .sbs-col-right-width { width: calc(100% - var(--sbs-left-pct, 50%) - 24px); }
    .sbs-resizer { position: absolute; top: 0; right: -5px; width: 10px; height: 100%; cursor: col-resize; z-index: 3; }
    .sbs-resizer::after { content: ''; position: absolute; top: 20%; bottom: 20%; left: 4px; width: 2px; border-radius: 2px; background: var(--border); }
    .sbs-gutter { width: 24px; text-align: center; color: var(--muted); user-select: none; vertical-align: top; padding: 1px 0; }
    .sbs-code { white-space: pre-wrap; overflow-wrap: anywhere; vertical-align: top; padding: 1px 10px 1px 4px; }
    .sbs-left-cell { border-right: 1px solid var(--border); }
    .sbs-cell-removed { background: var(--del-bg); color: var(--del-text); }
    .sbs-cell-added { background: var(--add-bg); color: var(--add-text); }
    .sbs-cell-context { color: var(--text); }
    .sbs-cell-empty { background: var(--surface-2); opacity: 0.45; }
    .sbs-span-cell { padding: 3px 10px; white-space: pre-wrap; overflow-wrap: anywhere; }
    .resource-empty { padding: 10px 12px; color: var(--muted); font-size: 12.5px; }
    .muted { color: var(--muted); }
    @media print {
      .toolbar { display: none; }
      body { background: #fff; color: #000; padding: 8px; }
    }
  </style>
</head>
<body>
  <div class="container">
    <div class="header">
      <div class="header-top">
        <div>
          <h1>
            <span>${escapeHtml(title || 'Helm Diff Report')}</span>
            <span class="mode-pill">${modeLabel}</span>
            ${tag ? `<span class="tag-pill">Tag: ${escapeHtml(tag)}</span>` : ''}
          </h1>
          <div class="meta-row">
            ${subtitleHtml}
            <span><strong>Scope:</strong> ${escapeHtml(selectedMs || 'ALL')}</span>
            <span><strong>Exported:</strong> ${escapeHtml(generatedAt)}</span>
          </div>
        </div>
        <div>
          <button type="button" onclick="document.body.classList.toggle('light')" style="background:var(--surface-2);color:var(--text);border:1px solid var(--border);border-radius:6px;padding:6px 12px;cursor:pointer;">Toggle Theme</button>
        </div>
      </div>
      <div class="exclusions-row">
        <strong>Excluded Parameters:</strong> ${exclusionBadges}
      </div>
    </div>

    <div class="kpi-grid">
      <div class="kpi"><div class="kpi-label">Microservices</div><div class="kpi-val">${items.length}</div></div>
      <div class="kpi"><div class="kpi-label">With Changes</div><div class="kpi-val" style="color:var(--accent)">${changedCount}</div></div>
      <div class="kpi"><div class="kpi-label">No Diff / Clean</div><div class="kpi-val">${cleanCount}</div></div>
      <div class="kpi"><div class="kpi-label">Errors / Skipped</div><div class="kpi-val" style="color:var(--del-text)">${errorCount + skippedCount}</div></div>
      <div class="kpi"><div class="kpi-label">Lines Added</div><div class="kpi-val stat-add">+${totalAdded}</div></div>
      <div class="kpi"><div class="kpi-label">Lines Removed</div><div class="kpi-val stat-del">-${totalRemoved}</div></div>
    </div>

    <div class="toolbar">
      <input type="text" id="filterSearch" placeholder="Filter microservice..." oninput="filterCards()" />
      <select id="filterStatus" onchange="filterCards()">
        <option value="all">All Statuses</option>
        <option value="changed">Changed Only</option>
        <option value="error">Errors Only</option>
        <option value="clean">No Diff / Clean</option>
        <option value="skipped">Skipped</option>
      </select>
      <button type="button" onclick="setAllOpen(true)">Expand All</button>
      <button type="button" onclick="setAllOpen(false)">Collapse All</button>
      <button type="button" onclick="setAllSubFilesOpen(true)">Expand Sub-Files</button>
      <button type="button" onclick="setAllSubFilesOpen(false)">Collapse Sub-Files</button>
    </div>

    <div id="cards">
      ${msCardsHtml}
    </div>
  </div>
  <script>
    function filterCards() {
      var q = (document.getElementById('filterSearch').value || '').toLowerCase().trim();
      var st = document.getElementById('filterStatus').value;
      var cards = document.querySelectorAll('.ms-card');
      cards.forEach(function (card) {
        var name = card.getAttribute('data-ms') || '';
        var status = card.getAttribute('data-status') || '';
        var matchName = !q || name.indexOf(q) !== -1;
        var matchStatus = st === 'all' || status === st || (st === 'changed' && (status === 'only-env1' || status === 'only-env2'));
        card.style.display = (matchName && matchStatus) ? '' : 'none';
      });
    }
    function setAllOpen(open) {
      document.querySelectorAll('.ms-card').forEach(function (card) {
        card.open = open;
      });
    }
    function setAllSubFilesOpen(open) {
      document.querySelectorAll('.resource-card').forEach(function (card) {
        card.open = open;
      });
    }
    (function () {
      var activeTable = null;
      document.addEventListener('mousedown', function (e) {
        var handle = e.target.closest('.sbs-resizer');
        if (!handle) return;
        e.preventDefault();
        activeTable = handle.closest('.sbs-table');
      });
      document.addEventListener('mousemove', function (e) {
        if (!activeTable) return;
        var rect = activeTable.getBoundingClientRect();
        if (rect.width <= 0) return;
        var pct = Math.min(80, Math.max(20, ((e.clientX - rect.left) / rect.width) * 100));
        document.documentElement.style.setProperty('--sbs-left-pct', pct.toFixed(1) + '%');
      });
      document.addEventListener('mouseup', function () { activeTable = null; });
      document.addEventListener('dblclick', function (e) {
        if (e.target.closest('.sbs-resizer')) {
          document.documentElement.style.setProperty('--sbs-left-pct', '50%');
        }
      });
    })();
  </script>
</body>
</html>`;
  }

  return {
    escapeHtml,
    getSideLabels,
    renderResourceCardHtml,
    generateStandaloneHtmlReport
  };
}));
