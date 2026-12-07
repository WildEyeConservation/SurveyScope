import { assertSysadmin } from './authorizeRequest';

type ExecuteGraphql = <T>(query: string, variables: Record<string, unknown>) => Promise<T>;

const getProjectStatusQuery = /* GraphQL */ `
  query GetProjectStatus($id: ID!) {
    getProject(id: $id) { status }
  }
`;

export async function assertCanLaunchHidden(
  identity: { sub?: string; groups?: string[] | null } | null | undefined,
  projectId: string,
  executeGraphql: ExecuteGraphql
): Promise<void> {
  assertSysadmin(identity);
  const data = await executeGraphql<{
    getProject?: { status?: string | null } | null;
  }>(getProjectStatusQuery, { id: projectId });
  if (data.getProject?.status !== 'active') {
    throw new Error('The survey is busy. Try again once it has finished launching.');
  }
}
