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
