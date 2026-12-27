import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { createRequire } from 'node:module';
import { spawnSync } from 'node:child_process';
const root = path.resolve(import.meta.dirname, '..');
const require = createRequire(path.join(process.env.RENOVATE_MODULE_PATH, 'package.json'));
const { parse } = require('yaml');
const workflow = parse(fs.readFileSync(path.join(root, '.github/workflows/renovate-run.yml'), 'utf8'));
const release = JSON.parse(fs.readFileSync(path.join(root, 'workflow-configuration.json')));
const tokenAction = 'actions/create-github-app-token@64ab729a6294000f5aa4a4bc0b73d1f32bc45510';

test('reusable interface cannot override trusted configuration or execution mode', () => {
  assert.deepEqual(Object.keys(workflow.on), ['workflow_call']);
  assert.deepEqual(workflow.on.workflow_call.inputs, { target: { required: true, type: 'string' } });
  assert.deepEqual(Object.keys(workflow.on.workflow_call.secrets).sort(), ['RENOVATE_APP_CLIENT_ID', 'RENOVATE_APP_PRIVATE_KEY']);
  assert.deepEqual(workflow.permissions, { contents: 'read' });
  assert.match(release.configurationCommit, /^[a-f0-9]{40}$/);
  for (const job of Object.values(workflow.jobs)) {
    const checkout = job.steps[0];
    assert.equal(checkout.with.repository, 'JFusco/renovate-config');
    assert.equal(checkout.with.ref, release.configurationCommit);
    assert.equal(checkout.with.path, 'pin-courier-config');
    assert.equal(checkout.with['persist-credentials'], false);
  }
});

test('caller validation precedes token creation; grants and engine remain explicit', () => {
  const validation = workflow.jobs.validate;
  assert.ok(validation.steps.some(step => step.id === 'target' && step.run === 'node pin-courier-config/scripts/runner-profile.cjs'));
  assert.equal(JSON.stringify(validation).includes('secrets.'), false);
  const job = workflow.jobs.renovate;
  assert.equal(job.needs, 'validate');
  assert.equal(job.if, "needs.validate.outputs.active == 'true'");
  assert.equal(job['timeout-minutes'], 30);
  assert.equal(job.concurrency['cancel-in-progress'], false);
  assert.equal(job.concurrency.group, 'pin-courier-target-${{ inputs.target }}');
  const profileIndex = job.steps.findIndex(step => step.run === 'node pin-courier-config/scripts/runner-profile.cjs');
  const tokenIndex = job.steps.findIndex(step => step.id === 'token');
  assert.ok(profileIndex >= 0 && profileIndex < tokenIndex);
  for (const step of [validation.steps.find(step => step.id === 'target'), job.steps[profileIndex]]) {
    assert.deepEqual(step.env, { INPUT_TARGET: '${{ inputs.target }}', CALLER_PRIVATE: '${{ github.event.repository.private }}' });
  }
  const token = job.steps[tokenIndex];
  assert.equal(token.uses, tokenAction);
  assert.deepEqual(token.with, {
    'client-id': '${{ secrets.RENOVATE_APP_CLIENT_ID }}', 'private-key': '${{ secrets.RENOVATE_APP_PRIVATE_KEY }}',
    owner: '${{ needs.validate.outputs.owner }}', repositories: '${{ needs.validate.outputs.repository }}',
    'permission-contents': 'write', 'permission-issues': 'write', 'permission-pull-requests': 'write',
    'permission-workflows': 'write', 'permission-statuses': 'write', 'permission-checks': 'read',
    'permission-administration': 'read', 'permission-vulnerability-alerts': 'read',
  });
  const action = job.steps.find(step => step.name === 'Run pinned Renovate');
  assert.equal(action.uses, 'renovatebot/github-action@1c0cf989c02653fba0efe7ca5772338860ca71dc');
  assert.equal(action.with.configurationFile, 'pin-courier-config/runner.generated.json');
  assert.equal(release.renovateVersion, '44.190.0');
  assert.equal(action.with['renovate-version'], release.renovateVersion);
  assert.equal(JSON.stringify(action).includes('PRIVATE_KEY'), false);
  const companion = job.steps.at(-1);
  assert.equal(companion.name, 'Reconcile companion issues');
  assert.equal(companion.run, 'node pin-courier-config/scripts/run-companion-issues.cjs');
  assert.equal(companion.if, "${{ !cancelled() && steps.token.outcome == 'success' && vars.PIN_COURIER_COMPANIONS_ENABLED == 'true' }}");
  assert.deepEqual(companion.env, { INPUT_TARGET: '${{ inputs.target }}', CALLER_PRIVATE: '${{ github.event.repository.private }}',
    GH_TOKEN: '${{ steps.token.outputs.token }}' });
});

test('actual admission program stays paused by default and accepts only fixed public targets', () => {
  const { env, run } = workflow.jobs.validate.steps.find(step => step.id === 'admission');
  assert.equal(env.PUBLIC_TARGETS_JSON,
    "${{ (inputs.target == 'JFusco/accessibility-standards' && vars.PIN_COURIER_ACCESSIBILITY_TARGETS) || vars.PIN_COURIER_PUBLIC_TARGETS || '[]' }}");
  assert.equal(env.LATTICE_TARGETS_JSON, "${{ vars.PIN_COURIER_LATTICE_TARGETS || '[]' }}");
  assert.equal(env.MODULE_CATALOG_TARGETS_JSON, "${{ vars.PIN_COURIER_MODULE_CATALOG_TARGETS || '[]' }}");
  assert.equal(env.PROJECT_MEMORY_TARGETS_JSON, "${{ vars.PIN_COURIER_PROJECT_MEMORY_TARGETS || '[]' }}");
  assert.equal(env.BRAIN_UI_TARGETS_JSON, "${{ vars.PIN_COURIER_BRAIN_UI_TARGETS || '[]' }}");
  assert.equal(env.CONTEXT_WIKI_TARGETS_JSON, "${{ vars.PIN_COURIER_CONTEXT_WIKI_TARGETS || '[]' }}");
  const script = run.match(/^node <<'JS'\n([\s\S]*)\nJS\n?$/)[1];
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'pin-courier-admission-'));
  try {
    fs.symlinkSync(root, path.join(temp, 'pin-courier-config'), 'dir');
    const sharedTargets = '["JFusco/brain"]';
    for (const [caller, target, targets, flag, expected, latticeTargets = '[]', moduleCatalogTargets = '[]', projectMemoryTargets = '[]', brainUITargets = '[]', wikiTargets = '[]'] of [
      ['JFusco/renovate-config', 'JFusco/brain', '[]', '', false],
      ['JFusco/renovate-config', 'JFusco/brain', sharedTargets, '', true],
      ['JFusco/renovate-config', 'JFusco/accessibility-standards', '["JFusco/accessibility-standards"]', '', true],
      ['JFusco/renovate-config', 'JFusco/accessibility-standards', '[]', '', false],
      // An unset dedicated variable falls back to the legacy-only shared list.
      ['JFusco/renovate-config', 'JFusco/accessibility-standards', sharedTargets, '', false],
      ['JFusco/renovate-config', 'JFusco/brain', '["verndale/migrator"]', '', null],
      ['JFusco/renovate-config', 'JFusco/brain', '{}', '', null],
      ['JFusco/renovate-config', 'JFusco/lattice', sharedTargets, '', false],
      ['JFusco/renovate-config', 'JFusco/lattice', '["JFusco/lattice"]', '', false],
      ['JFusco/renovate-config', 'JFusco/lattice', sharedTargets, '', true, '["JFusco/lattice"]'],
      ['JFusco/renovate-config', 'JFusco/lattice', sharedTargets, '', null, '["JFusco/brain"]'],
      ['JFusco/renovate-config', 'JFusco/lattice', sharedTargets, '', null, '{}'],
      ['JFusco/renovate-config', 'JFusco/brain', '["JFusco/lattice"]', '', null],
      ['JFusco/renovate-config', 'JFusco/module-catalog', sharedTargets, '', false],
      ['JFusco/renovate-config', 'JFusco/module-catalog', '["JFusco/module-catalog"]', '', false],
      ['JFusco/renovate-config', 'JFusco/module-catalog', sharedTargets, '', true, '[]', '["JFusco/module-catalog"]'],
      ['JFusco/renovate-config', 'JFusco/module-catalog', sharedTargets, '', null, '[]', '["JFusco/brain"]'],
      ['JFusco/renovate-config', 'JFusco/module-catalog', sharedTargets, '', null, '[]', '{}'],
      ['JFusco/renovate-config', 'JFusco/brain', sharedTargets, '', true, '[]', '["JFusco/module-catalog"]'],
      ['JFusco/renovate-config', 'JFusco/brain', '["JFusco/module-catalog"]', '', null],
      ['JFusco/renovate-config', 'JFusco/brain-ui', sharedTargets, '', false],
      ['JFusco/renovate-config', 'JFusco/context-wiki', sharedTargets, '', false],
      ['JFusco/renovate-config', 'JFusco/brain-ui', '["JFusco/brain-ui"]', '', false],
      ['JFusco/renovate-config', 'JFusco/context-wiki', '["JFusco/context-wiki"]', '', false],
      ['JFusco/renovate-config', 'JFusco/brain-ui', sharedTargets, '', true, '[]', '[]', '[]', '["JFusco/brain-ui"]'],
      ['JFusco/renovate-config', 'JFusco/context-wiki', sharedTargets, '', true, '[]', '[]', '[]', '[]', '["JFusco/context-wiki"]'],
      ['JFusco/renovate-config', 'JFusco/brain-ui', sharedTargets, '', null, '[]', '[]', '[]', '["JFusco/brain"]'],
      ['JFusco/renovate-config', 'JFusco/context-wiki', sharedTargets, '', null, '[]', '[]', '[]', '[]', '["JFusco/brain"]'],
      ['JFusco/renovate-config', 'JFusco/brain-ui', sharedTargets, '', null, '[]', '[]', '[]', '{}'],
      ['JFusco/renovate-config', 'JFusco/context-wiki', sharedTargets, '', null, '[]', '[]', '[]', '[]', '{}'],
      ['JFusco/renovate-config', 'JFusco/brain', sharedTargets, '', true, '[]', '[]', '[]', '["JFusco/brain-ui"]'],
      ['JFusco/renovate-config', 'JFusco/brain', sharedTargets, '', true, '[]', '[]', '[]', '[]', '["JFusco/context-wiki"]'],
      ['JFusco/renovate-config', 'JFusco/brain', '["JFusco/brain-ui"]', '', null],
      ['JFusco/renovate-config', 'JFusco/brain', '["JFusco/context-wiki"]', '', null],
      ['JFusco/renovate-config', 'JFusco/project-memory', sharedTargets, '', false],
      ['JFusco/renovate-config', 'JFusco/project-memory', '["JFusco/project-memory"]', '', false],
      ['JFusco/renovate-config', 'JFusco/project-memory', sharedTargets, '', true, '[]', '[]', '["JFusco/project-memory"]'],
      ['JFusco/renovate-config', 'JFusco/project-memory', sharedTargets, '', null, '[]', '[]', '["JFusco/brain"]'],
      ['JFusco/renovate-config', 'JFusco/project-memory', sharedTargets, '', null, '[]', '[]', '{}'],
      ['JFusco/renovate-config', 'JFusco/brain', sharedTargets, '', true, '[]', '[]', '["JFusco/project-memory"]'],
      ['JFusco/renovate-config', 'JFusco/brain', '["JFusco/project-memory"]', '', null],
      ['verndale/migrator', 'verndale/migrator', '[]', '', false],
      ['verndale/migrator', 'verndale/migrator', '[]', 'true', true],
    ]) {
      const output = path.join(temp, 'output'); fs.writeFileSync(output, '');
      const result = spawnSync(process.execPath, ['-e', script], { cwd: temp, encoding: 'utf8', env: {
        PATH: process.env.PATH, GITHUB_REPOSITORY: caller, INPUT_TARGET: target, PUBLIC_TARGETS_JSON: targets,
        LATTICE_TARGETS_JSON: latticeTargets, MODULE_CATALOG_TARGETS_JSON: moduleCatalogTargets,
        PROJECT_MEMORY_TARGETS_JSON: projectMemoryTargets, BRAIN_UI_TARGETS_JSON: brainUITargets, CONTEXT_WIKI_TARGETS_JSON: wikiTargets, PRIVATE_ENABLED: flag, GITHUB_OUTPUT: output,
      } });
      assert.equal(result.status === 0, expected !== null);
      assert.equal(fs.readFileSync(output, 'utf8'), expected === null ? '' : `active=${expected}\n`);
    }
  } finally { fs.rmSync(temp, { recursive: true, force: true }); }
});

test('Context Wiki W/C pairing leaves every other caller on its existing release', () => {
  const pairing = JSON.parse(fs.readFileSync(path.join(root, 'workflow-release.json')));
  assert.equal(pairing.configurationCommit, release.configurationCommit);
  assert.equal(pairing.version, release.version);
  assert.match(pairing.workflowCommit, /^[a-f0-9]{40}$/);
  const expectedUses = `JFusco/renovate-config/.github/workflows/renovate-run.yml@${pairing.workflowCommit}`;
  const canaryUses = 'JFusco/renovate-config/.github/workflows/renovate-run.yml@8e98ea380524e58494df73b1b2c80fc62c814b74';
  const latticeUses = 'JFusco/renovate-config/.github/workflows/renovate-run.yml@f2f8cdbff748d378b5faf2a99ff993b2a2a35c1d';
  const baselineUses = 'JFusco/renovate-config/.github/workflows/renovate-run.yml@c13f985540c9c23527aede87836eb08c285548f1';
  const baselineConfiguration = '9c1895a7fe84e2de36b2a409eaae04071b9dff0b';
  const coordinator = parse(fs.readFileSync(path.join(root, '.github/workflows/renovate.yml'), 'utf8'));
  const { PUBLIC_TARGETS, PRIVATE_TARGETS } = createRequire(import.meta.url)('../scripts/runner-profile.cjs');
  assert.deepEqual(Object.keys(coordinator.jobs), ['canary', 'accessibility', 'lattice', 'module-catalog', 'project-memory', 'brain-ui', 'context-wiki', 'renovate', 'forward-migrator', 'forward-ai-orchestration']);
  assert.equal(coordinator.jobs.canary.uses, canaryUses);
  assert.equal(coordinator.jobs.accessibility.uses, canaryUses);
  assert.equal(coordinator.jobs.lattice.uses, latticeUses);
  const moduleCatalog = coordinator.jobs['module-catalog'];
  assert.equal(moduleCatalog.uses, 'JFusco/renovate-config/.github/workflows/renovate-run.yml@436f0e10db0ccb799ddbc66c5209820698ac2c3e');
  assert.deepEqual(moduleCatalog.with, { target: 'JFusco/module-catalog' });
  assert.deepEqual(moduleCatalog.secrets, coordinator.jobs.renovate.secrets);
  assert.equal(moduleCatalog.if, "github.event_name != 'workflow_dispatch' || (!inputs.context_wiki_only && !inputs.brain_ui_only && !inputs.project_memory_only && (inputs.module_catalog_only || (!inputs.canary_only && !inputs.lattice_only)))");
  const projectMemory = coordinator.jobs['project-memory'];
  assert.equal(projectMemory.uses, 'JFusco/renovate-config/.github/workflows/renovate-run.yml@41397c83ff68e484829a0c162beedb1d0fc1d247');
  assert.deepEqual(projectMemory.with, { target: 'JFusco/project-memory' });
  assert.deepEqual(projectMemory.secrets, coordinator.jobs.renovate.secrets);
  assert.equal(projectMemory.if, "github.event_name != 'workflow_dispatch' || (!inputs.context_wiki_only && !inputs.brain_ui_only && (inputs.project_memory_only || (!inputs.canary_only && !inputs.lattice_only && !inputs.module_catalog_only)))");
  const brainUI = coordinator.jobs['brain-ui'];
  assert.equal(brainUI.uses, 'JFusco/renovate-config/.github/workflows/renovate-run.yml@918b6f186fda0da9235c33c51c95d80fae1e37b5');
  assert.deepEqual(brainUI.with, { target: 'JFusco/brain-ui' });
  assert.deepEqual(brainUI.secrets, coordinator.jobs.renovate.secrets);
  assert.equal(brainUI.if, "github.event_name != 'workflow_dispatch' || (!inputs.context_wiki_only && (inputs.brain_ui_only || (!inputs.project_memory_only && !inputs.canary_only && !inputs.lattice_only && !inputs.module_catalog_only)))");
  const contextWiki = coordinator.jobs['context-wiki'];
  assert.equal(contextWiki.uses, expectedUses);
  assert.deepEqual(contextWiki.with, { target: 'JFusco/context-wiki' });
  assert.deepEqual(contextWiki.secrets, coordinator.jobs.renovate.secrets);
  assert.equal(contextWiki.if, "github.event_name != 'workflow_dispatch' || inputs.context_wiki_only || (!inputs.brain_ui_only && !inputs.project_memory_only && !inputs.canary_only && !inputs.lattice_only && !inputs.module_catalog_only)");
  assert.deepEqual(coordinator.jobs.lattice.with, { target: 'JFusco/lattice' });
  assert.deepEqual(coordinator.jobs.lattice.secrets, coordinator.jobs.renovate.secrets);
  assert.equal(coordinator.jobs.canary.if, "github.event_name != 'workflow_dispatch' || (!inputs.context_wiki_only && !inputs.brain_ui_only && !inputs.project_memory_only && !inputs.lattice_only && !inputs.module_catalog_only)");
  assert.equal(coordinator.jobs.lattice.if, "github.event_name != 'workflow_dispatch' || (!inputs.context_wiki_only && !inputs.brain_ui_only && !inputs.project_memory_only && !inputs.module_catalog_only && (inputs.lattice_only || !inputs.canary_only))");
  assert.deepEqual(coordinator.jobs.accessibility.with, { target: 'JFusco/accessibility-standards' });
  assert.equal(coordinator.jobs.accessibility.if, coordinator.jobs.renovate.if);
  assert.deepEqual(coordinator.jobs.accessibility.secrets, coordinator.jobs.renovate.secrets);
  assert.deepEqual(coordinator.jobs.canary.with, { target: 'JFusco/renovate-config' });
  assert.deepEqual(coordinator.jobs.canary.secrets, coordinator.jobs.renovate.secrets);
  assert.deepEqual(coordinator.jobs.renovate.with, { target: '${{ matrix.target }}' });
  assert.deepEqual(coordinator.jobs.renovate.strategy.matrix.target, PUBLIC_TARGETS.filter(target => !['JFusco/renovate-config', 'JFusco/accessibility-standards', 'JFusco/lattice', 'JFusco/module-catalog', 'JFusco/project-memory', 'JFusco/brain-ui', 'JFusco/context-wiki'].includes(target)));
  assert.equal(coordinator.jobs.renovate.strategy['fail-fast'], false);
  assert.equal(coordinator.jobs.renovate.uses, baselineUses);
  assert.equal(coordinator.jobs.renovate.if, "github.event_name != 'workflow_dispatch' || (!inputs.context_wiki_only && !inputs.brain_ui_only && !inputs.project_memory_only && !inputs.canary_only && !inputs.lattice_only && !inputs.module_catalog_only)");
  assert.deepEqual(coordinator.on.workflow_dispatch.inputs.canary_only,
    { description: 'Run only the renovate-config companion canary', required: false, default: false, type: 'boolean' });
  assert.deepEqual(coordinator.on.workflow_dispatch.inputs.lattice_only,
    { description: 'Run only the Lattice target', required: false, default: false, type: 'boolean' });
  assert.deepEqual(coordinator.on.workflow_dispatch.inputs.module_catalog_only,
    { description: 'Run only the Module Catalog target', required: false, default: false, type: 'boolean' });
  assert.deepEqual(coordinator.on.workflow_dispatch.inputs.project_memory_only,
    { description: 'Run only the Project Memory target', required: false, default: false, type: 'boolean' });
  assert.deepEqual(coordinator.on.workflow_dispatch.inputs.brain_ui_only,
    { description: 'Run only the Brain UI target', required: false, default: false, type: 'boolean' });
  assert.deepEqual(coordinator.on.workflow_dispatch.inputs.context_wiki_only,
    { description: 'Run only the Context Wiki target', required: false, default: false, type: 'boolean' });
  assert.deepEqual(coordinator.permissions, { contents: 'read' });
  assert.equal(coordinator.concurrency['cancel-in-progress'], false);
  assert.notEqual(coordinator.concurrency.group, workflow.jobs.renovate.concurrency.group);
  assert.deepEqual(coordinator.on.schedule, [{ cron: '23 */6 * * *' }]);
  assert.deepEqual(coordinator.on.repository_dispatch.types, ['package-released', 'accessibility-standards-released']);
  const callers = JSON.parse(fs.readFileSync(path.join(root, 'tests/fixtures/private-callers.json')));
  assert.deepEqual(Object.keys(callers), PRIVATE_TARGETS);
  for (const [target, yaml] of Object.entries(callers)) {
    const caller = parse(yaml);
    assert.deepEqual(caller.permissions, { contents: 'read' });
    assert.deepEqual(caller.on.schedule, [{ cron: '23 6 * * *' }]);
    assert.deepEqual(caller.on.repository_dispatch.types, ['package-released']);
    assert.equal(caller.concurrency['cancel-in-progress'], false);
    assert.equal(caller.jobs.renovate.if, "vars.PIN_COURIER_ENABLED == 'true' && github.event.repository.private == true");
    assert.equal(caller.jobs.renovate.uses, baselineUses);
    assert.deepEqual(caller.jobs.renovate.with, { target });
    assert.deepEqual(caller.jobs.renovate.secrets, coordinator.jobs.renovate.secrets);
    assert.match(yaml, /# v1\.0\.0/);
  }
  for (const target of PRIVATE_TARGETS) {
    const job = coordinator.jobs[`forward-${target.split('/')[1]}`];
    assert.equal(job.needs, undefined);
    assert.equal(job.if, "github.event_name == 'repository_dispatch' && github.event.action == 'package-released'");
    assert.equal(job.steps[0].with.ref, baselineConfiguration);
    assert.equal(job.steps[0].with.repository, 'JFusco/renovate-config');
    assert.equal(job.steps[0].with['persist-credentials'], false);
    const token = job.steps.find(step => step.id === 'token');
    assert.equal(token.uses, tokenAction);
    assert.equal(token.with.owner, 'verndale');
    assert.equal(token.with.repositories, target.split('/')[1]);
    assert.deepEqual(Object.keys(token.with).filter(k => k.startsWith('permission-')), ['permission-contents']);
    assert.equal(token.with['permission-contents'], 'write');
    assert.equal(job.steps.at(-1).env.DISPATCH_DESTINATION, target);
    assert.equal(job.steps.at(-1).run, 'node pin-courier-config/scripts/forward-release.cjs');
    assert.equal(JSON.stringify(job).includes('client_payload'), false);
  }
});

test('immutable pins resolve to the reviewed configuration and preserve companion admission', () => {
  const pairing = JSON.parse(fs.readFileSync(path.join(root, 'workflow-release.json')));
  const show = file => {
    const result = spawnSync('git', ['show', file], { cwd: root, encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr);
    return result.stdout;
  };
  assert.match(show(`${pairing.configurationCommit}:scripts/runner-profile.cjs`), /'JFusco\/module-catalog'/);
  assert.match(show(`${pairing.configurationCommit}:scripts/runner-profile.cjs`), /'JFusco\/project-memory'/);
  assert.match(show(`${pairing.configurationCommit}:scripts/runner-profile.cjs`), /'JFusco\/brain-ui'/);
  assert.match(show(`${pairing.configurationCommit}:scripts/runner-profile.cjs`), /'JFusco\/context-wiki'/);
  const policy = JSON.parse(show(`${pairing.configurationCommit}:companion-issues.json`));
  assert.match(show(`${pairing.configurationCommit}:scripts/runner-profile.cjs`), /'JFusco\/lattice'/);
  assert.deepEqual(Object.keys(policy.targets), ['JFusco/renovate-config']);
  assert.ok(Number.isFinite(Date.parse(policy.targets['JFusco/renovate-config'].startedAt)));
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(root, 'companion-issues.json'))), policy);
  assert.deepEqual(parse(show(`${pairing.workflowCommit}:.github/workflows/renovate-run.yml`)), workflow);
  assert.deepEqual(JSON.parse(show(`${pairing.workflowCommit}:workflow-configuration.json`)), release);
  for (const [ancestor, descendant] of [[pairing.configurationCommit, pairing.workflowCommit], [pairing.workflowCommit, 'HEAD']]) {
    const result = spawnSync('git', ['merge-base', '--is-ancestor', ancestor, descendant], { cwd: root });
    assert.equal(result.status, 0, 'C, W and caller promotion must preserve their reviewed ancestry');
  }
});
