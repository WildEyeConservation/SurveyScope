import type { Handler } from "aws-lambda";
import { env } from "$amplify/env/cleanupJobs";
import { Amplify } from "aws-amplify";
import { generateClient } from "aws-amplify/data";
import { listQueues, getProject } from "./graphql/queries";
import type { GraphQLResult } from "@aws-amplify/api-graphql";
import {
  DeleteQueueCommand,
  type GetQueueAttributesCommandInput,
  GetQueueAttributesCommand,
} from "@aws-sdk/client-sqs";
import { Queue } from "./graphql/API";
import { SQSClient } from "@aws-sdk/client-sqs";
import { S3Client, DeleteObjectCommand } from "@aws-sdk/client-s3";
import { LambdaClient, InvokeCommand } from "@aws-sdk/client-lambda";
import { finishShadowWorkflowRun } from "../workflowStats/runWriter";
import { isConditionFailure } from "../shared/conditionFailure";

// Inline minimal mutations – return key fields + `group` to avoid nested-resolver
// auth failures while still enabling subscription delivery via groupDefinedIn('group').
const updateQueue = /* GraphQL */ `
  mutation UpdateQueue($input: UpdateQueueInput!) {
    updateQueue(input: $input) { id group }
  }
`;

const deleteQueue = /* GraphQL */ `
  mutation DeleteQueue($input: DeleteQueueInput!) {
    deleteQueue(input: $input) { id group }
  }
`;

const deleteQueueIfUnchanged = /* GraphQL */ `
  mutation DeleteQueue($input: DeleteQueueInput!, $condition: ModelQueueConditionInput) {
    deleteQueue(input: $input, condition: $condition) { id group }
  }
`;

const updateProjectMembershipsMutation = /* GraphQL */ `
  mutation UpdateProjectMemberships($projectId: String!) {
    updateProjectMemberships(projectId: $projectId)
  }
`;

// Constants
const MAX_REQUEUES = 1;

Amplify.configure(
  {
    API: {
      GraphQL: {
        endpoint: env.AMPLIFY_DATA_GRAPHQL_ENDPOINT,
        region: env.AWS_REGION,
        defaultAuthMode: "iam",
      },
    },
  },
  {
    Auth: {
      credentialsProvider: {
        getCredentialsAndIdentityId: async () => ({
          credentials: {
            accessKeyId: env.AWS_ACCESS_KEY_ID,
            secretAccessKey: env.AWS_SECRET_ACCESS_KEY,
            sessionToken: env.AWS_SESSION_TOKEN,
          },
        }),
        clearCredentialsAndIdentityId: () => {
          /* noop */
        },
      },
    },
  }
);

const client = generateClient({
  authMode: "iam",
});

const s3Client = new S3Client({
  region: env.AWS_REGION,
  credentials: {
    accessKeyId: env.AWS_ACCESS_KEY_ID,
    secretAccessKey: env.AWS_SECRET_ACCESS_KEY,
    sessionToken: env.AWS_SESSION_TOKEN,
  },
});

interface PagedList<T> {
  items: T[];
  nextToken: string | null | undefined;
}

// Helper function to handle pagination for GraphQL queries
async function fetchAllPages<T, K extends string>(
  queryFn: (
    nextToken?: string
  ) => Promise<GraphQLResult<{ [key in K]: PagedList<T> }>>,
  queryName: K
): Promise<T[]> {
  const allItems: T[] = [];
  let nextToken: string | undefined;

  do {
    console.log(`Fetching ${queryName} next page`);
    const response = await queryFn(nextToken);
    const items = response.data?.[queryName]?.items ?? [];
    allItems.push(...(items as T[]));
    nextToken = response.data?.[queryName]?.nextToken ?? undefined;
  } while (nextToken);

  console.log(
    `Completed fetching all ${queryName} pages. Total items: ${allItems.length}`
  );
  return allItems;
}

export const handler: Handler = async (event, context) => {
  console.log("Starting cleanupJobs function execution");
  try {
    console.log("Fetching all queues");
    const allQueues = await fetchAllPages<Queue, "listQueues">(
      (nextToken) =>
        client.graphql({
          query: listQueues,
          variables: {
            nextToken,
          },
        }) as Promise<GraphQLResult<{ listQueues: PagedList<Queue> }>>,
      "listQueues"
    );

    const deletedProjectIds = new Set<string>();

    for (const queue of allQueues) {
      if (!queue.url) {
        continue;
      }

      const params: GetQueueAttributesCommandInput = {
        QueueUrl: queue.url,
        AttributeNames: ["ApproximateNumberOfMessages", "ApproximateNumberOfMessagesNotVisible"],
      };

      const sqsClient = new SQSClient({
        region: env.AWS_REGION,
        credentials: {
          accessKeyId: env.AWS_ACCESS_KEY_ID,
          secretAccessKey: env.AWS_SECRET_ACCESS_KEY,
          sessionToken: env.AWS_SESSION_TOKEN,
        },
      });

      const result = await sqsClient.send(
        new GetQueueAttributesCommand(params)
      );

      const sqsMessageCount = parseInt(result.Attributes?.ApproximateNumberOfMessages ?? "0");
      const inFlightCount = parseInt(result.Attributes?.ApproximateNumberOfMessagesNotVisible ?? "0");
      const isQCReview = queue.tag === 'qc-review';

      if (
        (!queue.approximateSize || queue.approximateSize === 0) &&
        sqsMessageCount === 0 &&
        (!isQCReview || inFlightCount === 0)
      ) {
        // Queue is empty - check if it might need requeuing
        const hasTrackingFields = queue.launchedCount != null && queue.launchedCount > 0;
        const mayHaveMissing = hasTrackingFields &&
          (queue.observedCount ?? 0) < queue.launchedCount!;
        const underRequeueLimit = (queue.requeuesCompleted ?? 0) < MAX_REQUEUES;

        // If queue might need requeuing, set emptyQueueTimestamp but don't delete yet
        if (hasTrackingFields && mayHaveMissing && underRequeueLimit) {
          console.log("Queue may need requeuing, setting emptyQueueTimestamp", {
            queueId: queue.id,
            launchedCount: queue.launchedCount,
            observedCount: queue.observedCount,
            requeuesCompleted: queue.requeuesCompleted,
          });

          // Only set if not already set
          if (!queue.emptyQueueTimestamp) {
            await client.graphql({
              query: updateQueue,
              variables: {
                input: {
                  id: queue.id,
                  approximateSize: 0,
                  emptyQueueTimestamp: new Date().toISOString(),
                }
              },
            });
          } else {
            // Just update approximateSize
            await client.graphql({
              query: updateQueue,
              variables: {
                input: {
                  id: queue.id,
                  approximateSize: 0,
                },
              },
            });
          }
          continue;
        }

        // Wait for the sample check before deleting the queue.
        if (
          isQCReview &&
          queue.locationManifestS3Key &&
          hasTrackingFields &&
          queue.topUpCheckedCount !== queue.launchedCount
        ) {
          await client.graphql({
            query: updateQueue,
            variables: { input: { id: queue.id, approximateSize: 0 } },
          });
          continue;
        }

        // A reviewer addition after the scan must keep the queue for its top-up.
        if (isQCReview) {
          try {
            await client.graphql({
              query: deleteQueueIfUnchanged,
              variables: {
                input: { id: queue.id },
                condition: {
                  launchedCount:
                    queue.launchedCount == null
                      ? { attributeExists: false }
                      : { eq: queue.launchedCount },
                  topUpCheckedCount:
                    queue.topUpCheckedCount == null
                      ? { attributeExists: false }
                      : { eq: queue.topUpCheckedCount },
                },
              },
            });
          } catch (err) {
            if (isConditionFailure(err)) continue;
            throw err;
          }
        }

        // Queue should be deleted (no tracking, counts match, or requeue limit reached)
        // Fetch project name for logging
        let projectName = "Unknown";
        let organizationId: string | undefined;
        try {
          const projectResponse = await client.graphql({
            query: getProject,
            variables: { id: queue.projectId },
          });
          projectName = projectResponse.data?.getProject?.name || "Unknown";
          organizationId = projectResponse.data?.getProject?.organizationId ?? undefined;
        } catch (err) {
          console.error(`Failed to fetch project name for ${queue.projectId}:`, err);
        }

        // Delete the S3 manifest if it exists (skip for homography queues —
        // reconcileHomographies reads the manifest for targeted dedup, then deletes it)
        const isHomographyQueue = queue.tag === 'homography';
        if (queue.locationManifestS3Key && !isHomographyQueue) {
          try {
            const bucketName = env.OUTPUTS_BUCKET_NAME;
            if (bucketName) {
              await s3Client.send(
                new DeleteObjectCommand({
                  Bucket: bucketName,
                  Key: queue.locationManifestS3Key,
                })
              );
              console.log("Deleted S3 manifest", { key: queue.locationManifestS3Key });
            }
          } catch (s3Error) {
            console.warn("Failed to delete S3 manifest:", s3Error);
          }
        }

        // NOTE: FN pool and history manifests are NOT deleted on queue cleanup.
        // They persist until the user explicitly resets via the UI, enabling
        // cumulative sampling across multiple launches.

        if (!isQCReview) {
          await client.graphql({
            query: deleteQueue,
            variables: {
              input: {
                id: queue.id,
              },
            },
          });
        }

        await sqsClient.send(new DeleteQueueCommand({ QueueUrl: queue.url }));

        // Log the cleanup action
        const queueName = queue.tag || queue.name || "Unknown";
        const logMessage = `Cancelled queue job "${queueName}" for project "${projectName}"`;

        try {
          await client.graphql({
            query: /* GraphQL */ `
              mutation CreateAdminActionLog($input: CreateAdminActionLogInput!) {
                createAdminActionLog(input: $input) {
                  id
                  userId
                  message
                  projectId
                  group
                  createdAt
                }
              }
            `,
            variables: {
              input: {
                userId: "SurveyScope",
                message: logMessage,
                projectId: queue.projectId,
                group: organizationId,
              },
            },
          });
        } catch (logError) {
          // Log error but don't fail the cleanup
          console.error("Failed to log admin action:", logError);
        }

        // Trigger post-completion Lambdas based on queue type
        if (isHomographyQueue && queue.annotationSetId) {
          // Trigger homography reconciliation — pass manifest key for targeted dedup
          try {
            const functionName = (env as any).RECONCILE_HOMOGRAPHIES_FUNCTION_NAME;
            if (functionName) {
              const lambdaClient = new LambdaClient({
                region: env.AWS_REGION,
                credentials: {
                  accessKeyId: env.AWS_ACCESS_KEY_ID,
                  secretAccessKey: env.AWS_SECRET_ACCESS_KEY,
                  sessionToken: env.AWS_SESSION_TOKEN,
                },
              });
              await lambdaClient.send(
                new InvokeCommand({
                  FunctionName: functionName,
                  InvocationType: 'Event',
                  Payload: new TextEncoder().encode(
                    JSON.stringify({
                      annotationSetId: queue.annotationSetId,
                      queueId: queue.id,
                      manifestS3Key: queue.locationManifestS3Key ?? null,
                    })
                  ),
                })
              );
              console.log('Triggered homography reconciliation', {
                annotationSetId: queue.annotationSetId,
                manifestS3Key: queue.locationManifestS3Key,
              });
            }
          } catch (err) {
            console.error('Failed to trigger homography reconciliation', err);
          }
        }

        await finishShadowWorkflowRun({
          runId: queue.id,
          status: 'completed',
          reason: hasTrackingFields && mayHaveMissing ? 'requeue-limit' : 'drained',
          launchedCount: queue.launchedCount ?? undefined,
          observedCount: queue.observedCount ?? undefined,
        });

        deletedProjectIds.add(queue.projectId);
        continue;
      }

      await client.graphql({
        query: updateQueue,
        variables: {
          input: {
            id: queue.id,
            approximateSize: sqsMessageCount,
          },
        },
      });
    }

    for (const projectId of deletedProjectIds) {
      (client.graphql({
        query: updateProjectMembershipsMutation,
        variables: { projectId },
      }) as Promise<any>).catch((err: any) => console.warn('Failed to update project memberships', err));
    }

    console.log("Job status monitoring completed successfully");
    return {
      statusCode: 200,
      body: JSON.stringify({
        message: "Job status monitoring completed successfully",
      }),
    };
  } catch (error: any) {
    console.error("Error in cleanupJobs:", error);
    console.error("Error details:", {
      message: error.message,
      stack: error.stack,
      name: error.name,
    });
    return {
      statusCode: 500,
      body: JSON.stringify({
        message: "Error monitoring job status",
        error: error.message,
      }),
    };
  }
};
