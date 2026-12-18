const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');

const Engine = require('../public/diff-engine.js');
const Exporter = require('../public/html-exporter.js');
const { createServer } = require('../server.js');

const ROOT = path.resolve(__dirname, '..');

function runUnitTests() {
  // 1. Real report parsing & false-red fix
  const prodPath = path.join(ROOT, 'Diff-Prod-20261215.md');
  const prodContent = fs.readFileSync(prodPath, 'utf8');
  const report = Engine.parseHelmDiffReport(prodContent);

  assert.equal(report.mode, 'helm-vs-cluster');
  assert.equal(report.meta.environment, 'Prod-eastus2');
  assert.equal(report.meta.namespace, 'acm');
  assert.equal(report.microservices.length, 31, 'Should parse all 31 microservices including skipped reportservice');

  const accMgmt = report.microservices.find((m) => m.name === 'account-management');
  assert.ok(accMgmt, 'account-management should exist');
  const accEval = Engine.evaluateClusterMs(accMgmt, [], { blockAware: true, compact: true });
  assert.equal(accEval.removedCount, 0, 'YAML list items like "  - envFrom:" must NOT be counted as removed/red');
  assert.equal(accEval.addedCount, 0);
  assert.equal(accEval.status, 'clean');

  const addon = report.microservices.find((m) => m.name === 'addon-management');
  const addonEval = Engine.evaluateClusterMs(addon, [], { blockAware: true, compact: true });
  assert.equal(addonEval.status, 'changed');
  assert.equal(addonEval.addedCount, 1);
  assert.equal(addonEval.removedCount, 1);

  const reportSvc = report.microservices.find((m) => m.name === 'reportservice');
  assert.ok(reportSvc, 'Skipped reportservice should be captured');
  assert.equal(reportSvc.status, 'skipped');

  const auditSvc = report.microservices.find((m) => m.name === 'audit-log-service');
  assert.equal(auditSvc.status, 'error');

  // 2. Multi-parameter exclusion + YAML block-aware exclusion
  const patterns = Engine.compileExclusionPatterns(['JHIPSTER_CORS_ALLOWED_ORIGINS', 'resources']);
  const addonFiltered = Engine.evaluateClusterMs(addon, patterns, { blockAware: true, compact: true });
  assert.equal(addonFiltered.addedCount, 0);
  assert.equal(addonFiltered.removedCount, 0);
  assert.equal(addonFiltered.status, 'clean');
  assert.ok(addonFiltered.excludedCount > 2, 'Should exclude JHIPSTER_CORS_ALLOWED_ORIGINS and resources block');

  // 3. Env-vs-Env parsing & comparison
  const sampleEnvFile = `# Helm Environment Comparison Snapshot

## Environment Snapshot: dev1

- Date: 2026-12-17 12:00:00
- Environment: dev1
- Region: eastus2
- Kubernetes context: aks-dev1
- Namespace: acm
- Helm: v4.1.3
- Tag: sprint-42

### Microservice: billing

- Helm release: \`billing\`
- Status: \`deployed\`
- Revision: \`12\`
- Chart: \`billing-1.2.0\`

\`\`\`yaml
apiVersion: apps/v1
kind: Deployment
metadata:
  name: billing
  annotations:
    kubectl.kubernetes.io/restartedAt: "2026-12-10T10:00:00Z"
spec:
  replicas: 1
  template:
    spec:
      containers:
        - name: billing
          image: repo/billing:1.2.0
---
apiVersion: v1
kind: ConfigMap
metadata:
  name: billing-config
data:
  LOG_LEVEL: DEBUG
  FEATURE_X: "true"
\`\`\`

---

## Environment Snapshot: qa1

- Date: 2026-12-17 12:05:00
- Environment: qa1
- Region: eastus2
- Kubernetes context: aks-qa1
- Namespace: acm
- Helm: v4.1.3
- Tag: sprint-42

### Microservice: billing

- Helm release: \`billing\`
- Status: \`deployed\`
- Revision: \`15\`
- Chart: \`billing-1.2.1\`

\`\`\`yaml
apiVersion: apps/v1
kind: Deployment
metadata:
  name: billing
  annotations:
    kubectl.kubernetes.io/restartedAt: "2026-12-15T10:00:00Z"
spec:
  replicas: 2
  template:
    spec:
      containers:
        - name: billing
          image: repo/billing:1.2.1
---
apiVersion: v1
kind: ConfigMap
metadata:
  name: billing-config
data:
  LOG_LEVEL: INFO
  FEATURE_X: "true"
\`\`\`
`;

  const envs = Engine.parseEnvSnapshotFile(sampleEnvFile);
  assert.equal(envs.length, 2);
  assert.equal(envs[0].name, 'dev1');
  assert.equal(envs[1].name, 'qa1');

  const cmpNoFilter = Engine.evaluateEnvComparison(envs[0], envs[1], [], { blockAware: true, compact: true });
  assert.equal(cmpNoFilter.microservices.length, 1);
  assert.equal(cmpNoFilter.microservices[0].status, 'changed');
  // 3 changed lines in dev1 vs qa1: restartedAt, replicas, image, LOG_LEVEL => 4 removed, 4 added
  assert.equal(cmpNoFilter.microservices[0].addedCount, 4);
  assert.equal(cmpNoFilter.microservices[0].removedCount, 4);

  const envExcl = Engine.compileExclusionPatterns(['kubectl.kubernetes.io/restartedAt', 'image']);
  const cmpFiltered = Engine.evaluateEnvComparison(envs[0], envs[1], envExcl, { blockAware: true, compact: true });
  assert.equal(cmpFiltered.microservices[0].addedCount, 2);
  assert.equal(cmpFiltered.microservices[0].removedCount, 2);

  // 4. Standalone HTML Export
  const html = Exporter.generateStandaloneHtmlReport({
    mode: 'env-vs-env',
    title: 'Env Comparison: dev1 vs qa1',
    tag: 'release/24.12',
    selectedMs: 'ALL',
    exclusions: ['kubectl.kubernetes.io/restartedAt', 'image'],
    env1: envs[0],
    env2: envs[1],
    items: cmpFiltered.microservices
  });
  assert.ok(html.includes('<!DOCTYPE html>'));
  assert.ok(html.includes('Tag: release/24.12'));
  assert.ok(html.includes('kubectl.kubernetes.io/restartedAt'));
  assert.ok(html.includes('LOG_LEVEL: INFO'));

  // 5. Kubectl Drift Report parsing, fallback diffing, Kind filter, and direction flip
  const sampleKubectlReport = `# Kubectl Drift Report

- Date: 2026-12-17 16:10:00
- Environment: prod-eastus2
- Kubernetes context: aks-prod
- Namespace: acm
- Helm: v4.1.3
- Tag: hotfix-audit

## addon-management

- Helm release: \`addon-management\`

### Resource: ConfigMap / addon-management-config

- Kind: \`ConfigMap\`
- Name: \`addon-management-config\`
- Status: \`changed\`

\`\`\`diff
diff -u -N /tmp/LIVE /tmp/MERGED
--- /tmp/LIVE
+++ /tmp/MERGED
@@ -5,3 +5,3 @@
 data:
-  LOGGING_LEVEL_ROOT: DEBUG
+  LOGGING_LEVEL_ROOT: INFO
\`\`\`

### Resource: SecretProviderClass / azure-keyvault-addon-management

- Kind: \`SecretProviderClass\`
- Name: \`azure-keyvault-addon-management\`
- Status: \`unchanged\`

### Resource: Deployment / addon-management

- Kind: \`Deployment\`
- Name: \`addon-management\`
- Status: \`fallback-diff\`

> \`kubectl diff\` returned an API validation error; live \`kubectl get\` snapshot captured for comparison

#### Live Cluster YAML
\`\`\`yaml
apiVersion: apps/v1
kind: Deployment
spec:
  replicas: 3
\`\`\`

#### Helm Repo YAML
\`\`\`yaml
apiVersion: apps/v1
kind: Deployment
spec:
  replicas: 2
\`\`\`

### Resource: CronJob / addon-cleanup

- Kind: \`CronJob\`
- Name: \`addon-cleanup\`
- Status: \`cluster-only\`

#### Live Cluster YAML
\`\`\`yaml
apiVersion: batch/v1
kind: CronJob
metadata:
  name: addon-cleanup
\`\`\`
`;

  const kReport = Engine.parseKubectlDiffReport(sampleKubectlReport);
  assert.equal(kReport.mode, 'kubectl-diff');
  assert.deepEqual(kReport.kinds, ['ConfigMap', 'CronJob', 'Deployment', 'SecretProviderClass']);

  // Cluster -> Repo direction: manual cluster edits show as '+'
  const kClusterToRepo = Engine.evaluateKubectlMs(kReport.microservices[0], [], {
    blockAware: true,
    compact: true,
    direction: 'cluster-to-repo',
    kindFilter: 'ALL'
  });
  const cmRes = kClusterToRepo.resources.find((r) => r.kind === 'ConfigMap');
  assert.ok(cmRes.lines.some((l) => l.type === 'added' && l.text.includes('LOGGING_LEVEL_ROOT: DEBUG')));
  assert.ok(cmRes.lines.some((l) => l.type === 'removed' && l.text.includes('LOGGING_LEVEL_ROOT: INFO')));

  const depRes = kClusterToRepo.resources.find((r) => r.kind === 'Deployment');
  assert.ok(depRes.lines.some((l) => l.type === 'added' && l.text.includes('replicas: 3')));

  const cronRes = kClusterToRepo.resources.find((r) => r.kind === 'CronJob');
  assert.equal(cronRes.addedCount, 4);

  // Kind filter test
  const onlySpc = Engine.evaluateKubectlMs(kReport.microservices[0], [], {
    direction: 'cluster-to-repo',
    kindFilter: 'SecretProviderClass'
  });
  assert.equal(onlySpc.resources.length, 1);
  assert.equal(onlySpc.status, 'clean');

  // Exclusion test on LOGGING_LEVEL_ROOT
  const kExcl = Engine.compileExclusionPatterns(['LOGGING_LEVEL_ROOT', 'replicas']);
  const kFiltered = Engine.evaluateKubectlMs(kReport.microservices[0], kExcl, {
    direction: 'cluster-to-repo',
    kindFilter: 'Deployment'
  });
  assert.equal(kFiltered.addedCount, 0);
  assert.equal(kFiltered.removedCount, 0);

  const kHtml = Exporter.generateStandaloneHtmlReport({
    mode: 'kubectl-diff',
    title: kReport.meta.title,
    tag: 'hotfix-audit',
    selectedMs: 'addon-management',
    exclusions: ['LOGGING_LEVEL_ROOT'],
    meta: kReport.meta,
    direction: 'cluster-to-repo',
    kindFilter: 'ALL',
    items: [kClusterToRepo]
  });
  assert.ok(kHtml.includes('Helm Repo vs kubectl diff'));
  assert.ok(kHtml.includes('Cluster &rarr; Repo'));

  // 6. Kubectl Env-vs-Env snapshot parsing (- Source: kubectl) and Kind filter
  const kubectlEnvFile = `# Kubectl Environment Comparison Snapshot

## Environment Snapshot: dev1

- Date: 2026-12-18 12:00:00
- Source: kubectl
- Environment: dev1
- Region: eastus2
- Kubernetes context: aks-dev1
- Namespace: acm

### Microservice: billing

- Helm release: \`billing\`
- Status: \`live-kubectl\`
- Resources: \`2\`

\`\`\`yaml
apiVersion: v1
kind: ConfigMap
metadata:
  name: billing-config
data:
  LOG_LEVEL: DEBUG
---
apiVersion: secrets-store.csi.x-k8s.io/v1
kind: SecretProviderClass
metadata:
  name: azure-keyvault-billing
spec:
  provider: azure
\`\`\`

---

## Environment Snapshot: qa1

- Date: 2026-12-18 12:05:00
- Source: kubectl
- Environment: qa1
- Region: eastus2
- Kubernetes context: aks-qa1
- Namespace: acm

### Microservice: billing

- Helm release: \`billing\`
- Status: \`live-kubectl\`
- Resources: \`2\`

\`\`\`yaml
apiVersion: v1
kind: ConfigMap
metadata:
  name: billing-config
data:
  LOG_LEVEL: INFO
---
apiVersion: secrets-store.csi.x-k8s.io/v1
kind: SecretProviderClass
metadata:
  name: azure-keyvault-billing
spec:
  provider: azure
\`\`\`
`;

  const kEnvs = Engine.parseEnvSnapshotFile(kubectlEnvFile);
  assert.equal(kEnvs.length, 2);
  assert.equal(kEnvs[0].source, 'kubectl');
  assert.equal(kEnvs[1].source, 'kubectl');

  const kEnvAll = Engine.evaluateEnvComparison(kEnvs[0], kEnvs[1], [], { kindFilter: 'ALL' });
  assert.deepEqual(kEnvAll.kinds, ['ConfigMap', 'SecretProviderClass']);
  assert.equal(kEnvAll.microservices[0].addedCount, 1);
  assert.equal(kEnvAll.microservices[0].removedCount, 1);

  const kEnvOnlySpc = Engine.evaluateEnvComparison(kEnvs[0], kEnvs[1], [], { kindFilter: 'SecretProviderClass' });
  assert.equal(kEnvOnlySpc.microservices[0].status, 'clean');
  assert.equal(kEnvOnlySpc.microservices[0].resources.length, 1);

  const kEnvHtml = Exporter.generateStandaloneHtmlReport({
    mode: 'kubectl-env-vs-env',
    title: 'kubectl Env vs kubectl Env — dev1 vs qa1',
    tag: 'env-parity',
    selectedMs: 'ALL',
    exclusions: [],
    env1: kEnvs[0],
    env2: kEnvs[1],
    kindFilter: 'ConfigMap',
    items: kEnvAll.microservices
  });
  assert.ok(kEnvHtml.includes('kubectl Env vs kubectl Env'));
  assert.ok(kEnvHtml.includes('Live kubectl'));
  assert.ok(kEnvHtml.includes('Kind Filter:'));

  // 7. Side-by-Side diff pairing & HTML rendering
  const sbsRows = Engine.buildSideBySideRows([
    { type: 'context', text: '  data:' },
    { type: 'removed', text: '-   LOG_LEVEL: DEBUG' },
    { type: 'added', text: '+   LOG_LEVEL: INFO' },
    { type: 'added', text: '+   FEATURE_NEW: "true"' }
  ]);
  assert.equal(sbsRows.length, 3);
  assert.equal(sbsRows[0].left.type, 'context');
  assert.equal(sbsRows[1].left.type, 'removed');
  assert.equal(sbsRows[1].right.type, 'added');
  assert.equal(sbsRows[2].left.type, 'empty');
  assert.equal(sbsRows[2].right.type, 'added');

  const sbsHtml = Exporter.generateStandaloneHtmlReport({
    mode: 'kubectl-env-vs-env',
    title: 'kubectl Env vs kubectl Env — dev1 vs qa1',
    tag: 'sbs-check',
    selectedMs: 'ALL',
    exclusions: [],
    env1: kEnvs[0],
    env2: kEnvs[1],
    viewLayout: 'side-by-side',
    items: kEnvAll.microservices
  });
  assert.ok(sbsHtml.includes('class="sbs-table"'));
  assert.ok(sbsHtml.includes('Env 1 (-): dev1'));
  assert.ok(sbsHtml.includes('Env 2 (+): qa1'));

  // 8. YAML block-path exclusion (metadata.annotations vs spec.template.metadata.annotations)
  const yamlBlockLines = [
    'apiVersion: apps/v1',
    'kind: Deployment',
    'metadata:',
    '  name: demo',
    '  annotations:',
    '    change-cause: old',
    'spec:',
    '  template:',
    '    metadata:',
    '      annotations:',
    '        keep-me: "yes"',
    '    spec:',
    '      containers:',
    '        - name: app',
    '          env:',
    '            - name: TZ',
    '              value: UTC',
    '            - name: PORT',
    '              value: "8080"'
  ];
  const pathPatterns = Engine.compileExclusionPatterns(['metadata.annotations', 'TZ']);
  // Note: 'metadata.annotations' matches both metadata.annotations and spec.template.metadata.annotations if suffix matches!
  // Let's verify exact path matching: 'spec.template.metadata.annotations' only excludes pod template annotations.
  const podOnlyPatterns = Engine.compileExclusionPatterns(['spec.template.metadata.annotations', 'TZ']);
  const blockFiltered = Engine.filterLinesWithExclusions(yamlBlockLines, podOnlyPatterns, {
    blockAware: true,
    isDiffFormat: false
  });
  const blockText = blockFiltered.lines.join('\n');
  assert.ok(blockText.includes('change-cause: old'), 'Top-level metadata.annotations should remain');
  assert.ok(!blockText.includes('keep-me: "yes"'), 'spec.template.metadata.annotations block should be excluded');
  assert.ok(!blockText.includes('value: UTC'), 'List item child value: UTC under - name: TZ should be excluded');
  assert.ok(blockText.includes('value: "8080"'), 'Sibling list item PORT should remain');
  void pathPatterns;

  // 9. Quote-only diff suppression ("..." vs '...' vs unquoted)
  const quoteDiffInput = [
    { type: 'removed', text: '-   SERVER_PORT: 8070' },
    { type: 'removed', text: "-   JHIPSTER_CORS_ALLOWED_HEADERS: '*'" },
    { type: 'removed', text: '-   LOG_LEVEL: "DEBUG"' },
    { type: 'added', text: '+   SERVER_PORT: "8070"' },
    { type: 'added', text: '+   JHIPSTER_CORS_ALLOWED_HEADERS: "*"' },
    { type: 'added', text: "+   LOG_LEVEL: 'INFO'" }
  ];
  const qSuppressed = Engine.suppressQuoteOnlyDiffs(quoteDiffInput);
  assert.equal(qSuppressed.suppressedCount, 2);
  assert.equal(qSuppressed.lines.filter((l) => l.type === 'added' || l.type === 'removed').length, 2);
  assert.ok(qSuppressed.lines.some((l) => l.type === 'removed' && l.text.includes('LOG_LEVEL: "DEBUG"')));
  assert.ok(qSuppressed.lines.some((l) => l.type === 'added' && l.text.includes("LOG_LEVEL: 'INFO'")));

  // Test per-MS ignoreQuotesMap in evaluateEnvComparison
  const quoteEnv1 = {
    name: 'dev1',
    microservices: {
      svcA: { name: 'svcA', release: 'svcA', status: 'deployed', manifestText: 'apiVersion: v1\nkind: ConfigMap\nmetadata:\n  name: a\ndata:\n  PORT: 8080' },
      svcB: { name: 'svcB', release: 'svcB', status: 'deployed', manifestText: 'apiVersion: v1\nkind: ConfigMap\nmetadata:\n  name: b\ndata:\n  PORT: 9090' }
    }
  };
  const quoteEnv2 = {
    name: 'qa1',
    microservices: {
      svcA: { name: 'svcA', release: 'svcA', status: 'deployed', manifestText: 'apiVersion: v1\nkind: ConfigMap\nmetadata:\n  name: a\ndata:\n  PORT: "8080"' },
      svcB: { name: 'svcB', release: 'svcB', status: 'deployed', manifestText: 'apiVersion: v1\nkind: ConfigMap\nmetadata:\n  name: b\ndata:\n  PORT: \'9090\'' }
    }
  };
  const cmpQuotePerMs = Engine.evaluateEnvComparison(quoteEnv1, quoteEnv2, [], {
    ignoreQuotesMap: { svcA: true }
  });
  const resSvcA = cmpQuotePerMs.microservices.find((m) => m.name === 'svcA');
  const resSvcB = cmpQuotePerMs.microservices.find((m) => m.name === 'svcB');
  assert.equal(resSvcA.status, 'clean');
  assert.equal(resSvcA.quoteIgnoredCount, 1);
  assert.equal(resSvcB.status, 'changed');
  assert.equal(resSvcB.quoteIgnoredCount, 0);

  // 10. Side-by-Side column split preserved in HTML export
  const sbsResizedHtml = Exporter.generateStandaloneHtmlReport({
    mode: 'kubectl-env-vs-env',
    title: 'Resized SBS',
    tag: '',
    selectedMs: 'ALL',
    exclusions: [],
    env1: kEnvs[0],
    env2: kEnvs[1],
    viewLayout: 'side-by-side',
    sbsLeftPct: 65,
    items: kEnvAll.microservices
  });
  assert.ok(sbsResizedHtml.includes('--sbs-left-pct: 65%'));
  assert.ok(sbsResizedHtml.includes('class="sbs-resizer"'));

  // 11. ConfigMap key-order canonicalizer & cross-position suppression (mirrors acc-mgmt-config screenshot)
  const cmFallbackReport = `# Kubectl Drift Report

- Environment: prod-eastus2

## account-management

- Helm release: \`acc-mgmt\`

### Resource: ConfigMap / acc-mgmt-config

- Kind: \`ConfigMap\`
- Name: \`acc-mgmt-config\`
- Status: \`fallback-diff\`

#### Live Cluster YAML
\`\`\`yaml
apiVersion: v1
data:
  _JAVA_OPTIONS: -Dspring.liquibase.enabled=true -Dhttps.proxyHost=10.3.2.4
    -Dhttp.proxyHost=10.3.2.4
  APM_SERVER_URL: ""
  JHIPSTER_CORS_ALLOW_CREDENTIALS: "false"
  JHIPSTER_CORS_ALLOWED_HEADERS: '*'
kind: ConfigMap
metadata:
  name: acc-mgmt-config
  namespace: acm
\`\`\`

#### Helm Repo YAML
\`\`\`yaml
# Source: account-management/templates/configmap.yaml
apiVersion: v1
kind: ConfigMap
metadata:
  namespace: acm
  name: acc-mgmt-config
data:
  APM_SERVER_URL: ""
  JHIPSTER_CORS_ALLOWED_HEADERS: "*"
  JHIPSTER_CORS_ALLOW_CREDENTIALS: "false"
  _JAVA_OPTIONS: "-Dspring.liquibase.enabled=true -Dhttps.proxyHost=10.3.2.4 -Dhttp.proxyHost=10.3.2.4"
\`\`\`
`;

  const cmParsed = Engine.parseKubectlDiffReport(cmFallbackReport);
  const cmRawEval = Engine.evaluateKubectlMs(cmParsed.microservices[0], [], {
    direction: 'cluster-to-repo',
    ignoreConfigMapOrder: false,
    ignoreQuotes: false
  });
  assert.equal(cmRawEval.status, 'changed');
  assert.equal(cmRawEval.resources[0].isConfigMap, true);

  const cmCleanEval = Engine.evaluateKubectlMs(cmParsed.microservices[0], [], {
    direction: 'cluster-to-repo',
    ignoreConfigMapOrder: true,
    ignoreQuotes: true
  });
  assert.equal(cmCleanEval.status, 'clean');
  assert.equal(cmCleanEval.addedCount, 0);
  assert.equal(cmCleanEval.removedCount, 0);

  // Pre-diffed moved entries in ConfigMap
  const movedLines = [
    { type: 'removed', text: '-   KEY_A: "1"' },
    { type: 'context', text: '    KEY_B: "2"' },
    { type: 'added', text: "+   KEY_A: '1'" }
  ];
  const movedRes = Engine.suppressReorderedDiffEntries(movedLines, { ignoreQuotes: true });
  assert.equal(movedRes.reorderedCount, 1);
  assert.equal(movedRes.lines.filter((l) => l.type === 'added' || l.type === 'removed').length, 0);

  // 12. Generalized key-order ignoring on ALL sub-files (Deployment, Service) + global ignoreQuotes
  const deployEnv1 = {
    name: 'dev1',
    microservices: {
      api: {
        name: 'api',
        release: 'api',
        status: 'deployed',
        manifestText: `apiVersion: apps/v1
kind: Deployment
metadata:
  name: api
  namespace: acm
spec:
  replicas: 2
  template:
    spec:
      containers:
        - name: api
          ports:
            - containerPort: 8000
              protocol: TCP
          resources:
            limits:
              cpu: "2"
              memory: 2Gi
---
apiVersion: v1
kind: Service
metadata:
  name: api-svc
spec:
  type: ClusterIP
  ports:
    - port: 8000
      protocol: TCP`
      }
    }
  };
  const deployEnv2 = {
    name: 'qa1',
    microservices: {
      api: {
        name: 'api',
        release: 'api',
        status: 'deployed',
        manifestText: `kind: Deployment
apiVersion: apps/v1
spec:
  template:
    spec:
      containers:
        - ports:
            - protocol: TCP
              containerPort: 8000
          resources:
            limits:
              memory: 2Gi
              cpu: 2
          name: api
  replicas: "2"
metadata:
  namespace: acm
  name: api
---
kind: Service
apiVersion: v1
metadata:
  name: api-svc
spec:
  ports:
    - protocol: TCP
      port: 8000
  type: ClusterIP`
      }
    }
  };

  const rawDeployCmp = Engine.evaluateEnvComparison(deployEnv1, deployEnv2, [], {
    ignoreKeyOrder: false,
    ignoreQuotes: false
  });
  assert.equal(rawDeployCmp.microservices[0].status, 'changed');

  const globalCleanCmp = Engine.evaluateEnvComparison(deployEnv1, deployEnv2, [], {
    ignoreKeyOrder: true,
    ignoreQuotes: true
  });
  assert.equal(globalCleanCmp.microservices[0].status, 'clean');
  assert.equal(globalCleanCmp.microservices[0].addedCount, 0);
  assert.equal(globalCleanCmp.microservices[0].removedCount, 0);
  assert.ok(globalCleanCmp.microservices[0].resources.every((r) => r.ignoreKeyOrder === true));

  const cardHtml = Exporter.renderResourceCardHtml(globalCleanCmp.microservices[0].resources[0], {
    showInteractiveControls: true
  });
  assert.ok(cardHtml.includes('data-res-order-key='));
  assert.ok(cardHtml.includes('Key Order Ignored'));

  console.log('Unit tests passed!');
}

async function runServerTests() {
  const server = createServer();
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();

  function get(urlPath) {
    return new Promise((resolve, reject) => {
      http.get(`http://127.0.0.1:${port}${urlPath}`, (res) => {
        let data = '';
        res.on('data', (chunk) => { data += chunk; });
        res.on('end', () => resolve({ status: res.statusCode, body: data }));
      }).on('error', reject);
    });
  }

  try {
    const health = await get('/api/health');
    assert.equal(health.status, 200);
    assert.equal(JSON.parse(health.body).ok, true);

    const filesResp = await get('/api/workspace-files');
    assert.equal(filesResp.status, 200);
    const filesJson = JSON.parse(filesResp.body);
    assert.ok(filesJson.files.some((f) => f.name === 'Diff-Prod-20261215.md'));

    const loadResp = await get('/api/workspace-file?name=Diff-Prod-20261215.md');
    assert.equal(loadResp.status, 200);
    assert.ok(JSON.parse(loadResp.body).content.includes('## account-management'));

    const badResp = await get('/api/workspace-file?name=..%2Fhelm-diff%201.ps1');
    assert.equal(badResp.status, 400);

    const indexResp = await get('/');
    assert.equal(indexResp.status, 200);
    assert.ok(indexResp.body.includes('Helm Diff UI'));

    console.log('Server HTTP tests passed!');
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

runUnitTests();
runServerTests().catch((err) => {
  console.error(err);
  process.exit(1);
});
