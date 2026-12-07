const queuesByProjectIdQuery = /* GraphQL */ `
  query QueuesByProjectId($projectId: ID!, $nextToken: String) {
    queuesByProjectId(projectId: $projectId, limit: 1000, nextToken: $nextToken) {
      items {
        id
        hidden
        tag
        annotationSetId
      }
      nextToken
    }
  }
`;

type QueueRow = {
  id: string;
  hidden?: boolean | null;
  tag?: string | null;
  annotationSetId?: string | null;
};

type QueuePage = {
  queuesByProjectId?: {
    items: QueueRow[];
    nextToken?: string | null;
  } | null;
};

type ExecuteGraphql = <T>(query: string, variables: Record<string, unknown>) => Promise<T>;

export async function findQueue(
  projectId: string,
  executeGraphql: ExecuteGraphql,
  matches: (queue: QueueRow) => boolean
): Promise<{ id: string } | null> {
  let nextToken: string | null | undefined;
  do {
    const data: QueuePage = await executeGraphql<QueuePage>(queuesByProjectIdQuery, {
      projectId,
      nextToken,
    });
    const found = data.queuesByProjectId?.items.find(matches);
    if (found) return { id: found.id };
    nextToken = data.queuesByProjectId?.nextToken;
  } while (nextToken);
  return null;
}

export function findVisibleQueue(
  projectId: string,
  executeGraphql: ExecuteGraphql
): Promise<{ id: string } | null> {
  return findQueue(projectId, executeGraphql, (queue) => !queue.hidden);
}
