import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import { engine, resolveCandidate } from '../scripts/renovate-engine.mjs';

const { applyPackageRules } = await engine('util/package-rules/index.js');
const { mergeChildConfig } = await engine('config/utils.js');
const { getConfig } = await engine('config/defaults.js');
const { filterVersions } = await engine('workers/repository/process/lookup/filter.js');
const { filterInternalChecks } = await engine('workers/repository/process/lookup/filter-checks.js');
const { api } = await engine('modules/versioning/npm/index.js');
const { getPrNotes } = await engine('workers/repository/update/pr/body/notes.js');
const read = file => JSON.parse(fs.readFileSync(new URL('../' + file, import.meta.url)));
const consumers = read('tests/fixtures/consumers.json');
const name = '@jfusco/brain-ui';
const paths = { brain: 'web/brain/package.json', 'project-memory': 'package.json' };
const hoursAgo = hours => new Date(Date.now() - hours * 3600000).toISOString();

for (const [app, packageFile] of Object.entries(paths)) {
  const repository = 'JFusco/' + app;
  const base = mergeChildConfig(getConfig(), await resolveCandidate(consumers[app]));
  const hold = {
    matchRepositories: [repository], matchManagers: ['npm'], matchPackageNames: [name], enabled: false,
  };
  const rules = base.packageRules;
  const input = {
    ...base, repository, packageFile, manager: 'npm', datasource: 'npm', depType: 'devDependencies',
    depName: name, packageName: name, currentValue: '0.2.0', currentVersion: '0.2.0', versioning: 'npm',
  };
  const apply = (packageRules, updateType, extra = {}) =>
    applyPackageRules({ ...input, packageRules, updateType, ...extra }, updateType ? 'update-type' : 'package');
  const other = Object.keys(paths).find(key => key !== app);
  test(app + ' receives proposals and can be paused independently', async () => {
    const refresh = await apply(base.packageRules, 'lockFileMaintenance', { depName: undefined, packageName: undefined });
    assert.equal(refresh.lockFileMaintenance.enabled, true);
    assert.equal(refresh.enabled, true);
    const paused = [...base.packageRules, hold];
    for (const type of [undefined, 'patch', 'minor', 'major']) {
      assert.equal((await apply(base.packageRules, type)).enabled, true);
      assert.equal((await apply(paused, type)).enabled, false);
      const alternative = { repository: 'JFusco/' + other, packageFile: paths[other] };
      assert.equal((await apply(paused, type, alternative)).enabled, true);
    }
  });

  test(app + ' eligible proposals use exact pins and keep Office major evidence', async () => {
    const pre = await apply(rules);
    assert.equal(pre.rangeStrategy, 'pin');
    assert.equal(pre.internalChecksFilter, 'strict');
    assert.equal(pre.rollbackPrs, false);
    assert.equal(pre.minimumReleaseAge, null);
    assert.match(pre.prBodyNotes.join(' '), /compatibility review.*0[.]x/);
    for (const [type, version] of [['patch', '0.2.1'], ['minor', '0.3.0'], ['major', '1.0.0']]) {
      const config = await apply(rules, type);
      assert.equal(config.minimumReleaseAge, type === 'major' ? '14 days' : null);
      assert.equal(config.enabled, true);
      assert.equal(config.automerge, false);
      const notes = getPrNotes({ upgrades: [{ ...config, newValue: version }] });
      const entry = 'Brain UI adoption from 0.2.0 to ' + version + '.';
      assert.equal(notes.split(entry).length, 2, notes);
      assert.equal(config.groupName, null);
      assert.deepEqual(config.schedule, []);
      assert.equal(config.dependencyDashboardApproval, false);
      if (type === 'major') {
        assert.equal(config.minimumReleaseAgeBehaviour, 'timestamp-required');
        assert.equal(config.additionalBranchPrefix, 'office-major-');
        assert.equal(config.commitBody, 'Office-Update-Type: major');
      }
      // Only majors wait for fourteen days plus the engine's 30-minute buffer.
      const ages = type === 'major'
        ? [[null, true], [336, true], [336.5 - 1 / 60, true], [336.5 + 1 / 60, false]]
        : [[null, false], [0, false]];
      for (const [age, pending] of ages) {
        const release = { version, releaseTimestamp: age === null ? null : hoursAgo(age) };
        const result = await filterInternalChecks(pre, api, type, [release]);
        assert.equal(result.pendingChecks, pending, type + ' age ' + age);
        if (!pending) assert.equal(result.release?.version, version);
      }
    }
    for (const type of ['pin', 'pinDigest', 'digest', 'rollback', 'replacement', 'lockFileMaintenance']) {
      assert.equal((await apply(rules, type)).enabled, false);
    }
  });

  test(app + ' release selection excludes placeholders, previews and deprecated candidates', async () => {
    const pre = await apply(rules);
    const versions = ['0.2.0', '0.2.1', '0.3.0', '0.3.1-beta.1', '0.4.0', '1.0.0-rc.1'];
    const releases = versions.map(version => ({ version, isDeprecated: version === '0.4.0' }));
    assert.deepEqual(filterVersions(pre, '0.2.0', '0.4.0', releases, api).map(r => r.version), ['0.2.1', '0.3.0']);
    assert.deepEqual(filterVersions(pre, '0.0.0-alpha', '0.0.0', [{ version: '0.0.0' }], api), []);
    const result = await filterInternalChecks(pre, api, 'non-major',
      [{ version: '0.2.1', releaseTimestamp: hoursAgo(26) }, { version: '0.3.0', releaseTimestamp: hoursAgo(1) }]);
    assert.equal(result.release.version, '0.3.0');
    assert.equal(result.pendingChecks, false);
  });

  test(app + ' keeps other manifests ineligible and preserves unrelated settings', async () => {
    const lowercase = { repository: repository.toLowerCase() };
    assert.equal((await apply(base.packageRules, 'minor', lowercase)).enabled, true);
    const misplaced = await apply(rules, 'minor', { ...lowercase, packageFile: paths[other] });
    assert.equal(misplaced.enabled, false);
    const eligible = await apply(rules, 'minor', lowercase);
    assert.equal(eligible.minimumReleaseAge, null);
    assert.equal(eligible.groupName, null);
    const original = base.packageRules.filter(rule => !rule.matchPackageNames?.includes(name));
    for (const extra of [{ packageFile: paths[other] }, { depType: 'dependencies' }, { datasource: 'git-tags' },
      { currentValue: '^0.2.0' }, { currentValue: 'latest' }, { currentValue: '0.2.0-rc.1' }]) {
      assert.equal((await apply(rules, 'minor', extra)).enabled, false);
    }
    for (const extra of [{repository: 'JFusco/the-office'}, ...['vite', 'ui-design-brain', '@jfusco/brain-ui-kit']
      .map(packageName => ({ packageName, depName: packageName }))]) {
      for (const type of ['minor', 'patch', 'major', 'pin', 'rollback', 'lockFileMaintenance']) {
        const before = await apply(original, type, extra);
        const after = await apply(base.packageRules, type, extra);
        assert.deepEqual({ ...after, packageRules: [] }, { ...before, packageRules: [] });
      }
    }
  });
}
