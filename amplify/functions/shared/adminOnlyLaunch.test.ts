import assert from 'node:assert/strict';
import test from 'node:test';
import { assertCanLaunchHidden } from './adminOnlyLaunch';
import { canClaimJob } from './individualIdJobStatus';
import { findVisibleQueue } from './findVisibleQueue';

const surveyWithStatus =
  (status: string) =>
  async <T>() =>
    ({ getProject: { status } }) as T;

test('refuses a hidden launch from a user outside the sysadmin group', async () => {
  await assert.rejects(
    assertCanLaunchHidden(
      { sub: 'user', groups: ['org-1'] },
      'survey',
      surveyWithStatus('active')
    ),
    /sysadmin/
  );
});

test('refuses a hidden launch while the survey is launching', async () => {
  await assert.rejects(
    assertCanLaunchHidden(
      { sub: 'admin', groups: ['sysadmin'] },
      'survey',
      surveyWithStatus('launching')
    ),
    /busy/
  );
});

test('allows a sysadmin hidden launch on an active survey', async () => {
  await assertCanLaunchHidden(
    { sub: 'admin', groups: ['sysadmin'] },
    'survey',
    surveyWithStatus('active')
  );
});

const pages =
  (...queuePages: Array<Array<{ id: string; hidden?: boolean }>>) =>
  async <T>(_query: string, variables: Record<string, unknown>) => {
    const index = Number(variables.nextToken ?? 0);
    const next = index + 1 < queuePages.length ? String(index + 1) : null;
    return {
      queuesByProjectId: { items: queuePages[index], nextToken: next },
    } as T;
  };

test('hidden queues do not count as the survey job', async () => {
  const found = await findVisibleQueue(
    'survey',
    pages([{ id: 'a', hidden: true }], [{ id: 'b', hidden: true }])
  );
  assert.equal(found, null);
});

test('finds a team queue on a later page', async () => {
  const found = await findVisibleQueue(
    'survey',
    pages([{ id: 'a', hidden: true }], [{ id: 'b' }])
  );
  assert.deepEqual(found, { id: 'b' });
});

test('only sysadmins may claim hidden ChainLinker work', () => {
  const member = { sub: 'user', groups: ['org-1'] };
  const sysadmin = { sub: 'admin', groups: ['sysadmin'] };
  const hiddenJob = { status: 'active', hidden: true };
  assert.equal(canClaimJob(hiddenJob, member), false);
  assert.equal(canClaimJob(hiddenJob, { sub: 'user', groups: null }), false);
  assert.equal(canClaimJob(hiddenJob, sysadmin), true);
  assert.equal(canClaimJob({ status: 'active', hidden: null }, member), true);
  assert.equal(canClaimJob({ status: 'launching', hidden: true }, sysadmin), false);
});
