import { useCallback, useContext, useMemo, useRef } from 'react';
import type {
  AnnotationLocation,
  TaskAcknowledgement,
  TestCounterSlot,
} from './annotationTypes';
import { prefetchPlanner } from './annotator/prefetchPlanner';
import { GlobalContext, ImageContext, ProjectContext } from './Context';
import { GraphQLError } from './limitedClient';
import { persistObservation } from './persistObservation';
import { tileLoadStats } from './storage/tileLoadStats';
import useCreateTestResult from './useCreateTestResult';

/* This hook will take an ack callback as input and create a new ack callback that:
- Uses the graphQL API to create an Observation entry for the current user.
- Calls the old callback

When the task has no persisted location (e.g. viewing a whole image via a
permalink), no Observation is recorded and the original ack is simply invoked.
*/

interface UseCreateObservationProps {
  ack: TaskAcknowledgement;
  location?: AnnotationLocation;
  isTest?: boolean;
  testPresetId?: string;
  /** The ephemeral set the user's test annotations were written to. */
  testSetId?: string;
  labelNames?: string[];
  /** Queue ID persisted on the Observation for server-side progress aggregation. */
  queueId?: string;
  /** Stable SQS message identifier used to make Observation creation retry safe. */
  observationId?: string;
  /** Optional source tag for the observation (e.g., 'manual-false-negative') */
  observationSource?: string;
  testCounter?: TestCounterSlot;
}

// Time limits in milliseconds (matching server-side validation)
const MAX_TIME_WITH_ANNOTATIONS = 900 * 1000; // 15 minutes
const MAX_TIME_WITHOUT_ANNOTATIONS = 120 * 1000; // 2 minutes
// Real loads take seconds; longer means the user walked away or lost connection.
const MAX_LOAD_TIME = 120 * 1000;

export default function useCreateObservation(props: UseCreateObservationProps) {
  const {
    location,
    isTest,
    ack,
    testPresetId,
    testSetId,
    labelNames,
    queueId,
    observationId,
    observationSource,
    testCounter,
  } = props;
  const annotationSetId = location?.annotationSetId;
  const id = location?.id;
  const annotationSetToUse = isTest && testSetId ? testSetId : annotationSetId;
  const {
    annoCount,
    startLoadingTimestamp,
    visibleTimestamp,
    fullyLoadedTimestamp,
  } = useContext(ImageContext)!;
  const { project } = useContext(ProjectContext)!;
  const { client } = useContext(GlobalContext)!;
  const completionRef = useRef<Promise<void> | null>(null);
  const rescoreRef = useRef<Promise<void> | null>(null);
  const loadMetricsRef = useRef<ReturnType<typeof tileLoadStats.take>>();
  const plannedRef = useRef(false);

  const grownBox = useMemo(
    () =>
      isTest && location?.testBoxGrown
        ? {
            x: location.x,
            y: location.y,
            width: location.width,
            height: location.height,
            imageId: location.image.id,
          }
        : undefined,
    [
      isTest,
      location?.testBoxGrown,
      location?.x,
      location?.y,
      location?.width,
      location?.height,
      location?.image.id,
    ],
  );
  const createTestResult = useCreateTestResult({
    locationId: id,
    annotationSetId,
    testSetId: isTest ? testSetId : undefined,
    testPresetId,
    labelNames,
    grownBox,
  });

  const newAck = useCallback(
    (submittedAt?: number): Promise<void> => {
      if (completionRef.current) {
        if (!isTest) return completionRef.current;
        // The user came back to the test, so its annotations may have changed.
        const rescore = Promise.all([
          completionRef.current,
          rescoreRef.current?.catch(() => {}),
        ]).then(() => createTestResult());
        rescoreRef.current = rescore;
        return rescore;
      }

      const completion = (async () => {
        // The SQS ack is deliberately delayed after the user pages past (see
        // useAckOnTimeout), so callers pass the timestamp captured at submit time.
        const submittedTimestamp = submittedAt ?? Date.now();
        if (!id || !annotationSetId || !project) {
          throw new Error(
            'Cannot complete task without a location, annotation set, and project',
          );
        }

        let timeTaken = visibleTimestamp
          ? submittedTimestamp - visibleTimestamp
          : 0;

        // Clamp to the same caps the server enforces. The server zeroes values
        // that exceed the cap, so clamping here keeps the observation counted
        // instead of discarding a long (likely idle) session entirely.
        const hasSighting = annoCount > 0;
        const maxTime = hasSighting
          ? MAX_TIME_WITH_ANNOTATIONS
          : MAX_TIME_WITHOUT_ANNOTATIONS;

        if (timeTaken > maxTime) {
          console.warn(
            `Time taken (${timeTaken}ms) exceeds maximum (${maxTime}ms) for ${
              hasSighting ? 'sighting' : 'search'
            }. Clamping to the maximum.`,
          );
          timeTaken = maxTime;
        }

        const persistedAnnotationSetId = annotationSetToUse ?? annotationSetId;
        loadMetricsRef.current ??= tileLoadStats.take(id);
        const loadMetrics = loadMetricsRef.current;
        const counter =
          testCounter?.value === undefined
            ? testCounter?.snapshot
            : testCounter;
        const input = {
          ...(observationId ? { id: observationId } : {}),
          annotationSetId: persistedAnnotationSetId,
          annotationCount: annoCount,
          timeTaken,
          // Time the user spent looking at a not-yet-loaded image. With
          // preloading the image usually finishes before it becomes visible,
          // in which case the user waited 0ms (never negative).
          waitingTime:
            visibleTimestamp && fullyLoadedTimestamp
              ? Math.min(
                  MAX_LOAD_TIME,
                  Math.max(0, fullyLoadedTimestamp - visibleTimestamp),
                )
              : 0,
          loadingTime: fullyLoadedTimestamp
            ? Math.min(
                MAX_LOAD_TIME,
                fullyLoadedTimestamp - (startLoadingTimestamp ?? 0),
              )
            : 0,
          locationId: id,
          projectId: project.id,
          queueId: queueId || undefined,
          source: observationSource,
          testCounter: counter?.value,
          testingOn: counter?.testingOn,
          group: project.organizationId,
          ...(loadMetrics ? { loadMetrics: JSON.stringify(loadMetrics) } : {}),
        };

        if (!isTest && !plannedRef.current) {
          plannedRef.current = true;
          const requests = loadMetrics
            ? loadMetrics.packTileRequests + loadMetrics.legacyTileRequests
            : 0;
          prefetchPlanner.record({
            timeTakenMs: timeTaken,
            waitingMs: input.waitingTime,
            loadMs: loadMetrics?.tileBusyMs ?? 0,
            slotWaitMs: requests ? loadMetrics!.tileQueueMs / requests : 0,
          });
        }

        await persistObservation({
          create: () => client.models.Observation.create(input),
          getExisting: observationId
            ? () =>
                client.models.Observation.get(
                  { id: observationId },
                  {
                    selectionSet: [
                      'id',
                      'annotationSetId',
                      'locationId',
                      'queueId',
                    ],
                  },
                )
            : undefined,
          expected: {
            annotationSetId: persistedAnnotationSetId,
            locationId: id,
            queueId: queueId || undefined,
          },
          isGraphQLError: (error): error is GraphQLError =>
            error instanceof GraphQLError,
        });

        // observedCount is bumped by the updateUserStats DynamoDB stream handler
        // when the Observation row lands; don't also increment from the client.

        if (isTest) {
          await createTestResult();
        }

        await ack(submittedAt);
      })();

      completionRef.current = completion.catch((error) => {
        // Permit a later retry after either persistence or SQS acknowledgement
        // fails. Deterministic queued Observation IDs make that retry safe.
        completionRef.current = null;
        throw error;
      });
      return completionRef.current;
    },
    [
      id,
      annotationSetId,
      annotationSetToUse,
      project,
      visibleTimestamp,
      startLoadingTimestamp,
      fullyLoadedTimestamp,
      annoCount,
      isTest,
      createTestResult,
      queueId,
      observationId,
      observationSource,
      testCounter,
      client,
      ack,
    ],
  );

  return newAck;
}
