import { isSysadmin } from './authorizeRequest';

type ExecuteGraphql = <T>(query: string, variables: Record<string, unknown>) => Promise<T>;

const activateJobMutation = /* GraphQL */ `
  mutation ActivateIndividualIdJob(
    $input: UpdateIndividualIdJobInput!
    $condition: ModelIndividualIdJobConditionInput
  ) {
    updateIndividualIdJob(input: $input, condition: $condition) { id group }
  }
`;

function isConditionalCheckFailed(err: unknown): boolean {
  const { message, errors } = (err ?? {}) as {
    message?: unknown;
    errors?: Array<{ message?: unknown }>;
  };
  const messages = [message, ...(errors ?? []).map((e) => e?.message)];
  return messages.some((m) => String(m ?? '').includes('ConditionalCheckFailed'));
}

// Only a still-launching job goes active, so a cancellation wins the race.
export async function activateLaunchingJob(
  jobId: string,
  executeGraphql: ExecuteGraphql,
  fields: Record<string, unknown> = {}
): Promise<boolean> {
  try {
    await executeGraphql(activateJobMutation, {
      input: { id: jobId, status: 'active', ...fields },
      condition: { status: { eq: 'launching' } },
    });
    return true;
  } catch (err) {
    if (isConditionalCheckFailed(err)) return false;
    throw err;
  }
}

export function canClaimJob(
  job: { status?: string | null; hidden?: boolean | null },
  identity: { sub?: string; groups?: string[] | null } | null | undefined
): boolean {
  return job.status === 'active' && (!job.hidden || isSysadmin(identity));
}
