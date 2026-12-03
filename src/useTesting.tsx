import {
  useCallback,
  useContext,
  useEffect,
  useRef,
  useState,
  type MutableRefObject,
} from 'react';
import { GlobalContext, ProjectContext } from './Context';
import type { Identifiable } from './TaskBuffer';
import { awaitLatest, dataOrThrow, retryUntilDone } from './retryUntilDone';
import { fetchAllPaginatedResults } from './utils';

// Pagination ignores GraphQL errors.
function strict<A extends unknown[], R extends { errors?: unknown }>(
  query: (...args: A) => Promise<R>,
) {
  return async (...args: A) => {
    const result = await query(...args);
    dataOrThrow(result as never);
    return result;
  };
}

export type TestCandidate = {
  locationId: string;
  annotationSetId: string;
  testPresetId: string;
};

export type CandidateFilter = (entry: TestCandidate) => Promise<boolean>;

// An extra check a candidate must pass; with it, no unfit fallback is served.
export default function useTesting(
  acceptRef?: MutableRefObject<CandidateFilter | undefined>,
) {
  const { currentPM, categoriesHook } = useContext(ProjectContext)!;
  const { client } = useContext(GlobalContext)!;

  // Use ref for index to prevent race conditions when multiple fetcher calls happen concurrently
  const iRef = useRef(0);
  const [zoom, setZoom] = useState<number | undefined>(undefined);
  const setupPromiseRef = useRef<Promise<void>>(Promise.resolve());

  const primaryCandidates = useRef<TestCandidate[]>([]);
  const currentLocation = useRef<TestCandidate | null>(null);

  useEffect(() => {
    let active = true;
    const cancelled = () => !active;
    primaryCandidates.current = [];

    async function setup() {
      if (currentPM.queueId) {
        client.models.Queue.get({ id: currentPM.queueId }).then(({ data }) => {
          if (data?.zoom) setZoom(data.zoom);
        });
      }

      const config = await retryUntilDone(
        async () =>
          dataOrThrow(
            await client.models.ProjectTestConfig.get({
              projectId: currentPM.projectId,
            }),
          ),
        cancelled,
        'Loading the test config',
      );
      if (!config || cancelled()) return;

      const candidates = await retryUntilDone(
        () => fetchPrimaryLocations(),
        cancelled,
        'Loading test locations',
      );
      if (candidates && !cancelled()) primaryCandidates.current = candidates;
    }

    setupPromiseRef.current = setup();
    return () => {
      active = false;
    };
    // Membership refetches change object identity.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [currentPM.projectId, currentPM.userId, currentPM.queueId]);

  async function fetchPrimaryLocations(): Promise<TestCandidate[]> {
    const presets = await fetchAllPaginatedResults(
      strict(client.models.TestPresetProject.testPresetsByProjectId),
      {
        projectId: currentPM.projectId,
        selectionSet: ['testPresetId'],
      },
    );

    const testedLocations = await fetchAllPaginatedResults(
      strict(client.models.TestResult.testResultsByUserId),
      {
        userId: currentPM.userId,
        selectionSet: [
          'locationId',
          'createdAt',
          'testPresetId',
          'annotationSetId',
        ] as const,
      },
    );

    const seenLocations = testedLocations
      .filter(
        (l) =>
          l !== null && presets.some((p) => p.testPresetId === l.testPresetId),
      )
      .sort(
        (a, b) =>
          new Date(b.createdAt ?? 0).getTime() -
          new Date(a.createdAt ?? 0).getTime(),
      )
      .filter(
        (location, index, self) =>
          index === self.findIndex((t) => t.locationId === location.locationId),
      )
      .reverse();

    const testLocations = [];
    for (const preset of presets) {
      const locations = await fetchAllPaginatedResults(
        strict(client.models.TestPresetLocation.locationsByTestPresetId),
        {
          testPresetId: preset.testPresetId,
          selectionSet: ['locationId', 'createdAt', 'annotationSetId'] as const,
        },
      );

      testLocations.push(
        ...locations.map((l) => ({
          locationId: l.locationId,
          createdAt: l.createdAt,
          annotationSetId: l.annotationSetId,
          testPresetId: preset.testPresetId,
        })),
      );
    }

    // Lookup of valid current test preset-location pairs
    const testKeys = new Set(
      testLocations.map((l) => `${l.testPresetId}:${l.locationId}`),
    );

    // newest test locations, that have not yet been seen, are first up in the array
    const locations = testLocations
      .filter(
        (l) =>
          l !== null &&
          !seenLocations.some((sl) => sl.locationId === l.locationId),
      )
      .sort(
        (a, b) =>
          new Date(b.createdAt ?? 0).getTime() -
          new Date(a.createdAt ?? 0).getTime(),
      );

    // add seen locations to the end of the array as backup (only if still part of current test presets)
    for (const seenLocation of seenLocations) {
      const key = `${seenLocation.testPresetId}:${seenLocation.locationId}`;
      if (testKeys.has(key)) {
        locations.push({
          locationId: seenLocation.locationId,
          createdAt: seenLocation.createdAt,
          annotationSetId: seenLocation.annotationSetId,
          testPresetId: seenLocation.testPresetId,
        });
      }
    }

    return locations.map((l) => ({
      locationId: l.locationId,
      annotationSetId: l.annotationSetId,
      testPresetId: l.testPresetId,
    }));
  }

  const getTestLocation = useCallback(async () => {
    const candidateEntries = [...primaryCandidates.current];
    if (candidateEntries.length === 0) {
      throw new Error('No primary candidates available for testing');
    }
    const length = candidateEntries.length;
    const accept = acceptRef?.current;

    // Capture and immediately increment the index to prevent race conditions
    // when multiple concurrent fetcher calls happen
    const startIndex = iRef.current;
    iRef.current = (startIndex + 1) % length;

    // Try each candidate once, wrapping around if necessary
    for (let attempt = 0; attempt < length; attempt++) {
      const currentIndex = (startIndex + attempt) % length;
      const entry = candidateEntries[currentIndex];
      const categoryCounts = await fetchAllPaginatedResults(
        strict(
          client.models.LocationAnnotationCount
            .categoryCountsByLocationIdAndAnnotationSetId,
        ),
        {
          locationId: entry.locationId,
          annotationSetId: { eq: entry.annotationSetId },
          selectionSet: ['category.name'],
        },
      );
      const testCategories = categoryCounts.map((c) =>
        c.category.name.toLowerCase(),
      );
      const surveyCategories = categoriesHook.data?.map((c) =>
        c.name.toLowerCase(),
      );
      const missingCategories = testCategories.filter(
        (c) => !surveyCategories?.includes(c),
      );
      // Return the first valid test location
      if (
        missingCategories.length === 0 &&
        (!accept || (await accept(entry)))
      ) {
        // Update ref to skip past this entry for next call
        iRef.current = (currentIndex + 1) % length;
        return entry;
      }
    }
    // If no valid candidate found, fallback to the next in sequence
    if (accept) {
      for (let attempt = 0; attempt < length; attempt++) {
        const entry = candidateEntries[(startIndex + attempt) % length];
        if (await accept(entry)) return entry;
      }
      return null;
    }
    const fallbackIndex = startIndex % length;
    console.warn(
      'No valid test location found, defaulting to candidate',
      candidateEntries[fallbackIndex],
    );
    iRef.current = (fallbackIndex + 1) % length;
    return candidateEntries[fallbackIndex];
  }, [client, categoriesHook.data, acceptRef]);

  const fetcher = useCallback(async (): Promise<Identifiable | null> => {
    const location = await getTestLocation();

    currentLocation.current = location;

    if (!location) {
      console.warn('No location found for testing');
      return null;
    }

    const id = crypto.randomUUID();
    const body = {
      id: id,
      message_id: id,
      location: {
        id: location.locationId,
        annotationSetId: location.annotationSetId,
      },
      allowOutside: true,
      taskTag: '',
      skipLocationWithAnnotations: false,
      zoom: zoom,
      testPresetId: location.testPresetId,
      ack: () => {
        console.log('Ack successful for test');
      },
      isTest: true,
    };
    return body;
  }, [getTestLocation, zoom]);

  const fetchWhenReady = useCallback(async (): Promise<Identifiable | null> => {
    await awaitLatest(setupPromiseRef);
    if (primaryCandidates.current.length === 0) return null;
    /*
    The survey's categories load asynchronously and read as an empty array until
    they arrive (useOptimisticUpdates returns `data ?? []`). getTestLocation
    rejects any candidate using a category the survey does not have, so against
    an empty list *every* candidate fails and the fallback serves a test that may
    use labels the annotator has no way to pick.

    Defer instead. Returning null simply leaves the standby slot unfilled, and
    because this callback depends on categoriesHook.data, its identity changes
    once the categories land — which re-runs TaskBuffer's standby effect and
    resolves a test location properly. It also avoids a round of per-candidate
    LocationAnnotationCount queries whose outcome is a foregone conclusion.
    */
    if (categoriesHook.data.length === 0) return null;
    return fetcher();
  }, [fetcher, categoriesHook.data]);

  const ready = useCallback(() => awaitLatest(setupPromiseRef), []);

  return {
    ready,
    fetcher: fetchWhenReady,
    fetchedLocation: currentLocation.current,
  };
}
