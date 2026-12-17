(function () {
  'use strict';

  const Engine = window.HelmDiffEngine;
  const Exporter = window.HelmHtmlExporter;

  const state = {
    mode: 'helm-vs-cluster', // 'helm-vs-cluster' | 'env-vs-env' | 'kubectl-diff'
    clusterReport: null,
    clusterFileName: '',
    kubectlReport: null,
    kubectlFileName: '',
    kindFilter: 'ALL',
    direction: 'cluster-to-repo',
    env1: null,
    env2: null,
    env1FileName: '',
    env2FileName: '',
    envCombinedFileName: '',
    selectedMs: 'ALL',
    statusFilter: 'all',
    searchQuery: '',
    tag: '',
    exclusions: [],
    blockAware: true,
    compact: true,
    lastEvaluatedItems: []
  };

  // DOM refs
  const tabCluster = document.getElementById('tabCluster');
  const tabEnv = document.getElementById('tabEnv');
  const tabKubectl = document.getElementById('tabKubectl');
  const importClusterPanel = document.getElementById('importClusterPanel');
  const importEnvPanel = document.getElementById('importEnvPanel');
  const importKubectlPanel = document.getElementById('importKubectlPanel');
  const clusterDropzone = document.getElementById('clusterDropzone');
  const clusterFileInput = document.getElementById('clusterFileInput');
  const kubectlDropzone = document.getElementById('kubectlDropzone');
  const kubectlFileInput = document.getElementById('kubectlFileInput');
  const envCombinedDropzone = document.getElementById('envCombinedDropzone');
  const envCombinedInput = document.getElementById('envCombinedInput');
  const env1FileInput = document.getElementById('env1FileInput');
  const env2FileInput = document.getElementById('env2FileInput');
  const env1FileLabel = document.getElementById('env1FileLabel');
  const env2FileLabel = document.getElementById('env2FileLabel');
  const swapEnvsBtn = document.getElementById('swapEnvsBtn');
  const workspaceFileChips = document.getElementById('workspaceFileChips');

  const msSelect = document.getElementById('msSelect');
  const statusFilter = document.getElementById('statusFilter');
  const kindFilterGroup = document.getElementById('kindFilterGroup');
  const kindFilter = document.getElementById('kindFilter');
  const directionGroup = document.getElementById('directionGroup');
  const directionSelect = document.getElementById('directionSelect');
  const tagInput = document.getElementById('tagInput');
  const searchInput = document.getElementById('searchInput');
  const excludeInput = document.getElementById('excludeInput');
  const addExcludeBtn = document.getElementById('addExcludeBtn');
  const clearExclusionsBtn = document.getElementById('clearExclusionsBtn');
  const activeExclusionChips = document.getElementById('activeExclusionChips');
  const blockAwareToggle = document.getElementById('blockAwareToggle');
  const compactViewToggle = document.getElementById('compactViewToggle');
  const themeToggleBtn = document.getElementById('themeToggleBtn');
  const downloadHtmlBtn = document.getElementById('downloadHtmlBtn');

  const reportSummarySection = document.getElementById('reportSummarySection');
  const reportBanner = document.getElementById('reportBanner');
  const kpiGrid = document.getElementById('kpiGrid');
  const diffContainer = document.getElementById('diffContainer');

  function escapeHtml(str) {
    return Exporter.escapeHtml(str);
  }

  function setMode(mode) {
    state.mode = mode;
    tabCluster.classList.toggle('active', mode === 'helm-vs-cluster');
    tabEnv.classList.toggle('active', mode === 'env-vs-env');
    tabKubectl.classList.toggle('active', mode === 'kubectl-diff');
    importClusterPanel.classList.toggle('hidden', mode !== 'helm-vs-cluster');
    importEnvPanel.classList.toggle('hidden', mode !== 'env-vs-env');
    importKubectlPanel.classList.toggle('hidden', mode !== 'kubectl-diff');
    kindFilterGroup.classList.toggle('hidden', mode !== 'kubectl-diff');
    directionGroup.classList.toggle('hidden', mode !== 'kubectl-diff');
    state.selectedMs = 'ALL';
    refreshKindDropdown();
    refreshMsDropdown();
    render();
  }

  function addExclusionTerms(rawText) {
    const parts = String(rawText || '')
      .split(/[,\n]+/)
      .map((s) => s.trim())
      .filter(Boolean);

    let changed = false;
    for (const part of parts) {
      if (!state.exclusions.some((existing) => existing.toLowerCase() === part.toLowerCase())) {
        state.exclusions.push(part);
        changed = true;
      }
    }
    if (changed) {
      renderExclusionChips();
      refreshMsDropdown();
      render();
    }
  }

  function toggleExclusionTerm(term) {
    const idx = state.exclusions.findIndex((x) => x.toLowerCase() === term.toLowerCase());
    if (idx !== -1) {
      state.exclusions.splice(idx, 1);
    } else {
      state.exclusions.push(term);
    }
    renderExclusionChips();
    refreshMsDropdown();
    render();
  }

  function renderExclusionChips() {
    if (state.exclusions.length === 0) {
      activeExclusionChips.innerHTML = '<span class="muted" style="font-size:12px;">No active parameter exclusions.</span>';
    } else {
      activeExclusionChips.innerHTML = state.exclusions
        .map(
          (term, idx) =>
            `<span class="exclude-chip">${escapeHtml(term)}<button type="button" data-remove-idx="${idx}" aria-label="Remove ${escapeHtml(term)}">&times;</button></span>`
        )
        .join('');
    }

    document.querySelectorAll('.preset-chip').forEach((btn) => {
      const param = btn.getAttribute('data-param');
      const isSelected = state.exclusions.some((e) => e.toLowerCase() === param.toLowerCase());
      btn.classList.toggle('selected', isSelected);
    });
  }

  function loadClusterContent(fileName, content) {
    const parsed = Engine.parseHelmDiffReport(content);
    state.clusterReport = parsed;
    state.clusterFileName = fileName;
    state.selectedMs = 'ALL';
    if (state.mode !== 'helm-vs-cluster') {
      setMode('helm-vs-cluster');
    } else {
      refreshMsDropdown();
      render();
    }
  }

  function loadKubectlContent(fileName, content) {
    const parsed = Engine.parseKubectlDiffReport(content);
    state.kubectlReport = parsed;
    state.kubectlFileName = fileName;
    state.kindFilter = 'ALL';
    if (!state.tag && parsed.meta && parsed.meta.tag) {
      state.tag = parsed.meta.tag;
      tagInput.value = parsed.meta.tag;
    }
    state.selectedMs = 'ALL';
    if (state.mode !== 'kubectl-diff') {
      setMode('kubectl-diff');
    } else {
      refreshKindDropdown();
      refreshMsDropdown();
      render();
    }
  }

  function refreshKindDropdown() {
    if (state.mode !== 'kubectl-diff' || !state.kubectlReport) {
      kindFilter.disabled = true;
      directionSelect.disabled = true;
      kindFilter.innerHTML = '<option value="ALL">ALL Kinds</option>';
      return;
    }
    kindFilter.disabled = false;
    directionSelect.disabled = false;
    const kinds = state.kubectlReport.kinds || [];
    const options = ['<option value="ALL">ALL Kinds</option>'].concat(
      kinds.map((k) => `<option value="${escapeHtml(k)}">${escapeHtml(k)}</option>`)
    );
    kindFilter.innerHTML = options.join('');
    if (kinds.includes(state.kindFilter)) {
      kindFilter.value = state.kindFilter;
    } else {
      kindFilter.value = 'ALL';
      state.kindFilter = 'ALL';
    }
    directionSelect.value = state.direction;
  }

  function loadCombinedEnvContent(fileName, content) {
    const envs = Engine.parseEnvSnapshotFile(content);
    if (envs.length < 2) {
      alert(
        `Found ${envs.length} environment snapshot(s) in "${fileName}". An Env-vs-Env combined file needs at least 2 "## Environment Snapshot:" sections (Env 1 + appended Env 2). You can also load two separate files using the boxes on the right.`
      );
      if (envs.length === 1) {
        state.env1 = envs[0];
        state.env1FileName = fileName;
        env1FileLabel.textContent = `${envs[0].name} (${fileName})`;
      }
      return;
    }
    state.env1 = envs[0];
    state.env2 = envs[1];
    state.envCombinedFileName = fileName;
    state.env1FileName = envs[0].name;
    state.env2FileName = envs[1].name;
    env1FileLabel.textContent = `Env 1: ${envs[0].name}`;
    env2FileLabel.textContent = `Env 2: ${envs[1].name}`;
    swapEnvsBtn.classList.remove('hidden');
    if (!state.tag && (envs[0].tag || envs[1].tag)) {
      const combinedTag = [envs[0].tag, envs[1].tag].filter(Boolean).join(' vs ');
      state.tag = combinedTag;
      tagInput.value = combinedTag;
    }
    state.selectedMs = 'ALL';
    if (state.mode !== 'env-vs-env') {
      setMode('env-vs-env');
    } else {
      refreshMsDropdown();
      render();
    }
  }

  function loadSingleEnvContent(slot, fileName, content) {
    const envs = Engine.parseEnvSnapshotFile(content);
    if (envs.length === 0) {
      alert(`No "## Environment Snapshot:" section found in "${fileName}".`);
      return;
    }
    const chosen = envs[0];
    if (slot === 1) {
      state.env1 = chosen;
      state.env1FileName = fileName;
      env1FileLabel.textContent = `Env 1: ${chosen.name}`;
    } else {
      state.env2 = chosen;
      state.env2FileName = fileName;
      env2FileLabel.textContent = `Env 2: ${chosen.name}`;
    }
    if (state.env1 && state.env2) {
      swapEnvsBtn.classList.remove('hidden');
    }
    state.selectedMs = 'ALL';
    refreshMsDropdown();
    render();
  }

  function getEvaluatedAllItems() {
    const compiled = Engine.compileExclusionPatterns(state.exclusions);
    const opts = { blockAware: state.blockAware, compact: state.compact, contextLines: 3 };

    if (state.mode === 'helm-vs-cluster') {
      if (!state.clusterReport) return [];
      return state.clusterReport.microservices.map((ms) => Engine.evaluateClusterMs(ms, compiled, opts));
    }

    if (state.mode === 'kubectl-diff') {
      if (!state.kubectlReport) return [];
      const kOpts = Object.assign({}, opts, {
        direction: state.direction,
        kindFilter: state.kindFilter
      });
      return state.kubectlReport.microservices.map((ms) => Engine.evaluateKubectlMs(ms, compiled, kOpts));
    }

    if (!state.env1 || !state.env2) return [];
    const comparison = Engine.evaluateEnvComparison(state.env1, state.env2, compiled, opts);
    return comparison.microservices;
  }

  function refreshMsDropdown() {
    const allItems = getEvaluatedAllItems();
    const hasData = allItems.length > 0;

    msSelect.disabled = !hasData;
    statusFilter.disabled = !hasData;
    searchInput.disabled = !hasData;
    downloadHtmlBtn.disabled = !hasData;

    if (!hasData) {
      msSelect.innerHTML = '<option value="ALL">ALL</option>';
      return;
    }

    const prev = state.selectedMs;
    const options = [`<option value="ALL">ALL (${allItems.length} microservices)</option>`];
    for (const item of allItems) {
      let suffix = '';
      if (item.status === 'changed') suffix = ` (+${item.addedCount} / -${item.removedCount})`;
      else if (item.status === 'error') suffix = ' [ERROR]';
      else if (item.status === 'skipped') suffix = ' [SKIPPED]';
      else if (item.status === 'only-env1') suffix = ` [ONLY ${state.env1.name}]`;
      else if (item.status === 'only-env2') suffix = ` [ONLY ${state.env2.name}]`;
      else suffix = ' [NO DIFF]';

      options.push(`<option value="${escapeHtml(item.name)}">${escapeHtml(item.name + suffix)}</option>`);
    }
    msSelect.innerHTML = options.join('');

    if (prev !== 'ALL' && allItems.some((m) => m.name === prev)) {
      msSelect.value = prev;
      state.selectedMs = prev;
    } else {
      msSelect.value = 'ALL';
      state.selectedMs = 'ALL';
    }
  }

  function filterItemsForDisplay(allItems) {
    let items = allItems;
    if (state.selectedMs !== 'ALL') {
      items = items.filter((m) => m.name === state.selectedMs);
    }
    if (state.statusFilter !== 'all') {
      items = items.filter((m) => {
        if (state.statusFilter === 'changed') {
          return m.status === 'changed' || m.status === 'only-env1' || m.status === 'only-env2';
        }
        return m.status === state.statusFilter;
      });
    }

    const q = state.searchQuery.trim().toLowerCase();
    if (q) {
      items = items.filter((m) => {
        if (m.name.toLowerCase().includes(q)) return true;
        if ((m.errorNotes || []).some((e) => e.toLowerCase().includes(q))) return true;
        if ((m.infoNotes || []).some((n) => n.toLowerCase().includes(q))) return true;
        return (m.resources || []).some(
          (r) =>
            r.title.toLowerCase().includes(q) ||
            (r.lines || []).some((l) => l.text.toLowerCase().includes(q))
        );
      });
    }
    return items;
  }

  function statusBadgeLabel(status) {
    switch (status) {
      case 'changed': return 'CHANGED';
      case 'clean': return 'NO DIFF';
      case 'error': return 'ERROR';
      case 'skipped': return 'SKIPPED';
      case 'only-env1': return `ONLY IN ${(state.env1 && state.env1.name) || 'ENV 1'}`;
      case 'only-env2': return `ONLY IN ${(state.env2 && state.env2.name) || 'ENV 2'}`;
      default: return String(status || '').toUpperCase();
    }
  }

  function render() {
    const allItems = getEvaluatedAllItems();
    const hasData = allItems.length > 0;

    if (!hasData) {
      reportSummarySection.classList.add('hidden');
      state.lastEvaluatedItems = [];
      if (state.mode === 'env-vs-env' && (state.env1 || state.env2)) {
        const loadedName = state.env1 ? state.env1.name : state.env2.name;
        diffContainer.innerHTML = `
          <div class="empty-state">
            <h2>Waiting for Second Environment</h2>
            <p>Loaded <strong>${escapeHtml(loadedName)}</strong>. Load the second environment snapshot (or a combined 2-environment file) to view the diff.</p>
          </div>`;
      } else {
        diffContainer.innerHTML = `
          <div class="empty-state">
            <h2>No Diff File Loaded Yet</h2>
            <p>
              In <strong>Helm vs Cluster</strong> mode, import a report generated by <code>helm-diff.ps1</code> (like <code>Diff-Prod-20261215.md</code>),
              or switch to <strong>Env vs Env</strong> to compare two Kubernetes environments generated by <code>helm-env-extract.ps1</code>.
            </p>
          </div>`;
      }
      return;
    }

    const visibleItems = filterItemsForDisplay(allItems);
    state.lastEvaluatedItems = visibleItems;
    reportSummarySection.classList.remove('hidden');

    // Render banner
    const tagHtml = state.tag ? `<span class="tag-pill">Tag: ${escapeHtml(state.tag)}</span>` : '';
    if (state.mode === 'helm-vs-cluster' || state.mode === 'kubectl-diff') {
      const isKubectl = state.mode === 'kubectl-diff';
      const reportObj = isKubectl ? state.kubectlReport : state.clusterReport;
      const fileName = isKubectl ? state.kubectlFileName : state.clusterFileName;
      const m = reportObj.meta;
      reportBanner.innerHTML = `
        <div>
          <div class="banner-title">
            <span>${escapeHtml(m.title || (isKubectl ? 'Kubectl Drift Report' : 'Helm Diff Report'))}</span>
            ${tagHtml}
          </div>
          <div class="banner-meta">
            ${fileName ? `<span><strong>File:</strong> ${escapeHtml(fileName)}</span>` : ''}
            ${m.environment ? `<span><strong>Environment:</strong> ${escapeHtml(m.environment)}</span>` : ''}
            ${m.context ? `<span><strong>Context:</strong> ${escapeHtml(m.context)}</span>` : ''}
            ${m.namespace ? `<span><strong>Namespace:</strong> ${escapeHtml(m.namespace)}</span>` : ''}
            ${m.date ? `<span><strong>Date:</strong> ${escapeHtml(m.date)}</span>` : ''}
            ${isKubectl ? `<span><strong>Direction:</strong> ${state.direction === 'cluster-to-repo' ? 'Cluster &rarr; Repo (+ manual cluster edits)' : 'Repo &rarr; Cluster (kubectl diff)'}</span>` : ''}
            ${isKubectl && state.kindFilter !== 'ALL' ? `<span><strong>Kind:</strong> ${escapeHtml(state.kindFilter)}</span>` : ''}
          </div>
        </div>
        <div class="expand-controls">
          <button type="button" class="btn btn-outline" id="expandAllBtn">Expand All</button>
          <button type="button" class="btn btn-outline" id="collapseAllBtn">Collapse All</button>
        </div>`;
    } else {
      reportBanner.innerHTML = `
        <div>
          <div class="banner-title">
            <span>Env Comparison: ${escapeHtml(state.env1.name)} vs ${escapeHtml(state.env2.name)}</span>
            ${tagHtml}
          </div>
          <div class="banner-meta">
            <span><strong>Env 1 (-):</strong> ${escapeHtml(state.env1.name)} ${state.env1.region ? '(' + escapeHtml(state.env1.region) + ')' : ''} &mdash; <code>${escapeHtml(state.env1.context || 'n/a')}</code></span>
            <span><strong>Env 2 (+):</strong> ${escapeHtml(state.env2.name)} ${state.env2.region ? '(' + escapeHtml(state.env2.region) + ')' : ''} &mdash; <code>${escapeHtml(state.env2.context || 'n/a')}</code></span>
            ${state.env1.namespace ? `<span><strong>Namespace:</strong> ${escapeHtml(state.env1.namespace)}</span>` : ''}
          </div>
        </div>
        <div class="expand-controls">
          <button type="button" class="btn btn-outline" id="expandAllBtn">Expand All</button>
          <button type="button" class="btn btn-outline" id="collapseAllBtn">Collapse All</button>
        </div>`;
    }

    document.getElementById('expandAllBtn').addEventListener('click', () => {
      document.querySelectorAll('.ms-card').forEach((el) => { el.open = true; });
    });
    document.getElementById('collapseAllBtn').addEventListener('click', () => {
      document.querySelectorAll('.ms-card').forEach((el) => { el.open = false; });
    });

    // Render KPIs for visibleItems
    const totalAdded = visibleItems.reduce((s, x) => s + x.addedCount, 0);
    const totalRemoved = visibleItems.reduce((s, x) => s + x.removedCount, 0);
    const changedCount = visibleItems.filter((x) => x.status === 'changed' || x.status === 'only-env1' || x.status === 'only-env2').length;
    const cleanCount = visibleItems.filter((x) => x.status === 'clean').length;
    const errCount = visibleItems.filter((x) => x.status === 'error' || x.status === 'skipped').length;

    kpiGrid.innerHTML = `
      <div class="kpi-card"><div class="kpi-label">Showing MS</div><div class="kpi-value">${visibleItems.length}</div></div>
      <div class="kpi-card"><div class="kpi-label">With Changes</div><div class="kpi-value" style="color:var(--accent)">${changedCount}</div></div>
      <div class="kpi-card"><div class="kpi-label">No Diff / Clean</div><div class="kpi-value">${cleanCount}</div></div>
      <div class="kpi-card"><div class="kpi-label">Errors / Skipped</div><div class="kpi-value" style="color:var(--del-text)">${errCount}</div></div>
      <div class="kpi-card"><div class="kpi-label">Additions (+)</div><div class="kpi-value stat-add">+${totalAdded}</div></div>
      <div class="kpi-card"><div class="kpi-label">Removals (-)</div><div class="kpi-value stat-del">-${totalRemoved}</div></div>
    `;

    if (visibleItems.length === 0) {
      diffContainer.innerHTML = '<div class="empty-state"><h2>No Matching Microservices</h2><p>Try adjusting your status filter, MS dropdown, or search query.</p></div>';
      return;
    }

    // Render MS cards
    diffContainer.innerHTML = visibleItems
      .map((ms) => {
        const metaParts =
          state.mode === 'env-vs-env'
            ? [
                ms.release ? `Release: <code>${escapeHtml(ms.release)}</code>` : '',
                ms.env1Meta
                  ? `${escapeHtml(state.env1.name)}: rev ${escapeHtml(ms.env1Meta.revision || '-')} (${escapeHtml(ms.env1Meta.chart || '-')})`
                  : `${escapeHtml(state.env1.name)}: not deployed`,
                ms.env2Meta
                  ? `${escapeHtml(state.env2.name)}: rev ${escapeHtml(ms.env2Meta.revision || '-')} (${escapeHtml(ms.env2Meta.chart || '-')})`
                  : `${escapeHtml(state.env2.name)}: not deployed`
              ]
            : [
                ms.release ? `Release: <code>${escapeHtml(ms.release)}</code>` : '',
                ms.chart ? `Chart: <code>${escapeHtml(ms.chart)}</code>` : ''
              ];

        const metaHtml = metaParts.filter(Boolean).join(' &bull; ');
        const errorHtml = (ms.errorNotes || []).map((e) => `<div class="alert-error">${escapeHtml(e)}</div>`).join('');
        const infoHtml = (ms.infoNotes || []).map((n) => `<div class="alert-info">${escapeHtml(n)}</div>`).join('');

        const resourcesHtml = (ms.resources || [])
          .map((res) => {
            const linesHtml = (res.lines || [])
              .map((line) => {
                if (line.type === 'separator') {
                  return `<div class="diff-line line-sep"><span class="ln">...</span><span class="code">${escapeHtml(line.text)}</span></div>`;
                }
                if (line.type === 'hunk') {
                  return `<div class="diff-line line-hunk"><span class="ln">@</span><span class="code">${escapeHtml(line.text)}</span></div>`;
                }
                const cls =
                  line.type === 'added'
                    ? 'line-added'
                    : line.type === 'removed'
                      ? 'line-removed'
                      : line.type === 'error'
                        ? 'line-error'
                        : 'line-context';
                const marker = line.type === 'added' ? '+' : line.type === 'removed' ? '-' : line.type === 'error' ? '!' : ' ';
                return `<div class="diff-line ${cls}"><span class="ln">${marker}</span><span class="code">${escapeHtml(line.text)}</span></div>`;
              })
              .join('');

            const resNotes = (res.infoNotes || []).map((n) => `<div class="alert-info" style="margin:8px;">${escapeHtml(n)}</div>`).join('')
              + (res.errorNotes || []).map((e) => `<div class="alert-error" style="margin:8px;">${escapeHtml(e)}</div>`).join('');

            const emptyNote =
              !res.lines || res.lines.length === 0
                ? `<div class="resource-empty">${res.resourceStatus === 'unchanged' ? 'Unchanged in live cluster.' : `No remaining changes in this resource (${res.totalLines || 0} unchanged/excluded lines hidden).`}</div>`
                : '';

            return `
              <div class="resource-card">
                <div class="resource-header">
                  <span>${escapeHtml(res.title)}</span>
                  <span>
                    ${res.addedCount > 0 ? `<span class="stat-add">+${res.addedCount}</span>` : ''}
                    ${res.removedCount > 0 ? `<span class="stat-del">-${res.removedCount}</span>` : ''}
                    ${res.addedCount === 0 && res.removedCount === 0 && !res.hasError ? `<span class="stat-clean">0 diff</span>` : ''}
                  </span>
                </div>
                ${resNotes}
                <div class="diff-body">${linesHtml}${emptyNote}</div>
              </div>`;
          })
          .join('');

        const isOpen =
          visibleItems.length === 1 ||
          ms.status === 'changed' ||
          ms.status === 'error' ||
          ms.status === 'only-env1' ||
          ms.status === 'only-env2';

        return `
          <details class="ms-card" ${isOpen ? 'open' : ''}>
            <summary class="ms-summary">
              <div class="ms-title-wrap">
                <span class="badge badge-${escapeHtml(ms.status)}">${escapeHtml(statusBadgeLabel(ms.status))}</span>
                <span class="ms-name">${escapeHtml(ms.name)}</span>
                ${ms.excludedCount > 0 ? `<span class="ms-excluded-note">${ms.excludedCount} line(s) excluded</span>` : ''}
              </div>
              <div class="ms-counts">
                ${ms.addedCount > 0 ? `<span class="stat-add">+${ms.addedCount}</span>` : ''}
                ${ms.removedCount > 0 ? `<span class="stat-del">-${ms.removedCount}</span>` : ''}
              </div>
            </summary>
            <div class="ms-body">
              ${metaHtml ? `<div class="ms-meta">${metaHtml}</div>` : ''}
              ${errorHtml}
              ${infoHtml}
              ${resourcesHtml || (ms.status === 'clean' ? '<div class="resource-empty">No differences detected.</div>' : '')}
            </div>
          </details>`;
      })
      .join('');
  }

  function wireDropzone(dropzoneEl, onFile) {
    dropzoneEl.addEventListener('dragover', (e) => {
      e.preventDefault();
      dropzoneEl.classList.add('drag-over');
    });
    dropzoneEl.addEventListener('dragleave', () => {
      dropzoneEl.classList.remove('drag-over');
    });
    dropzoneEl.addEventListener('drop', (e) => {
      e.preventDefault();
      dropzoneEl.classList.remove('drag-over');
      const file = e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files[0];
      if (!file) return;
      readFileAndRun(file, onFile);
    });
  }

  function readFileAndRun(file, callback) {
    const reader = new FileReader();
    reader.onload = () => callback(file.name, String(reader.result || ''));
    reader.readAsText(file);
  }

  async function loadWorkspaceFiles() {
    try {
      const resp = await fetch('/api/workspace-files');
      if (!resp.ok) throw new Error('Failed to fetch workspace files');
      const data = await resp.json();
      const files = data.files || [];
      if (files.length === 0) {
        workspaceFileChips.innerHTML = '<span class="muted">No .md/.txt report files found in workspace root.</span>';
        return;
      }

      workspaceFileChips.innerHTML = files
        .map((f) => {
          const kb = Math.max(1, Math.round(f.size / 1024));
          return `<button type="button" class="ws-chip" data-ws-file="${escapeHtml(f.name)}">${escapeHtml(f.name)} <span class="muted">(${kb} KB)</span></button>`;
        })
        .join('');

      workspaceFileChips.querySelectorAll('.ws-chip').forEach((btn) => {
        btn.addEventListener('click', async () => {
          const name = btn.getAttribute('data-ws-file');
          const r = await fetch(`/api/workspace-file?name=${encodeURIComponent(name)}`);
          if (!r.ok) return;
          const payload = await r.json();
          const text = payload.content || '';
          if (/^##\s+Environment Snapshot:/m.test(text)) {
            const envs = Engine.parseEnvSnapshotFile(text);
            if (envs.length >= 2) {
              loadCombinedEnvContent(name, text);
            } else {
              setMode('env-vs-env');
              loadSingleEnvContent(state.env1 && !state.env2 ? 2 : 1, name, text);
            }
          } else if (/^#\s+Kubectl Drift Report/m.test(text) || /^###\s+Resource:/m.test(text)) {
            loadKubectlContent(name, text);
          } else {
            loadClusterContent(name, text);
          }
        });
      });
    } catch (_) {
      workspaceFileChips.innerHTML = '<span class="muted">Use file picker or drag &amp; drop above to load reports.</span>';
    }
  }

  function downloadHtmlReport() {
    const items = state.lastEvaluatedItems;
    if (!items || items.length === 0) return;

    const isEnv = state.mode === 'env-vs-env';
    const isKubectl = state.mode === 'kubectl-diff';
    const activeMeta = isKubectl
      ? (state.kubectlReport && state.kubectlReport.meta)
      : (state.clusterReport && state.clusterReport.meta);
    const title = isEnv
      ? `Helm Env Diff — ${state.env1.name} vs ${state.env2.name}`
      : isKubectl
        ? (activeMeta && activeMeta.title) || 'Kubectl Drift Report'
        : (activeMeta && activeMeta.title) || 'Helm Diff Report';

    const html = Exporter.generateStandaloneHtmlReport({
      mode: state.mode,
      title,
      tag: state.tag.trim(),
      selectedMs: state.selectedMs,
      exclusions: state.exclusions,
      meta: activeMeta || null,
      env1: state.env1,
      env2: state.env2,
      direction: state.direction,
      kindFilter: state.kindFilter,
      items
    });

    const stamp = new Date().toISOString().slice(0, 10).replace(/-/g, '');
    const safeTag = state.tag.trim().replace(/[^a-zA-Z0-9._-]+/g, '-').replace(/^-|-$/g, '');
    const scope = state.selectedMs === 'ALL' ? 'ALL' : state.selectedMs;
    const envSlug = ((activeMeta && activeMeta.environment) || 'cluster').replace(/[^a-zA-Z0-9._-]+/g, '-');
    const base = isEnv
      ? `EnvDiff-${state.env1.name}-vs-${state.env2.name}-${scope}`
      : isKubectl
        ? `KubectlDiff-${envSlug}-${scope}`
        : `HelmDiff-${envSlug}-${scope}`;
    const filename = `${base}${safeTag ? '-' + safeTag : ''}-${stamp}.html`;

    const blob = new Blob([html], { type: 'text/html;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1500);
  }

  // Event bindings
  tabCluster.addEventListener('click', () => setMode('helm-vs-cluster'));
  tabEnv.addEventListener('click', () => setMode('env-vs-env'));
  tabKubectl.addEventListener('click', () => setMode('kubectl-diff'));

  wireDropzone(clusterDropzone, loadClusterContent);
  wireDropzone(kubectlDropzone, loadKubectlContent);
  wireDropzone(envCombinedDropzone, loadCombinedEnvContent);

  clusterFileInput.addEventListener('change', (e) => {
    const file = e.target.files && e.target.files[0];
    if (file) readFileAndRun(file, loadClusterContent);
    e.target.value = '';
  });

  kubectlFileInput.addEventListener('change', (e) => {
    const file = e.target.files && e.target.files[0];
    if (file) readFileAndRun(file, loadKubectlContent);
    e.target.value = '';
  });

  kindFilter.addEventListener('change', (e) => {
    state.kindFilter = e.target.value;
    refreshMsDropdown();
    render();
  });

  directionSelect.addEventListener('change', (e) => {
    state.direction = e.target.value;
    refreshMsDropdown();
    render();
  });

  envCombinedInput.addEventListener('change', (e) => {
    const file = e.target.files && e.target.files[0];
    if (file) readFileAndRun(file, loadCombinedEnvContent);
    e.target.value = '';
  });

  env1FileInput.addEventListener('change', (e) => {
    const file = e.target.files && e.target.files[0];
    if (file) readFileAndRun(file, (name, text) => loadSingleEnvContent(1, name, text));
    e.target.value = '';
  });

  env2FileInput.addEventListener('change', (e) => {
    const file = e.target.files && e.target.files[0];
    if (file) readFileAndRun(file, (name, text) => loadSingleEnvContent(2, name, text));
    e.target.value = '';
  });

  swapEnvsBtn.addEventListener('click', () => {
    if (!state.env1 || !state.env2) return;
    const tmpEnv = state.env1;
    state.env1 = state.env2;
    state.env2 = tmpEnv;
    const tmpName = state.env1FileName;
    state.env1FileName = state.env2FileName;
    state.env2FileName = tmpName;
    env1FileLabel.textContent = `Env 1: ${state.env1.name}`;
    env2FileLabel.textContent = `Env 2: ${state.env2.name}`;
    refreshMsDropdown();
    render();
  });

  msSelect.addEventListener('change', (e) => {
    state.selectedMs = e.target.value;
    render();
  });

  statusFilter.addEventListener('change', (e) => {
    state.statusFilter = e.target.value;
    render();
  });

  tagInput.addEventListener('input', (e) => {
    state.tag = e.target.value;
    if (state.lastEvaluatedItems.length > 0 || state.clusterReport || (state.env1 && state.env2)) {
      render();
    }
  });

  searchInput.addEventListener('input', (e) => {
    state.searchQuery = e.target.value;
    render();
  });

  addExcludeBtn.addEventListener('click', () => {
    addExclusionTerms(excludeInput.value);
    excludeInput.value = '';
  });

  excludeInput.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' || e.key === ',') {
      e.preventDefault();
      addExclusionTerms(excludeInput.value);
      excludeInput.value = '';
    }
  });

  activeExclusionChips.addEventListener('click', (e) => {
    const btn = e.target.closest('button[data-remove-idx]');
    if (!btn) return;
    const idx = Number(btn.getAttribute('data-remove-idx'));
    if (!Number.isNaN(idx)) {
      state.exclusions.splice(idx, 1);
      renderExclusionChips();
      refreshMsDropdown();
      render();
    }
  });

  document.querySelectorAll('.preset-chip').forEach((btn) => {
    btn.addEventListener('click', () => {
      const param = btn.getAttribute('data-param');
      toggleExclusionTerm(param);
    });
  });

  clearExclusionsBtn.addEventListener('click', () => {
    state.exclusions = [];
    renderExclusionChips();
    refreshMsDropdown();
    render();
  });

  blockAwareToggle.addEventListener('change', (e) => {
    state.blockAware = e.target.checked;
    refreshMsDropdown();
    render();
  });

  compactViewToggle.addEventListener('change', (e) => {
    state.compact = e.target.checked;
    render();
  });

  themeToggleBtn.addEventListener('click', () => {
    const isLight = document.body.classList.toggle('light');
    themeToggleBtn.textContent = isLight ? 'Dark Theme' : 'Light Theme';
  });

  downloadHtmlBtn.addEventListener('click', downloadHtmlReport);

  // Init
  renderExclusionChips();
  loadWorkspaceFiles();
})();
