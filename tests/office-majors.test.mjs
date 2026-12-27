import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import { engine, resolveCandidate } from '../scripts/renovate-engine.mjs';
import { PUBLIC_TARGETS, PRIVATE_TARGETS } from '../scripts/runner-profile.cjs';

const { applyPackageRules } = await engine('util/package-rules/index.js');
const { generateBranchName } = await engine('workers/repository/updates/branch-name.js');
const { getConfig } = await engine('config/defaults.js');
const { mergeChildConfig } = await engine('config/utils.js');
const managed = new Set(['accessibility-standards', 'brain', 'brain-ui', 'cms-field-vocabulary', 'context-wiki',
  'module-catalog', 'project-memory', 'ui-design-brain'].map(name => 'JFusco/' + name));

for (const preset of ['standard', 'maintenance']) {
  const config = await resolveCandidate(JSON.parse(fs.readFileSync(new URL('../' + preset + '.json', import.meta.url))));
  const base = mergeChildConfig(getConfig(), config);
  const office = base.packageRules.find(rule => rule.commitBody === 'Office-Update-Type: major');
  const previous = base.packageRules.filter(rule => rule !== office);
  test(preset + ' changes only managed majors and preserves the existing release policy', async () => {
    const targets = [...PUBLIC_TARGETS, ...PRIVATE_TARGETS];
    assert.deepEqual(new Set(office.matchRepositories), managed);
    assert.equal(targets.filter(t => managed.has(t)).length, 8);
    for (const repository of targets) {
      for (const [manager, datasource, depName] of [
        ['npm', 'npm', 'vite'], ['npm', 'npm', 'ui-design-brain'], ['github-actions', 'github-tags', 'actions/checkout'],
      ]) {
        for (const updateType of ['major', 'minor', 'patch', 'pin', 'digest', 'replacement', 'rollback']) {
          const inputs = { ...base, repository, manager, datasource, depName, packageName: depName,
            depNameSanitized: depName.replace('/', '-'), updateType, newMajor: 8, extractedConstraints: { pnpm: '12.29.0' } };
          const before = await applyPackageRules({ ...inputs, packageRules: previous }, 'update-type');
          const after = await applyPackageRules(inputs, 'update-type');
          const label = [repository, preset, depName, updateType].join(' ');
          assert.equal(after.automerge, false, label);
          assert.equal(after.commitMessageSuffix, before.commitMessageSuffix, label);
          assert.deepEqual(after.schedule, before.schedule, label);
          if (managed.has(repository) && updateType === 'major') {
            assert.equal(after.dependencyDashboardApproval, false, label);
            assert.equal(after.minimumReleaseAge, '14 days', label);
            assert.equal(after.minimumReleaseAgeBehaviour, 'timestamp-required', label);
            assert.equal(after.internalChecksFilter, 'strict', label);
            assert.equal(after.groupName, null, label);
            assert.equal(after.commitBody, 'Office-Update-Type: major', label);
            generateBranchName(after);
            assert.match(after.branchName, /^renovate\/office-major-.+/, label);
          } else {
            for (const field of ['dependencyDashboardApproval', 'minimumReleaseAge', 'internalChecksFilter',
              'additionalBranchPrefix', 'commitBody', 'groupName']) assert.deepEqual(after[field], before[field], label + ' ' + field);
          }
        }
      }
    }
  });
}
