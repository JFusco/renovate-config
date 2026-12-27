import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { engine, resolveCandidate } from '../scripts/renovate-engine.mjs';

const { applyPackageRules } = await engine('util/package-rules/index.js');
const { mergeChildConfig } = await engine('config/utils.js');
const { getConfig: getDefaultConfig } = await engine('config/defaults.js');
const read = file => JSON.parse(fs.readFileSync(new URL(`../${file}`, import.meta.url), 'utf8'));
const standard = await resolveCandidate(read('standard.json'));
const maintenance = await resolveCandidate(read('maintenance.json'));
async function effective(base, depName, updateType, manager = 'npm') {
  return applyPackageRules({ ...base, depName, packageName: depName, updateType, manager, datasource: manager === 'npm' ? 'npm' : 'github-tags' });
}

test('outside the Office list first-party majors and patches bypass delays within the same ten-slot capacity', async () => {
  for (const name of ['accessibility-standards', 'cms-field-vocabulary', 'ui-design-brain', '@verndale/ui-design-brain']) {
    for (const type of ['major', 'patch']) {
      const rule = await effective(standard, name, type);
      assert.deepEqual(rule.schedule, []);
      assert.equal(rule.minimumReleaseAge, null);
      assert.equal(rule.dependencyDashboardApproval, false);
      assert.equal(rule.groupName, null);
      assert.equal(rule.prPriority, 10);
      assert.equal(rule.prHourlyLimit, 0);
      assert.equal(rule.prConcurrentLimit, 10);
      assert.equal(rule.branchConcurrentLimit, 10);
      assert.equal(rule.automerge, false);
    }
  }
});

test('Office repositories with pnpm 11 or newer wait for first-party npm updates', async () => {
  const repositories = ['accessibility-standards', 'brain', 'cms-field-vocabulary', 'the-office', 'ui-design-brain'];
  for (const repository of repositories) {
    for (const pnpm of ['11.29.0', '12.26.0']) {
      for (const updateType of ['major', 'minor', 'patch']) {
        const rule = await applyPackageRules({
          ...maintenance,
          repository: `JFusco/${repository}`,
          extractedConstraints: { pnpm },
          manager: 'npm',
          datasource: 'npm',
          packageName: 'ui-design-brain',
          updateType,
        }, 'update-type');
        assert.equal(rule.minimumReleaseAge, updateType === 'major' && repository !== 'the-office' ? '14 days' : '1 day');
        assert.equal(rule.internalChecksFilter, 'strict');
        assert.equal(rule.minimumReleaseAgeBehaviour, 'timestamp-required');
        assert.deepEqual(rule.schedule, []);
        assert.equal(rule.dependencyDashboardApproval, false);
        assert.equal(rule.commitMessageSuffix, '[skip release]');
      }
    }
  }

  for (const [repository, pnpm, packageName, updateType, expectedAge] of [
    ['JFusco/brain', '10.34.9', 'ui-design-brain', 'patch', null],
    ['JFusco/brain', '11.x || 10.x', 'ui-design-brain', 'patch', null],
    ['JFusco/lattice', '12.26.0', 'ui-design-brain', 'patch', null],
    ['JFusco/the-office', undefined, 'ui-design-brain', 'patch', null],
    ['JFusco/the-office', '12.26.0', 'ui-design-brain', 'pin', null],
    ['JFusco/the-office', '12.26.0', 'third-party', 'patch', '7 days'],
  ]) {
    const rule = await applyPackageRules({
      ...standard, repository, extractedConstraints: { pnpm }, manager: 'npm',
      datasource: 'npm', packageName, updateType,
    }, 'update-type');
    assert.equal(rule.minimumReleaseAge, expectedAge);
  }
});

test('ordinary versions age; majors require approval; digest/pins are scheduled without age claims', async () => {
  for (const manager of ['npm', 'github-actions']) {
    for (const type of ['major', 'minor', 'patch', 'pin', 'pinDigest', 'digest', 'rollback', 'replacement']) {
      const rule = await effective(standard, 'third-party', type, manager);
      assert.deepEqual(rule.schedule, ['* * * * 1']);
      assert.equal(rule.minimumReleaseAgeBehaviour, 'timestamp-required');
      if (['major', 'minor', 'patch'].includes(type)) assert.equal(rule.minimumReleaseAge, '7 days');
      else assert.equal(rule.minimumReleaseAge ?? null, null);
      if (['major', 'rollback', 'replacement'].includes(type)) {
        assert.equal(rule.groupName, null);
        assert.equal(rule.dependencyDashboardApproval, true);
      } else assert.ok(rule.groupName);
    }
  }
  assert.equal(standard['github-actions'].pinDigests, true);
});

test('only publishers inherit release markers; Dependabot owns live security production', async () => {
  assert.equal(standard.commitMessageSuffix, undefined);
  assert.equal(maintenance.commitMessageSuffix, '[skip release]');
  assert.equal(maintenance.rangeStrategy, 'pin');
  for (const config of [standard, maintenance]) {
    assert.equal(config.vulnerabilityAlerts.enabled, false);
    assert.equal(config.osvVulnerabilityAlerts, false);
    // The pinned engine applies vulnerabilityAlerts as force; exercise that final override.
    const ordinary = await effective(config, 'third-party', 'major');
    const security = mergeChildConfig(ordinary, { ...config.vulnerabilityAlerts, enabled: true });
    assert.deepEqual(security.schedule, []);
    assert.equal(security.minimumReleaseAge, null);
    assert.equal(security.dependencyDashboardApproval, false);
    assert.equal(security.groupName, null);
    assert.equal(security.prCreation, 'immediate');
    assert.equal(security.automerge, false);
  }
  assert.equal(maintenance.vulnerabilityAlerts.commitMessageSuffix, '[SECURITY] [skip release]');
});

test('publisher pins preserve runtime compatibility ranges while still pinning dependencies', async () => {
  for (const depType of ['engines', 'dependencies', 'devDependencies']) {
    const rule = await applyPackageRules({ ...maintenance, manager: 'npm', depName: 'node', packageName: 'node', depType,
      datasource: 'node-version', currentValue: '>=24.14.0', updateType: 'major' });
    assert.equal(rule.rangeStrategy, depType === 'engines' ? 'widen' : 'pin');
    assert.equal(rule.dependencyDashboardApproval, true);
    assert.equal(rule.minimumReleaseAge, '7 days');
    assert.equal(rule.commitMessageSuffix, '[skip release]');
    if (depType === 'engines') {
      const { getRangeStrategy } = await engine('modules/manager/npm/range.js');
      const { api } = await engine('modules/versioning/node/index.js');
      const strategy = getRangeStrategy({ ...rule, depType, currentValue: '>=24.14.0' });
      const next = api.getNewValue({ currentValue: '>=24.14.0', rangeStrategy: strategy, currentVersion: '24.14.0', newVersion: '26.13.0' });
      assert.equal(next, '>=24.14.0');
      const caretStrategy = getRangeStrategy({ ...rule, depType, currentValue: '^24.14.0' });
      const widened = api.getNewValue({ currentValue: '^24.14.0', rangeStrategy: caretStrategy, currentVersion: '24.14.0', newVersion: '26.13.0' });
      assert.equal(widened, '^24.14.0 || ^26.0.0');
      assert.equal(api.matches('24.14.0', widened), true);
      // A separately approved major adds compatibility without dropping the existing runtime.
    }
  }
});

test('legacy default remains an independent npm-only first-party allowlist', async () => {
  const legacy = await resolveCandidate(read('default.json'));
  assert.deepEqual(legacy.enabledManagers, ['npm']);
  assert.equal((await effective(legacy, 'third-party', 'patch')).enabled, false);
  assert.equal((await effective(legacy, 'ui-design-brain', 'major')).enabled, true);
});

test('declared consumer samples preserve owned coverage and exclusions', async () => {
  const fixtures = read('tests/fixtures/consumers.json');
  assert.deepEqual(read('renovate.json'), fixtures['renovate-config']);
  assert.deepEqual(fixtures['accessibility-standards']?.extends,
    ['github>JFusco/renovate-config:maintenance'], 'Accessibility Standards publisher preset');
  assert.deepEqual(fixtures['module-catalog']?.extends,
    ['github>JFusco/renovate-config:maintenance'], 'Module Catalog publisher preset');
  assert.deepEqual(fixtures['project-memory']?.extends,
    ['github>JFusco/renovate-config:standard'], 'Project Memory consumer preset');
  assert.deepEqual(fixtures['context-wiki']?.extends,
    ['github>JFusco/renovate-config:standard'], 'Context Wiki consumer preset');
  assert.deepEqual(fixtures['brain-ui']?.extends,
    ['github>JFusco/renovate-config:standard'], 'Brain UI consumer preset');
  assert.deepEqual(fixtures.lattice?.extends,
    ['github>JFusco/renovate-config:standard'], 'Lattice consumer preset');
  for (const [name, config] of Object.entries(fixtures)) {
    const resolved = await resolveCandidate(config);
    assert.equal(resolved.automerge, false, name);
    assert.equal(resolved.vulnerabilityAlerts.enabled, false, name);
    assert.equal(resolved.osvVulnerabilityAlerts, false, name);
    if (name === 'module-catalog') {
      assert.deepEqual(resolved.enabledManagers, ['npm', 'github-actions']);
      assert.equal(resolved.rangeStrategy, 'pin');
      assert.equal(resolved.commitMessageSuffix, '[skip release]');
    }
    if (name === 'lattice' || name === 'project-memory' || name === 'brain-ui' || name === 'context-wiki') {
      assert.deepEqual(resolved.enabledManagers, ['npm', 'github-actions']);
      assert.equal(resolved.commitMessageSuffix, undefined);
    }
    if (name === 'ai-orchestration') {
      assert.equal(resolved.lockFileMaintenance.enabled, false);
      assert.deepEqual(resolved.ignoreDeps, ['@verndale/accessibility-standards', '@verndale/ui-design-brain', '@optimizely/cms-sdk']);
    } else {
      assert.equal(resolved.lockFileMaintenance.enabled, true, name);
      assert.deepEqual(resolved.lockFileMaintenance.schedule, ['* * * * 1'], name);
    }
    if (name === 'migrator') {
      assert.ok(resolved.ignorePaths.includes('templates/**'));
      assert.ok(resolved.enabledManagers.includes('pip_requirements'));
      for (const dep of ['xlsx', '@optimizely/cms-cli', '@optimizely/cms-sdk']) assert.ok(resolved.ignoreDeps.includes(dep));
    }
  }
  assert.deepEqual(getDefaultConfig().ignorePaths.filter(x => !fixtures.migrator.ignorePaths.includes(x)), []);
});

test('the pinned managers extract nested npm manifests, tooling requirements and reusable workflow pins', async () => {
  const os = await import('node:os');
  const { GlobalConfig } = await engine('config/global.js');
  const { filterIgnoredFiles, getMatchingFiles } = await engine('workers/repository/extract/file-match.js');
  const npm = await engine('modules/manager/npm/extract/index.js');
  const actions = await engine('modules/manager/github-actions/extract.js');
  const pip = await engine('modules/manager/pip_requirements/extract.js');
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'pin-courier-extract-'));
  GlobalConfig.set({ localDir: temp });
  try {
    const manifests = ['package.json', 'web/brain/package.json', 'apps/companion/package.json', 'ui/package.json'];
    for (const file of manifests) {
      const content = JSON.stringify({ name: 'fixture', dependencies: { 'ui-design-brain': '1.0.0' } });
      fs.mkdirSync(path.dirname(path.join(temp, file)), { recursive: true });
      fs.writeFileSync(path.join(temp, file), content);
      const extracted = await npm.extractPackageFile(content, file, {});
      assert.ok(extracted.deps.some(dep => dep.depName === 'ui-design-brain'), file);
    }
    const packageFile = 'package.json';
    const hash = 'a'.repeat(128);
    for (const [toolchain, expectedAge] of [
      [{ packageManager: `pnpm@11.29.0+sha512.${hash}` }, '1 day'],
      [{ packageManager: 'pnpm@10.34.9' }, null],
      [{ engines: { pnpm: '11.x || 10.x' } }, null],
      [{}, null],
    ]) {
      const content = JSON.stringify({
        name: 'fixture',
        ...toolchain,
        dependencies: { 'ui-design-brain': '1.0.0' },
      });
      fs.writeFileSync(path.join(temp, packageFile), content);
      const extracted = await npm.extractPackageFile(content, packageFile, {});
      const dependency = extracted.deps.find(dep => dep.depName === 'ui-design-brain');
      assert.ok(dependency);
      const policy = await applyPackageRules({
        ...standard,
        ...dependency,
        packageName: dependency.depName,
        repository: 'JFusco/the-office',
        manager: 'npm',
        updateType: 'patch',
        constraints: { pnpm: expectedAge ? '10.34.9' : '12.26.0' },
        extractedConstraints: extracted.extractedConstraints,
      }, 'update-type');
      assert.equal(policy.minimumReleaseAge, expectedAge, JSON.stringify(toolchain));
    }
    const fixtures = read('tests/fixtures/consumers.json');
    assert.deepEqual(filterIgnoredFiles(['package.json', 'templates/site/package.json', 'templates/site/pnpm-lock.yaml', 'templates/site/.github/workflows/ci.yml'], fixtures.migrator.ignorePaths), ['package.json']);
    const { getManagerConfig } = await engine('config/index.js');
    const migrator = mergeChildConfig(getDefaultConfig(), await resolveCandidate(fixtures.migrator));
    const pipConfig = getManagerConfig(migrator, 'pip_requirements');
    assert.deepEqual(getMatchingFiles(pipConfig, ['requirements-tooling.txt', 'requirements.txt', 'nested/requirements.txt', 'templates/site/requirements.txt']),
      ['nested/requirements.txt', 'requirements-tooling.txt', 'requirements.txt']);
    for (const file of ['requirements.txt', 'nested/requirements.txt']) {
      const dep = await applyPackageRules({ ...pipConfig, packageFile: file, depName: 'graphifyy' });
      assert.equal(dep.enabled, false, file);
    }
    assert.equal((await applyPackageRules({ ...pipConfig, packageFile: 'requirements-tooling.txt', depName: 'graphifyy' })).enabled, true);
    assert.ok(pip.extractPackageFile('graphifyy[sql]==0.9.36\n').deps.some(dep => dep.depName === 'graphifyy'));
    const workflow = `name: Fixture\non: workflow_dispatch\njobs:\n  run:\n    uses: JFusco/renovate-config/.github/workflows/renovate-run.yml@${'a'.repeat(40)} # v1.0.0\n`;
    const extracted = await actions.extractPackageFile(workflow, '.github/workflows/renovate.yml', {});
    assert.ok(extracted.deps.some(dep => dep.depName === 'JFusco/renovate-config' && dep.currentDigest === 'a'.repeat(40)));
  } finally { fs.rmSync(temp, { recursive: true, force: true }); }
});

test('workspace overrides avoid unfiltered pins while publisher dependencies stay pinned', async () => {
  const { getRangeStrategy } = await engine('modules/manager/npm/range.js');
  const { api } = await engine('modules/versioning/npm/index.js');
  const { filterInternalChecks } = await engine('workers/repository/process/lookup/filter-checks.js');
  for (const depName of ['@tufjs/models>minimatch', '@tufjs/models@4>minimatch', 'minimatch@>=7.4.0 <11.0.8']) {
    const config = mergeChildConfig(getDefaultConfig(), maintenance);
    const input = { ...config, depName, packageName: 'minimatch', manager: 'npm', datasource: 'npm',
      depType: 'pnpm-workspace.overrides', currentValue: '^11.0.8', currentVersion: '11.0.13' };
    const rule = await applyPackageRules(input);
    assert.equal(getRangeStrategy(rule), 'replace');
    assert.equal(api.getNewValue({ ...rule, currentValue: '11.0.13', newVersion: '11.0.20' }), '11.0.20');
    const recent = { version: '11.0.20', releaseTimestamp: new Date(Date.now() - 3600000).toISOString() };
    const mature = { version: '11.0.19', releaseTimestamp: new Date(Date.now() - 10 * 86400000).toISOString() };
    const pending = await filterInternalChecks(rule, api, 'patch', [recent]);
    assert.equal(pending.pendingChecks, true);
    const eligible = await filterInternalChecks(rule, api, 'patch', [mature, recent]);
    assert.equal(eligible.pendingChecks, false);
    assert.equal(eligible.release.version, mature.version);
    assert.equal(getRangeStrategy(await applyPackageRules({ ...input, depType: 'dependencies' })), 'pin');
  }
});
